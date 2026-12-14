#!/usr/bin/env node
// Open-Skydive backend benchmark. Zero dependencies, spawns an isolated server.
// Usage: node bench/bench.mjs [--mistral] [--json]

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const JSON_OUT = args.has('--json');
const WITH_MISTRAL = args.has('--mistral');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      const port = typeof a === 'object' && a ? a.port : 0;
      s.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pct(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

function summarize(samplesMs) {
  const s = [...samplesMs].sort((a, b) => a - b);
  const n = s.length;
  const sum = s.reduce((a, b) => a + b, 0);
  return {
    n,
    avg: +(sum / Math.max(1, n)).toFixed(2),
    p50: +pct(s, 50).toFixed(2),
    p95: +pct(s, 95).toFixed(2),
    p99: +pct(s, 99).toFixed(2),
    max: +(s[n - 1] || 0).toFixed(2),
  };
}

async function main() {
  const home = mkdtempSync(join(tmpdir(), 'open-skydive-bench-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ['src/server.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      OPEN_SKYDIVE_HOME: home,
      OPEN_SKYDIVE_PORT: String(port),
      OPEN_SKYDIVE_HOST: '127.0.0.1',
      OPEN_SKYDIVE_VOICE_AUTOSTART: '0',
      ...(WITH_MISTRAL ? {} : { OPEN_SKYDIVE_MISTRAL_API_KEY: '' }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  proc.stdout.on('data', (d) => (logs += d));
  proc.stderr.on('data', (d) => (logs += d));

  const results = { meta: {}, http: {}, streaming: {}, memory: {}, sse: {} };
  try {
    // Wait for server
    const deadline = Date.now() + 20000;
    let up = false;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) throw new Error(`server exited early:\n${logs}`);
      try {
        const r = await fetch(base + '/health');
        if (r.ok) {
          up = true;
          break;
        }
      } catch {}
      await sleep(40);
    }
    if (!up) throw new Error(`server did not start:\n${logs}`);

    const api = async (method, path, body) => {
      const res = await fetch(base + path, {
        method,
        headers: body ? { 'content-type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {}
      if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${text.slice(0, 200)}`);
      return data;
    };

    const bootStart = Date.now();
    results.meta = {
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      home,
    };

    // ---------------------------------------------------------------------
    // Setup: agents, threads, memory corpus
    // ---------------------------------------------------------------------
    const agent = await api('POST', '/v1/agents', {
      name: 'Bench Agent',
      purpose: 'Benchmark agent',
      harness: 'mock',
      model: 'mock/fast',
      harnessConfig: {
        reply:
          'Open-Skydive benchmark reply. ' +
          'The harness streams events with minimal overhead, persists messages in SQLite WAL and fans out to SSE subscribers. '.repeat(4),
        chunkDelayMs: 0,
        chunkSize: 32,
      },
    });
    const seedThread = await api('POST', '/v1/threads', { agentId: agent.id, title: 'Bench seed' });
    // Populate a thread with 120 messages for read benchmarks.
    const seedPromise = (async () => {
      for (let i = 0; i < 60; i++) {
        await fetch(`${base}/v1/threads/${seedThread.id}/messages?wait=1`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: `Seed message number ${i} about scheduling, memory and streaming.` }),
        }).then((r) => r.text());
      }
    })();

    // Memory corpus: 200 files
    const memWrites = [];
    for (let i = 0; i < 200; i++) {
      memWrites.push(
        api('PUT', `/v1/agents/${agent.id}/memory/file`, {
          path: `reference/note-${i}.md`,
          content: `# Note ${i}\nProject atlas${i % 20} decision record: latency budget, cache strategy and owner alice${i % 7}. Keyword${i}.\n`,
        }).catch(() => {}),
      );
    }
    await Promise.all(memWrites);
    await seedPromise;

    // ---------------------------------------------------------------------
    // 1. HTTP micro-benchmarks: sequential latency + concurrent throughput
    // ---------------------------------------------------------------------
    const routes = [
      ['GET /health', 'GET', '/health', null],
      ['GET /v1/status', 'GET', '/v1/status', null],
      ['GET /v1/agents', 'GET', '/v1/agents', null],
      ['GET /v1/threads (20)', 'GET', '/v1/threads?limit=20', null],
      ['GET messages (120)', 'GET', `/v1/threads/${seedThread.id}/messages?limit=120`, null],
      ['GET feed', 'GET', '/v1/feed?limit=50', null],
      ['GET agents/:id', 'GET', `/v1/agents/${agent.id}`, null],
    ];
    for (const [name, method, path, body] of routes) {
      // warmup
      for (let i = 0; i < 5; i++) await api(method, path, body);
      const N = 300;
      const lat = [];
      const t0 = performance.now();
      for (let i = 0; i < N; i++) {
        const s = performance.now();
        await api(method, path, body);
        lat.push(performance.now() - s);
      }
      const elapsed = (performance.now() - t0) / 1000;
      results.http[name] = { ...summarize(lat), rps: +(N / elapsed).toFixed(0) };
    }

    // Concurrent GET throughput
    for (const [name, path] of [
      ['GET /v1/threads?limit=20', '/v1/threads?limit=20'],
      ['GET /v1/status', '/v1/status'],
    ]) {
      const workers = 24;
      const perWorker = 100;
      const lat = [];
      const t0 = performance.now();
      await Promise.all(
        Array.from({ length: workers }, async () => {
          for (let i = 0; i < perWorker; i++) {
            const s = performance.now();
            await fetch(base + path).then((r) => r.arrayBuffer());
            lat.push(performance.now() - s);
          }
        }),
      );
      const elapsed = (performance.now() - t0) / 1000;
      results.http[`${name} ×${workers} concurrent`] = { ...summarize(lat), rps: +((workers * perWorker) / elapsed).toFixed(0) };
    }

    // ---------------------------------------------------------------------
    // 2. Memory FTS5 search
    // ---------------------------------------------------------------------
    {
      const N = 400;
      const lat = [];
      for (let i = 0; i < N; i++) {
        const s = performance.now();
        await api('GET', `/v1/agents/${agent.id}/memory/search?q=atlas${i % 20}`);
        lat.push(performance.now() - s);
      }
      results.memory.search = summarize(lat);
    }

    // ---------------------------------------------------------------------
    // 3. Mock harness streaming end-to-end (NDJSON)
    // ---------------------------------------------------------------------
    const streamThread = await api('POST', '/v1/threads', { agentId: agent.id, title: 'Bench stream' });
    const parseNdjson = (text) =>
      text
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean);

    {
      // sequential runs
      const N = 40;
      const accept = [], ttft = [], total = [], events = [];
      for (let i = 0; i < N; i++) {
        const s = performance.now();
        const res = await fetch(`${base}/v1/threads/${streamThread.id}/messages?stream=1`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: `Stream bench ${i}` }),
        });
        const text = await res.text();
        const end = performance.now();
        const lines = parseNdjson(text);
        const delta = lines.find((l) => l.type === 'text.delta');
        const acc = lines[0];
        events.push(lines.length);
        total.push(end - s);
        if (delta) ttft.push(end - s); // whole response is read at once: use server timings below
        if (acc) accept.push(0);
      }
      // Use server-recorded per-run timings for accurate TTFT/dispatch/duration.
      const runs = (await api('GET', `/v1/threads/${streamThread.id}/runs?limit=100`)).data;
      const ttfts = runs.map((r) => r.ttftMs).filter((x) => typeof x === 'number');
      const dispatches = runs.map((r) => r.dispatchMs).filter((x) => typeof x === 'number');
      const durations = runs.map((r) => r.durationMs).filter((x) => typeof x === 'number');
      results.streaming.sequential = {
        runs: N,
        clientRoundTripMs: summarize(total),
        serverTtftMs: summarize(ttfts),
        serverDispatchMs: summarize(dispatches),
        serverDurationMs: summarize(durations),
        avgEventsPerRun: +(events.reduce((a, b) => a + b, 0) / events.length).toFixed(1),
      };
    }

    {
      // concurrent runs on separate threads
      const threads = await Promise.all(Array.from({ length: 16 }, (_, i) => api('POST', '/v1/threads', { agentId: agent.id, title: `Bench concurrent ${i}` })));
      const runStart = performance.now();
      const runsPer = 5;
      const turnaround = [];
      await Promise.all(
        threads.map(async (t) => {
          for (let i = 0; i < runsPer; i++) {
            const s = performance.now();
            const res = await fetch(`${base}/v1/threads/${t.id}/messages?stream=1`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ text: `Concurrent ${i}` }),
            });
            await res.text();
            turnaround.push(performance.now() - s);
          }
        }),
      );
      const elapsed = (performance.now() - runStart) / 1000;
      results.streaming.concurrent = {
        threads: threads.length,
        runs: threads.length * runsPer,
        totalSeconds: +elapsed.toFixed(2),
        runsPerSecond: +((threads.length * runsPer) / elapsed).toFixed(1),
        turnaroundMs: summarize(turnaround),
      };
    }

    // ---------------------------------------------------------------------
    // 4. SSE end-to-end latency (server event ts → client receive) & replay
    // ---------------------------------------------------------------------
    {
      const t = await api('POST', '/v1/threads', { agentId: agent.id, title: 'Bench SSE' });
      const ac = new AbortController();
      const res = await fetch(`${base}/v1/threads/${t.id}/events`, { headers: { accept: 'text/event-stream' }, signal: ac.signal });
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      const lat = [];
      let buf = '';
      let deltaEvents = 0;
      let completed = false;
      const readLoop = (async () => {
        try {
          while (!completed) {
            const { value, done } = await reader.read();
            if (done) break;
            const recv = Date.now();
            buf += dec.decode(value, { stream: true });
            let idx;
            while ((idx = buf.indexOf('\n\n')) >= 0) {
              const frame = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              const line = frame.split('\n').find((l) => l.startsWith('data: '));
              if (!line) continue;
              let ev;
              try {
                ev = JSON.parse(line.slice(6));
              } catch {
                continue;
              }
              if (ev.type === 'text.delta') {
                lat.push(Math.max(0, recv - ev.ts));
                deltaEvents++;
              }
              if (ev.type === 'run.completed') completed = true;
            }
          }
        } catch {}
      })();
      await sleep(50);
      for (let i = 0; i < 15; i++) {
        completed = false;
        await fetch(`${base}/v1/threads/${t.id}/messages?stream=1`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: `SSE bench ${i}` }),
        }).then((r) => r.text());
      }
      await Promise.race([readLoop, sleep(3000)]);
      ac.abort();
      // replay benchmark: read 1000 events from SQLite via follow=0
      const replayLat = [];
      for (let i = 0; i < 40; i++) {
        const s = performance.now();
        const r = await fetch(`${base}/v1/threads/${t.id}/events?since=0&follow=0`);
        await r.text();
        replayLat.push(performance.now() - s);
      }
      results.sse = {
        deltaEvents,
        receiveLagMs: summarize(lat),
        replayMs: summarize(replayLat),
      };
    }

    // ---------------------------------------------------------------------
    // 5. Optional live Mistral Large 4 runs
    // ---------------------------------------------------------------------
    if (WITH_MISTRAL) {
      try {
        const models = (await api('GET', '/v1/models?refresh=1')).data;
        const model = models.find((m) => m.id === 'mistral-large-4')?.id || models[0]?.id;
        const msAgent = await api('POST', '/v1/agents', { name: 'Bench Mistral', purpose: 'Reply briefly and use tools when asked.', harness: 'mistral', model });
        const t = await api('POST', '/v1/threads', { agentId: msAgent.id, title: 'Bench Mistral' });
        const measure = async (text) => {
          const s = performance.now();
          const res = await fetch(`${base}/v1/threads/${t.id}/messages?stream=1`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text }),
          });
          const lines = parseNdjson(await res.text());
          return { wallMs: +(performance.now() - s).toFixed(0), lines, tools: lines.filter((l) => l.type === 'tool.started').map((l) => l.data.name) };
        };
        const first = await measure('Reply with exactly one word: pong');
        const second = await measure('Repeat the exact same single word, nothing else.');
        const toolTurn = await measure('Use the shell tool to run: echo bench-ok . Reply with the exact output only.');
        const runs = (await api('GET', `/v1/threads/${t.id}/runs`)).data;
        results.mistral = {
          model,
          runs: runs.map((r) => ({ status: r.status, ttftMs: r.ttftMs, dispatchMs: r.dispatchMs, durationMs: r.durationMs, harness: r.harness, usage: r.usage })),
          firstLines: first.lines.length,
          secondLines: second.lines.length,
          toolTurn: { wallMs: toolTurn.wallMs, tools: toolTurn.tools, lines: toolTurn.lines.length },
        };
      } catch (err) {
        results.mistral = { error: String(err?.message || err) };
      }
    }

    // Metrics + db size
    const metrics = await api('GET', '/v1/metrics');
    results.metrics = {
      dbBytes: metrics.dbBytes,
      rssBytes: metrics.rssBytes,
      runTtftMs: metrics.runs.ttftMs,
      runDurationMs: metrics.runs.durationMs,
      runDispatchMs: metrics.runs.dispatchMs,
    };

    if (JSON_OUT) {
      console.log(JSON.stringify(results, null, 2));
    } else {
      printReport(results);
    }
  } finally {
    try {
      proc.kill('SIGTERM');
      await sleep(300);
      if (proc.exitCode === null) proc.kill('SIGKILL');
    } catch {}
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {}
  }
}

function fmt(v, digits = 2) {
  if (typeof v !== 'number') return String(v ?? '');
  return Number.isInteger(v) ? String(v) : v.toFixed(digits);
}

function printReport(r) {
  const line = '─'.repeat(92);
  console.log('\nOpen-Skydive backend benchmark');
  console.log(line);
  console.log(`Node ${r.meta.node} · ${r.meta.platform}`);
  console.log('\nHTTP routes (sequential, 300 req each)');
  console.log('  route                                    req/s     avg     p50     p95     p99');
  for (const [name, s] of Object.entries(r.http)) {
    console.log(`  ${name.padEnd(40)} ${String(s.rps).padStart(8)} ${fmt(s.avg).padStart(7)} ${fmt(s.p50).padStart(7)} ${fmt(s.p95).padStart(7)} ${fmt(s.p99).padStart(7)}   (ms)`);
  }
  console.log('\nMemory full-text search (FTS5)');
  const m = r.memory.search;
  console.log(`  avg ${fmt(m.avg)} ms · p50 ${fmt(m.p50)} ms · p95 ${fmt(m.p95)} ms · p99 ${fmt(m.p99)} ms`);
  console.log('\nMock harness streaming end-to-end (NDJSON)');
  const sq = r.streaming.sequential;
  console.log(`  sequential ×${sq.runs}: round-trip p50 ${fmt(sq.clientRoundTripMs.p50)} ms · server TTFT p50 ${fmt(sq.serverTtftMs.p50)} ms · dispatch p50 ${fmt(sq.serverDispatchMs.p50)} ms · duration p50 ${fmt(sq.serverDurationMs.p50)} ms · ${sq.avgEventsPerRun} events/run`);
  const co = r.streaming.concurrent;
  console.log(`  concurrent ${co.threads} threads × ${co.runs / co.threads}: ${co.runsPerSecond} runs/s (${co.runs} runs in ${co.totalSeconds}s) · turnaround p50 ${fmt(co.turnaroundMs.p50)} ms · p95 ${fmt(co.turnaroundMs.p95)} ms`);
  console.log('\nSSE');
  console.log(`  ${r.sse.deltaEvents} text.delta events · server→client lag avg ${fmt(r.sse.receiveLagMs.avg)} ms · p50 ${fmt(r.sse.receiveLagMs.p50)} ms · p99 ${fmt(r.sse.receiveLagMs.p99)} ms`);
  console.log(`  replay (since=0, follow=0) p50 ${fmt(r.sse.replayMs.p50)} ms · p95 ${fmt(r.sse.replayMs.p95)} ms`);
  if (r.mistral) {
    console.log('\nLive Mistral Large 4 runs (--mistral)');
    if (r.mistral.error) console.log('  error: ' + r.mistral.error);
    else {
      r.mistral.runs.forEach((run, i) => {
        console.log(`  turn ${i + 1}: status=${run.status} dispatch=${run.dispatchMs} ms ttft=${run.ttftMs} ms duration=${run.durationMs} ms tokens=${run.usage?.input ?? '?'}/${run.usage?.output ?? '?'}`);
      });
      if (r.mistral.toolTurn) console.log(`  tool turn: wall=${r.mistral.toolTurn.wallMs} ms tools=[${r.mistral.toolTurn.tools.join(', ')}] events=${r.mistral.toolTurn.lines}`);
    }
  }
  console.log('\nServer metrics');
  console.log(`  db ${(r.metrics.dbBytes / 1024).toFixed(0)} KiB · rss ${(r.metrics.rssBytes / 1024 / 1024).toFixed(1)} MiB · run TTFT p50 ${fmt(r.metrics.runTtftMs.p50)} ms · duration p50 ${fmt(r.metrics.runDurationMs.p50)} ms`);
  console.log(line + '\n');
}

main().catch((err) => {
  console.error('benchmark failed:', err);
  process.exit(1);
});
