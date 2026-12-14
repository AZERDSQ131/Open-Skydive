import { parseJson } from './util.ts';
import type { MessageRow, Part, RunRow, ThreadRow } from './types.ts';

export interface LiveMessageState {
  parts: Part[];
  text: string;
  reasoning: string;
  status: string;
}

let liveProvider: ((messageId: string) => LiveMessageState | null) | null = null;

export function setLiveMessageProvider(fn: ((messageId: string) => LiveMessageState | null) | null): void {
  liveProvider = fn;
}

export function serializeMessage(row: MessageRow): Record<string, any> {
  let parts = parseJson<Part[]>(row.parts, []);
  let text = row.text || '';
  let reasoning = row.reasoning || '';
  let status = row.status;
  if (row.status === 'streaming' && liveProvider) {
    const live = liveProvider(row.id);
    if (live) {
      parts = live.parts;
      text = live.text;
      reasoning = live.reasoning;
      status = live.status;
    }
  }
  return {
    id: row.id,
    threadId: row.thread_id,
    agentId: row.agent_id,
    runId: row.run_id,
    role: row.role,
    text,
    reasoning,
    parts,
    status,
    error: row.error,
    usage: parseJson(row.usage, null),
    metadata: parseJson(row.metadata, {}),
    seq: row.seq,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

export function serializeThread(row: ThreadRow, extra: Record<string, any> = {}): Record<string, any> {
  return {
    id: row.id,
    agentId: row.agent_id,
    title: row.title,
    kind: row.kind,
    channel: row.channel,
    parentThreadId: row.parent_thread_id,
    routineId: row.routine_id,
    metadata: parseJson(row.metadata, {}),
    pinned: !!row.pinned,
    archived: !!row.archived,
    busy: !!row.busy,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastMessageAt: row.last_message_at,
    ...extra,
  };
}

export function serializeRun(row: RunRow): Record<string, any> {
  const started = row.started_at;
  const ended = row.ended_at;
  const meta = parseJson<Record<string, any>>(row.meta, {});
  return {
    id: row.id,
    threadId: row.thread_id,
    agentId: row.agent_id,
    messageId: row.message_id,
    userMessageId: row.user_message_id,
    parentRunId: row.parent_run_id,
    harness: row.harness,
    status: row.status,
    error: row.error,
    usage: parseJson(row.usage, null),
    model: row.model,
    queuedAt: row.queued_at,
    startedAt: started,
    ackAt: row.ack_at,
    firstTokenAt: row.first_token_at,
    endedAt: ended,
    durationMs: started && ended ? ended - started : null,
    ttftMs: started && row.first_token_at ? row.first_token_at - started : null,
    dispatchMs: started && row.ack_at ? row.ack_at - started : null,
    finishReason: meta.finishReason ?? null,
    meta,
  };
}
