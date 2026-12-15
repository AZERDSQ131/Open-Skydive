import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, waitFor } from './helpers.ts';
import type { TestServer } from './helpers.ts';

describe('Voice control: pause really stops the agent work', () => {
  let s: TestServer;

  before(async () => {
    s = await startServer();
    // The voice service resolves its persistent agent by handle "skydive".
    const agent = await s.api('POST', '/v1/agents', {
      name: 'Skydive',
      handle: 'skydive',
      harness: 'mock',
      model: 'mock/fast',
      harnessConfig: { reply: 'x'.repeat(200), chunkDelayMs: 60, chunkSize: 5 },
    });
    assert.equal(agent.status, 201, agent.text);
  });

  after(async () => {
    await s.stop();
  });

  it('interrupts the active run and cancels queued utterances on pause', async () => {
    // Without a Mistral key the realtime connect fails, but the loop is enabled and /say
    // still drives the (mock) voice agent — enough to exercise pause semantics offline.
    const started = await s.api('POST', '/v1/voice/start', {});
    assert.equal(started.status, 200, started.text);
    assert.equal(started.data.enabled, true);
    assert.equal(started.data.paused, false);

    const first = await s.api('POST', '/v1/voice/say', { text: 'first command' });
    assert.equal(first.status, 200, first.text);
    const active = await waitFor(async () => {
      const st = (await s.api('GET', '/v1/voice/status')).data;
      return st.activeRunId && st.pendingRuns === 1 ? st : null;
    }, 5000);
    assert.equal(active.state, 'thinking');

    const second = await s.api('POST', '/v1/voice/say', { text: 'second command' });
    assert.equal(second.status, 200, second.text);
    await waitFor(async () => {
      const st = (await s.api('GET', '/v1/voice/status')).data;
      return st.pendingRuns >= 2 ? st : null;
    }, 5000);

    const paused = await s.api('POST', '/v1/voice/pause');
    assert.equal(paused.status, 200, paused.text);
    assert.equal(paused.data.state, 'paused');
    assert.equal(paused.data.enabled, true);
    assert.equal(paused.data.mic.active, false);

    const settled = await waitFor(async () => {
      const st = (await s.api('GET', '/v1/voice/status')).data;
      return st.state === 'paused' && st.pendingRuns === 0 && st.activeRunId === null ? st : null;
    }, 6000);
    assert.equal(settled.state, 'paused');

    const runs = (await s.api('GET', `/v1/threads/${active.threadId}/runs?limit=10`)).data.data;
    assert.equal(runs.length, 2);
    assert.ok(runs.every((r: any) => r.status === 'interrupted'), JSON.stringify(runs.map((r: any) => r.status)));
    const msgs = (await s.api('GET', `/v1/threads/${active.threadId}/messages?limit=10`)).data.data;
    const assistants = msgs.filter((m: any) => m.role === 'assistant');
    assert.equal(assistants.length, 2);
    assert.ok(assistants.every((m: any) => m.status === 'interrupted'), JSON.stringify(assistants.map((m: any) => m.status)));
  });
});
