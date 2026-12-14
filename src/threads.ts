import { dbAll, dbGet, dbRun, tx } from './db.ts';
import { publishGlobal, publishThreadEvent } from './events.ts';
import { addFeed } from './feed.ts';
import { getAgentRow, serializeAgent } from './agents.ts';
import { getMessageRow, getRunRow, getThreadRow } from './rows.ts';
import { serializeMessage, serializeRun, serializeThread } from './serialize.ts';
import { submitUserMessage, registerRunHook, getActiveRunForThread } from './turns.ts';
import type { RunOutcome } from './turns.ts';
import { HttpError, ftsQuery, firstLine, newId, now, parseJson, truncate } from './util.ts';
import type { MessageRow, RunRow, ThreadRow } from './types.ts';

export interface CreateThreadInput {
  agentId: string;
  title?: string;
  kind?: string;
  channel?: string;
  parentThreadId?: string | null;
  routineId?: string | null;
  metadata?: Record<string, unknown>;
}

export function createThread(input: CreateThreadInput): Record<string, any> {
  const agent = getAgentRow(input.agentId);
  const id = newId('thr');
  const ts = now();
  const kind = input.kind || 'chat';
  const channel = input.channel || 'web';
  const title = (input.title || '').trim();
  dbRun(
    `INSERT INTO threads(id, agent_id, title, kind, channel, parent_thread_id, routine_id, metadata, created_at, updated_at, last_message_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    id, agent.id, title, kind, channel, input.parentThreadId || null, input.routineId || null,
    JSON.stringify(input.metadata || {}), ts, ts, ts,
  );
  const thread = serializeThread(getThreadRow(id));
  publishThreadEvent(id, agent.id, null, 'thread.created', { thread });
  publishGlobal('thread.created', { thread });
  return thread;
}

export function listThreads(opts: {
  agentId?: string;
  archived?: boolean;
  q?: string;
  limit?: number;
  offset?: number;
  kind?: string;
} = {}): Record<string, any> {
  const limit = Math.max(1, Math.min(opts.limit || 40, 200));
  const offset = Math.max(0, opts.offset || 0);
  const where: string[] = [];
  const params: any[] = [];
  if (opts.agentId) {
    where.push('t.agent_id = ?');
    params.push(opts.agentId);
  }
  if (!opts.archived) where.push('t.archived = 0');
  if (opts.kind) {
    where.push('t.kind = ?');
    params.push(opts.kind);
  }
  if (opts.q) {
    where.push('(t.title LIKE ? OR EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND m.text LIKE ? LIMIT 1))');
    params.push(`%${opts.q}%`, `%${opts.q}%`);
  }
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const total = dbGet<{ n: number }>(`SELECT COUNT(*) AS n FROM threads t ${whereSql}`, ...params)?.n || 0;
  const rows = dbAll<ThreadRow>(
    `SELECT t.* FROM threads t ${whereSql}
     ORDER BY t.pinned DESC, COALESCE(t.last_message_at, t.created_at) DESC, t.id DESC
     LIMIT ? OFFSET ?`,
    ...params, limit, offset,
  );
  const data = rows.map((t) => {
    const last = dbGet<MessageRow>('SELECT * FROM messages WHERE thread_id = ? ORDER BY seq DESC LIMIT 1', t.id);
    const agent = dbGet<{ name: string; handle: string; avatar: string }>('SELECT name, handle, avatar FROM agents WHERE id = ?', t.agent_id);
    return serializeThread(t, {
      lastMessage: last
        ? {
            id: last.id,
            role: last.role,
            text: truncate(last.text || '', 180),
            status: last.status,
            createdAt: last.created_at,
            agentId: last.agent_id,
          }
        : null,
      agentName: agent?.name || '',
      agentHandle: agent?.handle || '',
      agentAvatar: agent?.avatar || '',
      activeRunId: getActiveRunForThread(t.id)?.runId || null,
    });
  });
  return { data, total, limit, offset, hasMore: offset + data.length < total };
}

export function getThreadDetail(id: string): Record<string, any> {
  const row = getThreadRow(id);
  const agent = dbGet<{ id: string }>('SELECT id FROM agents WHERE id = ?', row.agent_id);
  let agentSummary: Record<string, any> | null = null;
  if (agent) {
    const a = getAgentRow(row.agent_id);
    agentSummary = {
      id: a.id,
      name: a.name,
      handle: a.handle,
      avatar: a.avatar,
      harness: a.harness,
      model: a.model,
    };
  }
  const active = getActiveRunForThread(id);
  const last = dbGet<MessageRow>('SELECT * FROM messages WHERE thread_id = ? ORDER BY seq DESC LIMIT 1', id);
  return serializeThread(row, {
    agent: agentSummary,
    activeRunId: active?.runId || null,
    activeMessageId: active?.messageId || null,
    lastMessage: last ? serializeMessage(last) : null,
  });
}

export function updateThread(id: string, patch: { title?: string; pinned?: boolean; archived?: boolean; metadata?: Record<string, unknown> }): Record<string, any> {
  const row = getThreadRow(id);
  const ts = now();
  const title = patch.title !== undefined ? String(patch.title).slice(0, 200) : row.title;
  const pinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : row.pinned;
  const archived = patch.archived !== undefined ? (patch.archived ? 1 : 0) : row.archived;
  const metadata = patch.metadata !== undefined ? JSON.stringify({ ...parseJson(row.metadata, {}), ...patch.metadata }) : row.metadata;
  dbRun('UPDATE threads SET title = ?, pinned = ?, archived = ?, metadata = ?, updated_at = ? WHERE id = ?', title, pinned, archived, metadata, ts, id);
  const thread = serializeThread(getThreadRow(id));
  publishThreadEvent(id, row.agent_id, null, 'thread.updated', { thread });
  publishGlobal('thread.updated', { thread });
  return thread;
}

export function deleteThread(id: string): void {
  const row = getThreadRow(id);
  tx(() => {
    dbRun('DELETE FROM events WHERE thread_id = ?', id);
    dbRun('DELETE FROM messages_fts WHERE thread_id = ?', id);
    dbRun('DELETE FROM messages WHERE thread_id = ?', id);
    dbRun('DELETE FROM runs WHERE thread_id = ?', id);
    dbRun('DELETE FROM threads WHERE id = ?', id);
  });
  publishGlobal('thread.deleted', { threadId: id, agentId: row.agent_id });
}

export function listMessages(
  threadId: string,
  opts: { limit?: number; beforeSeq?: number | null; afterSeq?: number | null } = {},
): Record<string, any> {
  getThreadRow(threadId);
  const limit = Math.max(1, Math.min(opts.limit || 60, 500));
  let rows: MessageRow[];
  if (opts.afterSeq !== undefined && opts.afterSeq !== null) {
    rows = dbAll<MessageRow>('SELECT * FROM messages WHERE thread_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?', threadId, opts.afterSeq, limit);
    return { data: rows.map(serializeMessage), hasMore: false };
  }
  if (opts.beforeSeq !== undefined && opts.beforeSeq !== null) {
    rows = dbAll<MessageRow>('SELECT * FROM messages WHERE thread_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?', threadId, opts.beforeSeq, limit + 1);
  } else {
    rows = dbAll<MessageRow>('SELECT * FROM messages WHERE thread_id = ? ORDER BY seq DESC LIMIT ?', threadId, limit + 1);
  }
  const hasMore = rows.length > limit;
  if (hasMore) rows = rows.slice(0, limit);
  rows.reverse();
  return { data: rows.map(serializeMessage), hasMore, oldestSeq: rows.length ? rows[0].seq : null };
}

export function getMessageDetail(threadId: string | null, messageId: string): Record<string, any> {
  const row = getMessageRow(messageId);
  if (threadId && row.thread_id !== threadId) throw new HttpError(404, 'message not found in thread', 'message_not_found');
  return serializeMessage(row);
}

export function listRuns(threadId: string, limit = 30): Record<string, any>[] {
  getThreadRow(threadId);
  return dbAll<RunRow>('SELECT * FROM runs WHERE thread_id = ? ORDER BY queued_at DESC, id DESC LIMIT ?', threadId, Math.max(1, Math.min(limit, 100))).map(serializeRun);
}

export function getRunDetail(id: string): Record<string, any> {
  return serializeRun(getRunRow(id));
}

export function searchMessages(opts: { q: string; agentId?: string; threadId?: string; limit?: number }): Array<Record<string, any>> {
  const q = ftsQuery(opts.q || '');
  if (!q) return [];
  const limit = Math.max(1, Math.min(opts.limit || 20, 100));
  try {
    let rows: any[];
    if (opts.threadId) {
      rows = dbAll(
        `SELECT message_id, thread_id, snippet(messages_fts, 3, '', '', '…', 20) AS snippet, bm25(messages_fts) AS score
         FROM messages_fts WHERE messages_fts MATCH ? AND thread_id = ? ORDER BY score LIMIT ?`,
        q, opts.threadId, limit,
      );
    } else if (opts.agentId) {
      rows = dbAll(
        `SELECT message_id, thread_id, snippet(messages_fts, 3, '', '', '…', 20) AS snippet, bm25(messages_fts) AS score
         FROM messages_fts WHERE messages_fts MATCH ? AND agent_id = ? ORDER BY score LIMIT ?`,
        q, opts.agentId, limit,
      );
    } else {
      rows = dbAll(
        `SELECT message_id, thread_id, snippet(messages_fts, 3, '', '', '…', 20) AS snippet, bm25(messages_fts) AS score
         FROM messages_fts WHERE messages_fts MATCH ? ORDER BY score LIMIT ?`,
        q, limit,
      );
    }
    return rows.map((r) => ({ messageId: r.message_id, threadId: r.thread_id, snippet: r.snippet, score: -r.score }));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Subagent delegation: another agent runs a task in a child thread and reports back
// ---------------------------------------------------------------------------

export async function delegateToAgent(
  parentThreadId: string,
  input: { agentId: string; text: string; title?: string; wait?: boolean; wake?: boolean },
): Promise<Record<string, any>> {
  const parent = getThreadRow(parentThreadId);
  const target = getAgentRow(input.agentId);
  if (!input.text || !input.text.trim()) throw new HttpError(400, 'text is required');
  const title = input.title || `Subagent: ${firstLine(input.text, 48)}`;
  const child = createThread({
    agentId: target.id,
    title,
    kind: 'subagent',
    parentThreadId,
    metadata: { delegatedBy: parent.agent_id },
  });
  const result = await submitUserMessage(child.id as string, { text: input.text, source: 'subagent' });

  const deliver = (outcome: RunOutcome) => {
    const msg = outcome.message;
    const ts = now();
    const msgId = newId('msg');
    const text = msg?.text || (outcome.error ? `Subagent failed: ${outcome.error}` : '');
    const parts = Array.isArray(msg?.parts) ? msg.parts : [{ type: 'text', id: `${msgId}_p0`, text }];
    tx(() => {
      const row = dbGet<{ message_seq: number }>('UPDATE threads SET message_seq = message_seq + 1, updated_at = ?, last_message_at = ? WHERE id = ? RETURNING message_seq', ts, ts, parentThreadId);
      if (!row) return;
      dbRun(
        `INSERT INTO messages(id, thread_id, agent_id, run_id, role, text, reasoning, parts, status, error, metadata, seq, created_at, updated_at, completed_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        msgId, parentThreadId, target.id, outcome.runId, 'assistant', text, msg?.reasoning || '', JSON.stringify(parts),
        outcome.status === 'succeeded' ? 'complete' : 'failed', outcome.error || null,
        JSON.stringify({ subagent: { threadId: child.id, agentId: target.id, runId: outcome.runId, status: outcome.status } }),
        row.message_seq, ts, ts, ts,
      );
    });
    const stored = getMessageRow(msgId);
    publishThreadEvent(parentThreadId, target.id, outcome.runId, 'message.created', {
      message: serializeMessage(stored),
      subagent: { threadId: child.id, agentId: target.id, runId: outcome.runId, status: outcome.status },
    });
    publishThreadEvent(parentThreadId, target.id, outcome.runId, 'subagent.completed', {
      threadId: child.id,
      agentId: target.id,
      runId: outcome.runId,
      status: outcome.status,
      text: truncate(text, 2000),
    });
    addFeed({
      agentId: target.id,
      threadId: parentThreadId,
      runId: outcome.runId,
      type: 'subagent.completed',
      title: `${target.name} reported back to ${getAgentRow(parent.agent_id).name}`,
      body: firstLine(text, 180),
      data: { childThreadId: child.id },
    });
    if (input.wake) {
      void submitUserMessage(parentThreadId, {
        text: `Result from subagent ${target.name} (thread ${child.id}):\n\n${truncate(text, 8000)}`,
        metadata: { fromSubagent: { threadId: child.id, agentId: target.id } },
        source: 'subagent',
      }).catch(() => {});
    }
  };
  registerRunHook(result.runId, deliver);

  const base = {
    parentThreadId,
    thread: child,
    runId: result.runId,
    userMessageId: result.userMessage.id,
    assistantMessageId: result.assistantMessageId,
  };
  if (input.wait) {
    const outcome = await result.done;
    return { ...base, status: outcome.status, result: outcome.message, error: outcome.error };
  }
  return base;
}
