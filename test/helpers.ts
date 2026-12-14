import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';

export interface TestServer {
  url: string;
  home: string;
  proc: ChildProcess;
  logs: () => string;
  stop: () => Promise<void>;
  api: (method: string, path: string, body?: any, opts?: { headers?: Record<string, string>; raw?: boolean }) => Promise<{ status: number; data: any; text: string; headers: Headers }>;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

export async function startServer(env: Record<string, string> = {}): Promise<TestServer> {
  const home = mkdtempSync(join(tmpdir(), 'open-skydive-test-'));
  const port = await freePort();
  const proc = spawn(process.execPath, ['src/server.ts'], {
    cwd: join(import.meta.dirname, '..'),
    env: {
      ...process.env,
      OPEN_SKYDIVE_HOME: home,
      OPEN_SKYDIVE_PORT: String(port),
      OPEN_SKYDIVE_HOST: '127.0.0.1',
      // Tests must not open the microphone or call paid APIs unless explicitly requested.
      OPEN_SKYDIVE_VOICE_AUTOSTART: '0',
      // Ignore any developer .env / global key unless the test passes one explicitly.
      OPEN_SKYDIVE_MISTRAL_API_KEY: '',
      MISTRAL_API_KEY: '',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  proc.stdout?.on('data', (d) => (out += d.toString()));
  proc.stderr?.on('data', (d) => (out += d.toString()));
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`server exited early (${proc.exitCode}):\n${out}`);
    try {
      const r = await fetch(url + '/health', { signal: AbortSignal.timeout(500) });
      if (r.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 60));
  }
  const api: TestServer['api'] = async (method, path, body, opts = {}) => {
    const headers: Record<string, string> = { ...(opts.headers || {}) };
    let payload: any;
    if (body !== undefined) {
      if (body instanceof FormData || body instanceof Buffer || typeof body === 'string') {
        payload = body;
        if (typeof body === 'string') headers['content-type'] = headers['content-type'] || 'application/json';
      } else {
        headers['content-type'] = headers['content-type'] || 'application/json';
        payload = JSON.stringify(body);
      }
    }
    const res = await fetch(url + path, { method, headers, body: payload });
    const text = await res.text();
    let data: any = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    return { status: res.status, data, text, headers: res.headers };
  };
  return {
    url,
    home,
    proc,
    logs: () => out,
    api,
    stop: async () => {
      if (proc.exitCode === null) {
        proc.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            try {
              proc.kill('SIGKILL');
            } catch {}
            resolve();
          }, 2500);
          proc.once('exit', () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
      try {
        rmSync(home, { recursive: true, force: true });
      } catch {}
    },
  };
}

/** Read an NDJSON fetch response into an array of parsed objects. */
export async function readNdjson(res: Response): Promise<any[]> {
  const text = await res.text();
  const out: any[] = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t));
    } catch {}
  }
  return out;
}

/** Minimal SSE reader over fetch for tests (reads until `count` frames or abort). */
export async function openSse(url: string, opts: { count?: number; timeoutMs?: number; headers?: Record<string, string> } = {}): Promise<{ events: any[]; close: () => void; done: Promise<any[]> }> {
  const ac = new AbortController();
  const events: any[] = [];
  const res = await fetch(url, { headers: { accept: 'text/event-stream', ...(opts.headers || {}) }, signal: ac.signal });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const done = (async () => {
    const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? 8000);
    try {
      while (true) {
        const { value, done: d } = await reader.read();
        if (d) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let data = '';
          let id: string | undefined;
          for (const line of frame.split('\n')) {
            if (line.startsWith('data:')) data += line.slice(5).trimStart();
            if (line.startsWith('id:')) id = line.slice(3).trim();
          }
          if (!data) continue;
          try {
            const ev = JSON.parse(data);
            if (id && ev.seq === undefined) ev._id = id;
            events.push(ev);
          } catch {}
        }
        if (opts.count && events.length >= opts.count) break;
      }
    } catch {}
    clearTimeout(timer);
    try {
      ac.abort();
    } catch {}
    return events;
  })();
  return { events, close: () => ac.abort(), done };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 6000, intervalMs = 40): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: any;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch (e) {
      last = e;
    }
    await sleep(intervalMs);
  }
  throw new Error(`waitFor timed out${last ? `: ${last}` : ''}`);
}
