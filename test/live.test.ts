import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readNdjson, startServer, waitFor } from './helpers.ts';
import type { TestServer } from './helpers.ts';

/** Create a small PCM WAV file (sine tone) for transcription tests. */
function makeWav(seconds = 1.2, sampleRate = 16000): Buffer {
  const samples = Math.floor(seconds * sampleRate);
  const dataSize = samples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 3000);
    buf.writeInt16LE(v, 44 + i * 2);
  }
  return buf;
}

async function liveServer(): Promise<TestServer> {
  // Empty OPEN_SKYDIVE_OPENCODE_URL lets the adapter discover the shared OpenCode service.
  return startServer({ OPEN_SKYDIVE_OPENCODE_URL: '', OPEN_SKYDIVE_OPENCODE_SPAWN: '1' });
}

describe('Live OpenCode integration', () => {
  let s: TestServer;
  let ready = false;

  before(async () => {
    s = await liveServer();
    const h = await s.api('GET', '/v1/harnesses');
    ready = !!h.data?.data?.find((x: any) => x.key === 'opencode' && x.ready);
  });
  after(async () => {
    await s.stop();
  });

  it('creates an agent, runs a real OpenCode turn, reuses the session and streams events', async (t) => {
    if (!ready) {
      t.skip('OpenCode is not reachable on this machine');
      return;
    }
    const modelsRes = await s.api('GET', '/v1/models?refresh=1');
    assert.equal(modelsRes.status, 200);
    const models = modelsRes.data.data;
    assert.ok(models.length > 0, 'expected models from OpenCode');
    const model = models.find((m: any) => /free/.test(m.id))?.id || models[0].id;

    const agent = await s.api('POST', '/v1/agents', {
      name: 'OpenCode Live',
      purpose: 'Reply with a single word, nothing else.',
      harness: 'opencode',
      model,
    });
    assert.equal(agent.status, 201, agent.text);
    const thread = await s.api('POST', '/v1/threads', { agentId: agent.data.id });

    const res1 = await fetch(`${s.url}/v1/threads/${thread.data.id}/messages?stream=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Reply with exactly one word: pong' }),
    });
    assert.equal(res1.status, 200);
    const lines = await readNdjson(res1);
    const types = lines.map((l) => l.type);
    const done = lines.find((l) => l.type === 'run.completed' || l.type === 'run.failed');
    assert.ok(done, `no terminal event: ${types.join(',')}`);
    assert.equal(done.type, 'run.completed', JSON.stringify(done.data?.error));
    assert.match(done.data.message.text.toLowerCase(), /pong/);
    assert.ok(done.data.usage.input > 0);
    assert.equal(typeof done.data.ttftMs, 'number');
    assert.equal(done.data.model, model);

    // Session must have been created and stored for reuse.
    const runs1 = (await s.api('GET', `/v1/threads/${thread.data.id}/runs`)).data.data;
    assert.equal(runs1.length, 1);
    assert.equal(runs1[0].harness, 'opencode');
    assert.equal(runs1[0].status, 'succeeded');

    // Second turn reuses the same OpenCode session (cheap dispatch, same conversation).
    const res2 = await fetch(`${s.url}/v1/threads/${thread.data.id}/messages?stream=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Repeat the exact same single word you just said, nothing else.' }),
    });
    const lines2 = await readNdjson(res2);
    const done2 = lines2.find((l) => l.type === 'run.completed' || l.type === 'run.failed');
    assert.equal(done2?.type, 'run.completed', JSON.stringify(done2?.data?.error));
    assert.match(done2.data.message.text.toLowerCase(), /pong/);
    assert.equal(typeof done2.data.dispatchMs, 'number');
    assert.ok(done2.data.dispatchMs < 2000, `dispatch should be fast on session reuse (got ${done2.data.dispatchMs}ms)`);
    const runs2 = (await s.api('GET', `/v1/threads/${thread.data.id}/runs`)).data.data;
    assert.equal(runs2.length, 2);
    assert.equal(runs2[0].status, 'succeeded');

    // Messages are persisted in order.
    const msgs = (await s.api('GET', `/v1/threads/${thread.data.id}/messages`)).data.data;
    assert.equal(msgs.length, 4);
    assert.deepEqual(msgs.map((m: any) => m.role), ['user', 'assistant', 'user', 'assistant']);
    assert.ok(msgs[1].usage && msgs[1].usage.input > 0);

    // Usage was recorded for the agent.
    const usage = (await s.api('GET', `/v1/agents/${agent.data.id}/usage?days=7`)).data;
    assert.equal(usage.totals.runs, 2);
    assert.ok(usage.totals.inputTokens > 0);
  });
});

describe('Live Mistral transcription integration', () => {
  let s: TestServer;
  let configured = false;

  before(async () => {
    s = await liveServer();
    const st = await s.api('GET', '/v1/audio/transcriptions/status');
    configured = !!st.data?.configured;
  });
  after(async () => {
    await s.stop();
  });

  it('reports transcription status and models', async () => {
    const st = await s.api('GET', '/v1/audio/transcriptions/status');
    assert.equal(st.status, 200);
    assert.equal(st.data.provider, 'mistral');
    assert.equal(typeof st.data.configured, 'boolean');
    assert.ok(st.data.models.some((m: any) => m.id === 'voxtral-mini-transcribe-3'));
    assert.ok(st.data.models.some((m: any) => m.id === 'voxtral-mini-latest'));
    const alias = await s.api('GET', '/v1/transcription/status');
    assert.equal(alias.status, 200);
  });

  it('rejects unreadable uploads with 400', async () => {
    const empty = await fetch(`${s.url}/v1/audio/transcriptions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) });
    assert.equal(empty.status, 400);
    const badType = await fetch(`${s.url}/v1/audio/transcriptions`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'hello' });
    assert.equal(badType.status, 400);
  });

  it('transcribes a WAV via multipart, raw body, JSON base64 and streaming SSE', async (t) => {
    if (!configured) {
      t.skip('Mistral transcription not configured (no key in env, vault, or OpenCode)');
      return;
    }
    const wav = makeWav(1.2);

    // 1) multipart/form-data
    const fd = new FormData();
    fd.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'tone.wav');
    fd.append('model', 'voxtral-mini-transcribe-3');
    fd.append('language', 'en');
    const r1 = await fetch(`${s.url}/v1/audio/transcriptions`, { method: 'POST', body: fd });
    assert.equal(r1.status, 200, await r1.clone().text());
    const d1 = await r1.json();
    assert.equal(d1.provider, 'mistral');
    assert.equal(d1.model, 'voxtral-mini-transcribe-3');
    assert.equal(typeof d1.text, 'string');
    assert.ok(Array.isArray(d1.segments));
    assert.ok(typeof d1.durationMs === 'number' && d1.durationMs >= 0);
    assert.ok(d1.usage && typeof d1.usage.prompt_audio_seconds === 'number');

    // 2) raw audio body
    const r2 = await fetch(`${s.url}/v1/audio/transcriptions?language=en`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: new Uint8Array(wav) });
    assert.equal(r2.status, 200, await r2.clone().text());
    const d2 = await r2.json();
    assert.equal(d2.provider, 'mistral');

    // 3) JSON base64 data URL
    const r3 = await fetch(`${s.url}/v1/audio/transcriptions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ audio: 'data:audio/wav;base64,' + wav.toString('base64'), language: 'en' }),
    });
    assert.equal(r3.status, 200, await r3.clone().text());
    const d3 = await r3.json();
    assert.equal(d3.provider, 'mistral');

    // 4) streaming SSE
    const fd2 = new FormData();
    fd2.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'tone.wav');
    fd2.append('stream', 'true');
    const r4 = await fetch(`${s.url}/v1/audio/transcriptions`, { method: 'POST', body: fd2 });
    assert.equal(r4.status, 200);
    assert.match(r4.headers.get('content-type') || '', /text\/event-stream/);
    const sseText = await r4.text();
    const frames = sseText
      .split('\n\n')
      .map((f) => f.split('\n').find((l) => l.startsWith('data:')))
      .filter(Boolean)
      .map((l) => JSON.parse(l!.slice(5).trim()));
    assert.ok(frames.length >= 1, `expected SSE frames, got: ${sseText.slice(0, 200)}`);
    const done = frames.find((f) => f.type === 'transcription.done');
    assert.ok(done, `expected transcription.done in ${JSON.stringify(frames).slice(0, 300)}`);
    assert.equal(done.provider, 'mistral');
    assert.equal(typeof done.text, 'string');
    assert.ok(frames.filter((f) => f.type === 'transcription.text.delta').every((f) => typeof f.text === 'string'));

    // 5) vault key override: store a bad key and expect a clean upstream error
    const set = await s.api('PUT', '/v1/audio/transcriptions/status?agentId=none', {});
    assert.equal(set.status, 405); // status route is GET-only
    await s.api('PUT', '/v1/secrets/MISTRAL_API_KEY', { value: 'invalid-key-for-test' });
    const st2 = await s.api('GET', '/v1/audio/transcriptions/status');
    assert.equal(st2.data.source, 'vault');
    const rBad = await fetch(`${s.url}/v1/audio/transcriptions`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: new Uint8Array(wav) });
    assert.ok(rBad.status === 502 || rBad.status === 401, `expected upstream auth failure, got ${rBad.status}`);
    await s.api('DELETE', '/v1/secrets/MISTRAL_API_KEY');
  });
});
