import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readNdjson, sleep, startServer, waitFor } from './helpers.ts';
import type { TestServer } from './helpers.ts';
import { RealtimeTranscriber } from '../src/voice.ts';

/** Find a Mistral API key for live tests: env vars, then ~/.open-skydive/.env. */
function findKey(): string {
  const direct = process.env.OPEN_SKYDIVE_TEST_MISTRAL_KEY || process.env.MISTRAL_API_KEY || process.env.OPEN_SKYDIVE_MISTRAL_API_KEY || '';
  if (direct) return direct.trim();
  for (const file of [join(homedir(), '.open-skydive', '.env'), join(homedir(), '.open-skydive', 'vault.env')]) {
    try {
      if (!existsSync(file)) continue;
      const m = /^\s*(?:export\s+)?(?:OPEN_SKYDIVE_)?MISTRAL_API_KEY\s*=\s*(.+?)\s*$/m.exec(readFileSync(file, 'utf8'));
      if (m) return m[1].replace(/^['"]|['"]$/g, '').trim();
    } catch {}
  }
  return '';
}

const KEY = findKey();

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
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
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

async function liveServer(extra: Record<string, string> = {}): Promise<TestServer> {
  return startServer({
    OPEN_SKYDIVE_MISTRAL_API_KEY: KEY,
    OPEN_SKYDIVE_VOICE_AUTOSTART: '0',
    ...extra,
  });
}

async function postNdjson(url: string, body: any): Promise<any[]> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal(res.status, 200);
  return readNdjson(res);
}

describe('Live Mistral Large 4 agent', () => {
  let s: TestServer;
  let ready = false;

  before(async () => {
    if (!KEY) return;
    s = await liveServer();
    const h = await s.api('GET', '/v1/harnesses');
    ready = !!h.data?.data?.find((x: any) => x.key === 'mistral' && x.ready);
  });
  after(async () => {
    if (s) await s.stop();
  });

  it('reports the Mistral harness, default model and tool list', async (t) => {
    if (!ready) {
      t.skip('MISTRAL_API_KEY not configured for live tests');
      return;
    }
    const h = await s.api('GET', '/v1/harnesses');
    const ms = h.data.data.find((x: any) => x.key === 'mistral');
    assert.equal(ms.ready, true);
    assert.match(ms.detail, /mistral-large-4/);
    const models = await s.api('GET', '/v1/models?refresh=1');
    assert.equal(models.data.harness, 'mistral');
    assert.equal(models.data.defaultModel, 'mistral-large-4');
    assert.ok(models.data.data.some((m: any) => m.id === 'mistral-large-4'));
    const tools = await s.api('GET', '/v1/tools');
    const names = tools.data.data.map((x: any) => x.name);
    for (const n of ['computer_snapshot', 'computer_click', 'computer_type', 'computer_key', 'shell', 'read_file', 'write_file']) {
      assert.ok(names.includes(n), `missing tool ${n}`);
    }
  });

  it('streams a real Mistral Large 4 turn and keeps conversation history', async (t) => {
    if (!ready) {
      t.skip('MISTRAL_API_KEY not configured for live tests');
      return;
    }
    const agent = await s.api('POST', '/v1/agents', { name: 'Mistral Live', purpose: 'Reply briefly and accurately.', harness: 'mistral' });
    assert.equal(agent.status, 201, agent.text);
    assert.equal(agent.data.harness, 'mistral');
    const thread = await s.api('POST', '/v1/threads', { agentId: agent.data.id });

    const lines = await postNdjson(`${s.url}/v1/threads/${thread.data.id}/messages?stream=1`, { text: 'Reply with exactly one word: pong' });
    const done = lines.find((l) => l.type === 'run.completed' || l.type === 'run.failed');
    assert.equal(done?.type, 'run.completed', JSON.stringify(done?.data?.error));
    assert.match(done.data.message.text.toLowerCase(), /pong/);
    assert.equal(done.data.model, 'mistral-large-4');
    assert.ok(done.data.usage.input > 0 && done.data.usage.output > 0);
    assert.ok(done.data.message.reasoning.length > 0, 'Mistral Large 4 streams reasoning');
    const types = lines.map((l) => l.type);
    assert.ok(types.includes('reasoning.delta'), 'reasoning deltas streamed');
    assert.ok(types.includes('text.delta'), 'text deltas streamed');
    assert.ok(!types.includes('tool.started'), 'no tool needed for a one-word reply');

    const lines2 = await postNdjson(`${s.url}/v1/threads/${thread.data.id}/messages?stream=1`, { text: 'Repeat the exact same single word you just said, nothing else.' });
    const done2 = lines2.find((l) => l.type === 'run.completed' || l.type === 'run.failed');
    assert.equal(done2?.type, 'run.completed', JSON.stringify(done2?.data?.error));
    assert.match(done2.data.message.text.toLowerCase(), /pong/);

    const msgs = (await s.api('GET', `/v1/threads/${thread.data.id}/messages`)).data.data;
    assert.deepEqual(msgs.map((m: any) => m.role), ['user', 'assistant', 'user', 'assistant']);
    assert.ok(msgs[1].usage.input > 0);
    const runs = (await s.api('GET', `/v1/threads/${thread.data.id}/runs`)).data.data;
    assert.equal(runs.length, 2);
    assert.ok(runs.every((r: any) => r.status === 'succeeded' && r.harness === 'mistral'));
    const usage = (await s.api('GET', `/v1/agents/${agent.data.id}/usage?days=7`)).data;
    assert.equal(usage.totals.runs, 2);
    assert.ok(usage.totals.inputTokens > 0);
  });

  it('executes the shell tool and reports tool events', async (t) => {
    if (!ready) {
      t.skip('MISTRAL_API_KEY not configured for live tests');
      return;
    }
    const agent = await s.api('POST', '/v1/agents', { name: 'Mistral Shell', purpose: 'Use the shell tool when asked to run a command.', harness: 'mistral' });
    const thread = await s.api('POST', '/v1/threads', { agentId: agent.data.id });
    const lines = await postNdjson(`${s.url}/v1/threads/${thread.data.id}/messages?stream=1`, {
      text: 'You must use the shell tool to run this exact command: echo skydive-live-ok . Then reply with its exact output and nothing else.',
    });
    const done = lines.find((l) => l.type === 'run.completed' || l.type === 'run.failed');
    assert.equal(done?.type, 'run.completed', JSON.stringify(done?.data?.error));
    const started = lines.filter((l) => l.type === 'tool.started');
    assert.ok(started.some((l) => l.data.name === 'shell'), 'shell tool was called');
    const completed = lines.filter((l) => l.type === 'tool.completed' && l.data.part.name === 'shell');
    assert.ok(completed.some((l) => (l.data.part.output || '').includes('skydive-live-ok')));
    assert.match(done.data.message.text, /skydive-live-ok/);
    assert.ok(done.data.message.parts.some((p: any) => p.type === 'tool' && p.name === 'shell' && p.status === 'completed'));
  });

  it('controls the system through the omarchy CLI tool', async (t) => {
    if (!ready) {
      t.skip('MISTRAL_API_KEY not configured for live tests');
      return;
    }
    let hasOmarchy = false;
    try {
      const { execFileSync } = await import('node:child_process');
      execFileSync('omarchy', ['version'], { timeout: 5000, stdio: 'ignore' });
      hasOmarchy = true;
    } catch {}
    if (!hasOmarchy) {
      t.skip('omarchy CLI is not installed on this machine');
      return;
    }
    const agent = await s.api('POST', '/v1/agents', { name: 'Mistral Omarchy', purpose: 'Use the omarchy CLI for system actions.', harness: 'mistral' });
    const thread = await s.api('POST', '/v1/threads', { agentId: agent.data.id });
    const lines = await postNdjson(`${s.url}/v1/threads/${thread.data.id}/messages?stream=1`, {
      text: 'You must use the omarchy tool to run this exact command: version . Then reply with its exact output only.',
    });
    const done = lines.find((l) => l.type === 'run.completed' || l.type === 'run.failed');
    assert.equal(done?.type, 'run.completed', JSON.stringify(done?.data?.error));
    const started = lines.find((l) => l.type === 'tool.started' && l.data.name === 'omarchy');
    assert.ok(started, 'omarchy tool was called');
    const completed = lines.find((l) => l.type === 'tool.completed' && l.data.part.name === 'omarchy');
    assert.equal(completed?.data?.part?.status, 'completed', JSON.stringify(completed?.data?.part).slice(0, 300));
    assert.match(completed?.data?.part?.output || '', /exit_code: 0/);
    assert.match(done.data.message.text, /\d+\.\d+/);
  });

  it('asks for permission when confirmShell is enabled and runs after approval', async (t) => {
    if (!ready) {
      t.skip('MISTRAL_API_KEY not configured for live tests');
      return;
    }
    const agent = await s.api('POST', '/v1/agents', {
      name: 'Mistral Confirm',
      purpose: 'Use the shell tool when asked to run a command.',
      harness: 'mistral',
      settings: { confirmShell: true, autoApprove: false },
    });
    const thread = await s.api('POST', '/v1/threads', { agentId: agent.data.id });
    const streamPromise = postNdjson(`${s.url}/v1/threads/${thread.data.id}/messages?stream=1`, {
      text: 'You must use the shell tool to run: echo confirm-me-please . Then reply with the output.',
    });
    const perm = await waitFor(async () => {
      const r = await fetch(`${s.url}/v1/threads/${thread.data.id}/events?since=0&follow=0`);
      const lines = (await r.text()).split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
      return lines.find((e: any) => e.type === 'permission.requested' && e.data.action === 'shell') || null;
    }, 25000, 150);
    assert.match(perm.data.resources?.[0] || perm.data.message || '', /echo confirm-me-please/);
    const reply = await s.api('POST', `/v1/threads/${thread.data.id}/permissions/${perm.data.requestId}`, { decision: 'allow' });
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.data.ok, true);
    const lines = await streamPromise;
    const done = lines.find((l) => l.type === 'run.completed' || l.type === 'run.failed');
    assert.equal(done?.type, 'run.completed', JSON.stringify(done?.data?.error));
    const resolved = lines.find((l) => l.type === 'permission.resolved');
    assert.equal(resolved?.data.decision, 'allow');
    assert.equal(resolved?.data.auto, false);
    assert.match(done.data.message.text, /confirm-me-please/);
  });

  it('sees the screen through computer_snapshot when computer-use is available', async (t) => {
    if (!ready) {
      t.skip('MISTRAL_API_KEY not configured for live tests');
      return;
    }
    const status = await s.api('GET', '/v1/computer/status');
    if (!status.data?.cua?.ready && !status.data?.hyprland) {
      t.skip('no computer-use backend available on this machine');
      return;
    }
    const agent = await s.api('POST', '/v1/agents', { name: 'Mistral Eyes', purpose: 'Look at the screen and describe what you see.', harness: 'mistral' });
    const thread = await s.api('POST', '/v1/threads', { agentId: agent.data.id });
    const lines = await postNdjson(`${s.url}/v1/threads/${thread.data.id}/messages?stream=1`, {
      text: 'Take a screenshot with the computer_snapshot tool and describe in one short sentence what is on the screen. Use the tool; do not guess.',
    });
    const done = lines.find((l) => l.type === 'run.completed' || l.type === 'run.failed');
    assert.equal(done?.type, 'run.completed', JSON.stringify(done?.data?.error));
    const snapStart = lines.find((l) => l.type === 'tool.started' && l.data.name === 'computer_snapshot');
    assert.ok(snapStart, 'computer_snapshot was called');
    const snapDone = lines.find((l) => l.type === 'tool.completed' && l.data.part.name === 'computer_snapshot');
    assert.equal(snapDone?.data?.part?.status, 'completed', JSON.stringify(snapDone?.data?.part).slice(0, 300));
    assert.match(snapDone?.data?.part?.output || '', /Screen: \d+x\d+/);
    assert.ok((done.data.message.text || '').length > 10);
  });
});

describe('Live Mistral transcription integration', () => {
  let s: TestServer;
  let configured = false;

  before(async () => {
    s = await liveServer();
    const st = await s.api('GET', '/v1/audio/transcriptions/status');
    configured = !!KEY && !!st.data?.configured && st.data.source === 'env';
  });
  after(async () => {
    if (s) await s.stop();
  });

  it('reports transcription + realtime status and models', async (t) => {
    if (!KEY) {
      t.skip('MISTRAL_API_KEY not configured for live tests');
      return;
    }
    const st = await s.api('GET', '/v1/audio/transcriptions/status');
    assert.equal(st.status, 200);
    assert.equal(st.data.provider, 'mistral');
    assert.equal(st.data.configured, true);
    assert.equal(st.data.source, 'env');
    assert.equal(st.data.realtimeModel, 'voxtral-mini-transcribe-realtime-3');
    assert.ok(st.data.models.some((m: any) => m.id === 'voxtral-mini-transcribe-3'));
    assert.ok(st.data.realtimeModels.some((m: any) => m.id === 'voxtral-mini-transcribe-realtime-3'));
  });

  it('rejects unreadable uploads with 400', async () => {
    const empty = await fetch(`${s.url}/v1/audio/transcriptions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(empty.status, 400);
    const badType = await fetch(`${s.url}/v1/audio/transcriptions`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'hello' });
    assert.equal(badType.status, 400);
  });

  it('transcribes a WAV via multipart, raw body, JSON base64 and streaming SSE', async (t) => {
    if (!configured) {
      t.skip('Mistral transcription not configured for live tests');
      return;
    }
    const wav = makeWav(1.2);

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

    const r2 = await fetch(`${s.url}/v1/audio/transcriptions?language=en`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: new Uint8Array(wav) });
    assert.equal(r2.status, 200, await r2.clone().text());
    assert.equal((await r2.json()).provider, 'mistral');

    const r3 = await fetch(`${s.url}/v1/audio/transcriptions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ audio: 'data:audio/wav;base64,' + wav.toString('base64'), language: 'en' }),
    });
    assert.equal(r3.status, 200, await r3.clone().text());
    assert.equal((await r3.json()).provider, 'mistral');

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
    const done = frames.find((f) => f.type === 'transcription.done');
    assert.ok(done, `expected transcription.done in ${JSON.stringify(frames).slice(0, 300)}`);
    assert.equal(done.provider, 'mistral');
    assert.equal(typeof done.text, 'string');
  });

  it('uses the encrypted vault when no env key is set and reports upstream errors cleanly', async () => {
    const s2 = await startServer({ OPEN_SKYDIVE_MISTRAL_API_KEY: '', OPEN_SKYDIVE_VOICE_AUTOSTART: '0' });
    try {
      const wav = makeWav(0.5);
      const st0 = (await s2.api('GET', '/v1/audio/transcriptions/status')).data;
      assert.equal(st0.source, 'none');
      assert.equal(st0.configured, false);
      const rNone = await fetch(`${s2.url}/v1/audio/transcriptions`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: new Uint8Array(wav) });
      assert.equal(rNone.status, 503);
      assert.equal((await rNone.json()).code, 'transcription_not_configured');

      const put = await s2.api('PUT', '/v1/secrets/MISTRAL_API_KEY', { value: 'invalid-key-for-test' });
      assert.equal(put.status, 200);
      const st2 = (await s2.api('GET', '/v1/audio/transcriptions/status')).data;
      assert.equal(st2.source, 'vault');
      assert.equal(st2.configured, true);
      const rBad = await fetch(`${s2.url}/v1/audio/transcriptions`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: new Uint8Array(wav) });
      assert.ok(rBad.status === 502 || rBad.status === 401, `expected upstream auth failure, got ${rBad.status}`);
      assert.equal((await rBad.json()).code, 'mistral_error');
      await s2.api('DELETE', '/v1/secrets/MISTRAL_API_KEY');
      assert.equal((await s2.api('GET', '/v1/audio/transcriptions/status')).data.source, 'none');
    } finally {
      await s2.stop();
    }
  });
});

describe('Live voice pipeline', () => {
  let s: TestServer;
  let ready = false;

  before(async () => {
    if (!KEY) return;
    // A synthetic microphone (zeros = silence) so the test never opens the real microphone.
    s = await liveServer({ OPEN_SKYDIVE_MIC_CMD: 'exec cat /dev/zero' });
    const h = await s.api('GET', '/v1/harnesses');
    ready = !!h.data?.data?.find((x: any) => x.key === 'mistral' && x.ready);
  });
  after(async () => {
    if (s) await s.stop();
  });

  it('starts live listening, receives a voice command, runs Mistral Large 4 and returns to listening', async (t) => {
    if (!ready) {
      t.skip('MISTRAL_API_KEY not configured for live tests');
      return;
    }
    const st0 = (await s.api('GET', '/v1/voice/status')).data;
    assert.equal(st0.state, 'idle');
    assert.equal(st0.config.autostart, false);

    const started = await s.api('POST', '/v1/voice/start', { language: 'fr' });
    assert.equal(started.status, 200, started.text);
    assert.equal(started.data.state, 'listening', JSON.stringify(started.data.error));
    assert.equal(started.data.mic.active, true);
    assert.equal(started.data.mic.source, 'custom');
    assert.equal(started.data.transcription.connected, true);
    assert.equal(started.data.transcription.provider, 'mistral');
    assert.match(started.data.transcription.model, /^voxtral-mini-transcribe-realtime/);
    assert.ok(started.data.threadId);
    assert.ok(started.data.agentId);
    const thread = (await s.api('GET', `/v1/threads/${started.data.threadId}`)).data;
    assert.equal(thread.kind, 'voice');
    assert.equal(thread.channel, 'voice');

    // Listen to voice SSE events while injecting a transcript.
    const sseRes = await fetch(`${s.url}/v1/events?types=voice,thread.run.completed`, { headers: { accept: 'text/event-stream' } });
    const ssePromise = (async () => {
      const reader = sseRes.body!.getReader();
      const dec = new TextDecoder();
      const events: any[] = [];
      let buf = '';
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const line = frame.split('\n').find((l) => l.startsWith('data: '));
          if (line) {
            try {
              events.push(JSON.parse(line.slice(6)));
            } catch {}
          }
        }
        if (events.some((e) => e.type === 'voice.result')) break;
      }
      try {
        await reader.cancel();
      } catch {}
      return events;
    })();

    const say = await s.api('POST', '/v1/voice/say', { text: 'Réponds uniquement par le mot : pong' });
    assert.equal(say.status, 200, say.text);
    assert.equal(say.data.state, 'thinking');

    const back = await waitFor(async () => {
      const st = (await s.api('GET', '/v1/voice/status')).data;
      return st.state === 'listening' && st.pendingRuns === 0 && st.activeRunId === null ? st : null;
    }, 25000, 150);
    assert.equal(back.state, 'listening');

    const msgs = (await s.api('GET', `/v1/threads/${started.data.threadId}/messages`)).data.data;
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].role, 'user');
    assert.equal(msgs[1].role, 'assistant');
    assert.match(msgs[1].text.toLowerCase(), /pong/);

    const events = await ssePromise;
    const types = events.map((e) => e.type);
    for (const tpe of ['voice.transcript.final', 'voice.command', 'voice.state', 'voice.result', 'thread.run.completed']) {
      assert.ok(types.includes(tpe), `missing SSE event ${tpe} (got ${[...new Set(types)].join(',')})`);
    }
    assert.equal(events.find((e) => e.type === 'voice.result').data.status, 'succeeded');

    const paused = (await s.api('POST', '/v1/voice/pause')).data;
    assert.equal(paused.state, 'paused');
    assert.equal(paused.mic.active, false);
    assert.equal(paused.transcription.connected, false);
    const resumed = (await s.api('POST', '/v1/voice/resume')).data;
    assert.equal(resumed.state, 'listening', JSON.stringify(resumed.error));
    assert.equal(resumed.mic.active, true);
    const stopped = (await s.api('POST', '/v1/voice/stop')).data;
    assert.equal(stopped.state, 'idle');
    assert.equal(stopped.mic.active, false);
  });

  it('completes the Mistral realtime transcription WebSocket handshake and finishes on audio end', async (t) => {
    if (!ready) {
      t.skip('MISTRAL_API_KEY not configured for live tests');
      return;
    }
    let done = false;
    let model = '';
    let errors: string[] = [];
    const tr = new RealtimeTranscriber({
      language: 'en',
      onError: (e) => errors.push(e),
      onDone: () => {
        done = true;
      },
    });
    await tr.connect(KEY);
    model = tr.sessionModel;
    // 1 second of silence in 100 ms chunks, then end the stream.
    const chunk = Buffer.alloc(3200);
    for (let i = 0; i < 10; i++) {
      tr.sendAudio(chunk);
      await sleep(60);
    }
    tr.endAudio();
    const deadline = Date.now() + 10000;
    while (!done && Date.now() < deadline) await sleep(80);
    tr.close();
    assert.match(model, /^voxtral-mini-transcribe-realtime/);
    assert.equal(errors.length, 0, `realtime errors: ${errors.join('; ')}`);
    assert.equal(done, true, 'expected transcription.done after input_audio.end');
  });
});
