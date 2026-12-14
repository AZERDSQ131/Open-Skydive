import { dbAll, dbRun } from './db.ts';
import { publishGlobal } from './events.ts';
import { now, parseJson, truncate } from './util.ts';

export interface FeedInput {
  agentId?: string | null;
  threadId?: string | null;
  runId?: string | null;
  type: string;
  title: string;
  body?: string | null;
  data?: Record<string, unknown>;
}

export interface FeedItem {
  id: number;
  agentId: string | null;
  threadId: string | null;
  runId: string | null;
  type: string;
  title: string;
  body: string | null;
  data: Record<string, unknown>;
  ts: number;
}

const MAX_FEED_ROWS = 5000;
let insertsSinceTrim = 0;

export function addFeed(input: FeedInput): FeedItem {
  const ts = now();
  const r = dbRun(
    'INSERT INTO feed(agent_id, thread_id, run_id, type, title, body, data, ts) VALUES (?,?,?,?,?,?,?,?)',
    input.agentId ?? null,
    input.threadId ?? null,
    input.runId ?? null,
    input.type,
    truncate(input.title, 240),
    input.body ? truncate(input.body, 2000) : null,
    JSON.stringify(input.data || {}),
    ts,
  );
  const item: FeedItem = {
    id: r.lastInsertRowid,
    agentId: input.agentId ?? null,
    threadId: input.threadId ?? null,
    runId: input.runId ?? null,
    type: input.type,
    title: truncate(input.title, 240),
    body: input.body ? truncate(input.body, 2000) : null,
    data: input.data || {},
    ts,
  };
  publishGlobal('feed', { item });
  if (++insertsSinceTrim > 500) {
    insertsSinceTrim = 0;
    dbRun('DELETE FROM feed WHERE id < (SELECT MAX(id) FROM feed) - ?', MAX_FEED_ROWS);
  }
  return item;
}

export function listFeed(opts: { limit?: number; beforeId?: number; agentId?: string; type?: string } = {}): FeedItem[] {
  const limit = Math.max(1, Math.min(opts.limit || 50, 200));
  const where: string[] = [];
  const params: any[] = [];
  if (opts.agentId) {
    where.push('agent_id = ?');
    params.push(opts.agentId);
  }
  if (opts.beforeId) {
    where.push('id < ?');
    params.push(opts.beforeId);
  }
  if (opts.type) {
    where.push('type = ?');
    params.push(opts.type);
  }
  const sql = `SELECT * FROM feed ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`;
  params.push(limit);
  return dbAll<any>(sql, ...params).map((r) => ({
    id: r.id,
    agentId: r.agent_id,
    threadId: r.thread_id,
    runId: r.run_id,
    type: r.type,
    title: r.title,
    body: r.body,
    data: parseJson(r.data, {}),
    ts: r.ts,
  }));
}
