import type { IncomingMessage, ServerResponse } from 'node:http';
import { dbAll, dbGet, dbRun, tx } from './db.ts';
import { CONFIG } from './config.ts';
import { now } from './util.ts';
import type { EventSink, ThreadEvent } from './types.ts';

const threadSubs = new Map<string, Set<EventSink>>();
const globalSubs = new Set<(ev: GlobalEvent) => void>();
let globalSeq = 0;

export interface GlobalEvent {
  seq: number;
  type: string;
  ts: number;
  data: Record<string, unknown>;
}

export function subscribeThread(threadId: string, sink: EventSink): () => void {
  let set = threadSubs.get(threadId);
  if (!set) {
    set = new Set();
    threadSubs.set(threadId, set);
  }
  set.add(sink);
  return () => {
    const s = threadSubs.get(threadId);
    if (!s) return;
    s.delete(sink);
    if (s.size === 0) threadSubs.delete(threadId);
  };
}

export function subscribeGlobal(sink: (ev: GlobalEvent) => void): () => void {
  globalSubs.add(sink);
  return () => {
    globalSubs.delete(sink);
  };
}

export function activeSubscriberCounts(): { threadSubs: number; globalSubs: number } {
  let n = 0;
  for (const s of threadSubs.values()) n += s.size;
  return { threadSubs: n, globalSubs: globalSubs.size };
}

/** Persist a thread event, assign its per-thread seq, and fan out to live subscribers. */
export function publishThreadEvent(
  threadId: string,
  agentId: string | null,
  runId: string | null,
  type: string,
  data: Record<string, unknown>,
): ThreadEvent | null {
  const ts = now();
  const ev = tx(() => {
    const row = dbGet<{ event_seq: number }>(
      'UPDATE threads SET event_seq = event_seq + 1 WHERE id = ? RETURNING event_seq',
      threadId,
    );
    if (!row) return null;
    const seq = row.event_seq;
    const e: ThreadEvent = { seq, type, threadId, agentId, runId, ts, data };
    dbRun(
      'INSERT INTO events(thread_id, seq, run_id, agent_id, type, payload, ts) VALUES (?,?,?,?,?,?,?)',
      threadId,
      seq,
      runId,
      agentId,
      type,
      JSON.stringify(e),
      ts,
    );
    if (seq % 500 === 0 && seq > CONFIG.eventRetentionPerThread) {
      dbRun('DELETE FROM events WHERE thread_id = ? AND seq <= ?', threadId, seq - CONFIG.eventRetentionPerThread);
    }
    return e;
  });
  if (!ev) return null;

  const subs = threadSubs.get(threadId);
  if (subs) {
    for (const sink of subs) {
      try {
        sink(ev);
      } catch {}
    }
  }
  if (globalSubs.size > 0) {
    notifyGlobal('thread.' + type, {
      threadId,
      agentId,
      runId,
      seq: ev.seq,
      ts,
      ...data,
    }, ts);
  }
  return ev;
}

export function publishGlobal(type: string, data: Record<string, unknown>): GlobalEvent {
  return notifyGlobal(type, data, now());
}

function notifyGlobal(type: string, data: Record<string, unknown>, ts: number): GlobalEvent {
  const ev: GlobalEvent = { seq: ++globalSeq, type, ts, data };
  for (const sink of globalSubs) {
    try {
      sink(ev);
    } catch {}
  }
  return ev;
}

export function threadEventFrame(ev: ThreadEvent | Record<string, unknown>): string {
  return `id: ${(ev as any).seq}\ndata: ${JSON.stringify(ev)}\n\n`;
}

export function readThreadEventsSince(threadId: string, sinceSeq: number, limit = 5000): ThreadEvent[] {
  const rows = dbAll<{ payload: string }>(
    'SELECT payload FROM events WHERE thread_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?',
    threadId,
    sinceSeq,
    limit,
  );
  const out: ThreadEvent[] = [];
  for (const r of rows) {
    try {
      out.push(JSON.parse(r.payload));
    } catch {}
  }
  return out;
}

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
};

const MAX_BUFFERED = 4 * 1024 * 1024;

export interface SseOptions {
  since?: number | null;
  follow?: boolean;
  heartbeatMs?: number;
  /** Optional extra filter for live events (replay already filtered by thread). */
  filter?: (ev: any) => boolean;
  initialComment?: string;
}

/**
 * Generic coalesced SSE connection: frames queued within the same tick are written in one syscall.
 */
export class SseWriter {
  res: ServerResponse;
  private pending: string[] = [];
  private scheduled = false;
  private closed = false;
  private heartbeat: NodeJS.Timeout | null = null;
  private writtenSinceBeat = true;

  constructor(req: IncomingMessage, res: ServerResponse, heartbeatMs: number) {
    this.res = res;
    res.writeHead(200, SSE_HEADERS);
    res.flushHeaders?.();
    try {
      req.socket.setNoDelay(true);
      req.socket.setKeepAlive(true);
    } catch {}
    res.write(': connected\n\n');
    if (heartbeatMs > 0) {
      this.heartbeat = setInterval(() => {
        if (this.closed) return;
        if (!this.writtenSinceBeat) {
          this.writtenSinceBeat = true;
          this.push(': hb\n\n');
        }
      }, heartbeatMs);
      this.heartbeat.unref?.();
    }
    req.on('close', () => this.close());
    res.on('close', () => this.close());
    res.on('error', () => this.close());
  }

  push(chunk: string): void {
    if (this.closed) return;
    this.pending.push(chunk);
    if (!this.scheduled) {
      this.scheduled = true;
      setImmediate(() => this.flush());
    }
  }

  private flush(): void {
    this.scheduled = false;
    if (this.closed || !this.pending.length) return;
    const data = this.pending.join('');
    this.pending = [];
    this.writtenSinceBeat = true;
    if (this.res.writableLength > MAX_BUFFERED) {
      // Slow consumer: drop it; clients reconnect with Last-Event-ID and replay from SQLite.
      this.close();
      try {
        this.res.end();
      } catch {}
      return;
    }
    try {
      this.res.write(data);
    } catch {
      this.close();
    }
  }

  end(): void {
    if (this.pending.length) this.flush();
    this.close();
    try {
      this.res.end();
    } catch {}
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  get isClosed(): boolean {
    return this.closed;
  }
}

/** Attach an SSE stream to one thread. */
export function attachThreadSse(req: IncomingMessage, res: ServerResponse, url: URL, threadId: string): void {
  const qSince = url.searchParams.get('since');
  const lastIdHeader = req.headers['last-event-id'];
  let since: number | null = null;
  if (qSince !== null && qSince !== '' && qSince !== 'live') {
    since = Number(qSince);
    if (!Number.isFinite(since)) since = null;
  } else if (lastIdHeader) {
    const n = Number(String(lastIdHeader));
    if (Number.isFinite(n)) since = n;
  }
  const follow = url.searchParams.get('follow') !== '0' && url.searchParams.get('follow') !== 'false';
  const heartbeatMs = Number(url.searchParams.get('heartbeat') ?? CONFIG.sseHeartbeatMs) || CONFIG.sseHeartbeatMs;

  const sse = new SseWriter(req, res, heartbeatMs);
  let lastSeq = -1;

  if (since !== null) {
    const replay = readThreadEventsSince(threadId, since);
    for (const ev of replay) {
      lastSeq = Math.max(lastSeq, ev.seq);
      sse.push(threadEventFrame(ev));
    }
    sse.push(`: replay ${replay.length}\n\n`);
  } else {
    // Live-only: start after the current head.
    const head = dbGet<{ event_seq: number }>('SELECT event_seq FROM threads WHERE id = ?', threadId);
    if (head) lastSeq = head.event_seq;
  }

  if (!follow) {
    sse.end();
    return;
  }

  const unsubscribe = subscribeThread(threadId, (ev) => {
    if (ev.seq <= lastSeq) return;
    lastSeq = ev.seq;
    sse.push(threadEventFrame(ev));
  });
  res.on('close', unsubscribe);
  req.on('close', unsubscribe);
}

/** Attach an SSE stream to the workspace-wide event bus. */
export function attachGlobalSse(req: IncomingMessage, res: ServerResponse, url: URL): void {
  const typesParam = url.searchParams.get('types');
  const filterTypes = typesParam ? new Set(typesParam.split(',').map((s) => s.trim()).filter(Boolean)) : null;
  const heartbeatMs = Number(url.searchParams.get('heartbeat') ?? CONFIG.sseHeartbeatMs) || CONFIG.sseHeartbeatMs;
  const follow = url.searchParams.get('follow') !== '0' && url.searchParams.get('follow') !== 'false';
  const sse = new SseWriter(req, res, heartbeatMs);
  if (!follow) {
    sse.end();
    return;
  }
  const unsubscribe = subscribeGlobal((ev) => {
    if (filterTypes) {
      let match = false;
      for (const t of filterTypes) {
        if (ev.type === t || ev.type.startsWith(t + '.') || ev.type.endsWith('.' + t)) {
          match = true;
          break;
        }
      }
      if (!match) return;
    }
    sse.push(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
  });
  res.on('close', unsubscribe);
  req.on('close', unsubscribe);
}
