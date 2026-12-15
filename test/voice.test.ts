import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, waitFor } from './helpers.ts';
import type { TestServer } from './helpers.ts';

describe('Voice control: new command preempts, pause stops everything', () => {
  let s: TestServer;

  before(async () => {
    s = await startServer();
    // The voice service resolves its persistent agent by handle "skydive".
    const agent = await s.api('POST', '/v1/agents', {
      name: 'Skydive',
      handle: 'skydive',
      harness: 'mock',
      model: 'mock/fast',
      harnessConfig: { reply: 'x'.repeat(120), chunkDelayMs: 40, chunkSize: 5 },
    });
    assert.equal(agent.status, 201, agent.text);
  });

  after(async () => {
    await s.stop();
  });

  it('a new voice command interrupts the active run and runs the new one', async () => {
    // Without a Mistral key the realtime connect fails, but the loop is enabled and /say
    // still drives the (mock) voice agent — enough to exercise dispatch semantics offline.
    const started = await s.api('POST', '/v1/voice/start', {});
    assert.equal(started.status, 200, started.text);
    assert.equal(started.data.enabled, true);

    const first = await s.api('POST', '/v1/voice/say', { text: 'first command' });
    assert.equal(first.status, 200, first.text);
    const active = await waitFor(async () => {
      const st = (await s.api('GET', '/v1/voice/status')).data;
      return st.activeRunId && st.pendingRuns === 1 ? st : null;
    }, 5000);
    assert.equal(active.state, 'thinking');

    const second = await s.api('POST', '/v1/voice/say', { text: 'second command' });
    assert.equal(second.status, 200, second.text);

    const back = await waitFor(async () => {
      const st = (await s.api('GET', '/v1/voice/status')).data;
      return st.state === 'listening' && st.pendingRuns === 0 && st.activeRunId === null ? st : null;
    }, 8000);
    assert.equal(back.state, 'listening');

    const runs = (await s.api('GET', `/v1/threads/${active.threadId}/runs?limit=10`)).data.data;
    assert.equal(runs.length, 2);
    const byStart = runs.slice().sort((a: any, b: any) => a.queuedAt - b.queuedAt);
    assert.equal(byStart[0].status, 'interrupted');
    assert.equal(byStart[1].status, 'succeeded');

    const msgs = (await s.api('GET', `/v1/threads/${active.threadId}/messages?limit=10`)).data.data;
    const assistants = msgs.filter((m: any) => m.role === 'assistant');
    assert.equal(assistants.length, 2);
    assert.equal(assistants[0].status, 'interrupted');
    assert.equal(assistants[1].status, 'complete');
    assert.match(assistants[1].text, /xxxx/);
  });

  it('pause interrupts the active run and cancels queued work on the voice thread', async () => {
    const said = await s.api('POST', '/v1/voice/say', { text: 'long task' });
    assert.equal(said.status, 200, said.text);
    const active = await waitFor(async () => {
      const st = (await s.api('GET', '/v1/voice/status')).data;
      return st.activeRunId && st.pendingRuns === 1 ? st : null;
    }, 5000);

    // A normal typed message to the same thread queues behind the active voice run.
    const queued = await s.api('POST', `/v1/threads/${active.threadId}/messages`, { text: 'queued chat follow-up' });
    assert.ok(queued.status === 202 || queued.status === 201 || queued.status === 200, queued.text);

    const paused = await s.api('POST', '/v1/voice/pause');
    assert.equal(paused.status, 200, paused.text);
    assert.equal(paused.data.state, 'paused');
    assert.equal(paused.data.enabled, true);
    assert.equal(paused.data.mic.active, false);

    const settled = await waitFor(async () => {
      const st = (await s.api('GET', '/v1/voice/status')).data;
      return st.state === 'paused' && st.pendingRuns === 0 && st.activeRunId === null ? st : null;
    }, 8000);
    assert.equal(settled.state, 'paused');

    const runs = (await s.api('GET', `/v1/threads/${active.threadId}/runs?limit=10`)).data.data;
    const latest = runs.slice().sort((a: any, b: any) => b.queuedAt - a.queuedAt).slice(0, 2);
    assert.equal(latest.length, 2);
    assert.ok(latest.every((r: any) => r.status === 'interrupted'), JSON.stringify(latest.map((r: any) => r.status)));
  });
});
