import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dbAll, dbGet, dbRun, tx } from './db.ts';
import { publishGlobal, publishThreadEvent } from './events.ts';
import { addFeed } from './feed.ts';
import { recordRunEnd } from './metrics.ts';
import { getAgentRow, agentHarnessConfig, agentSettings } from './agents.ts';
import { agentRepoDir } from './repo.ts';
import { getMessageRow, getRunRow, getThreadRow } from './rows.ts';
import { getAgentEnv } from './secrets.ts';
import { serializeMessage, serializeRun, serializeThread, setLiveMessageProvider } from './serialize.ts';
import { adapters, getProbe, resolveHarness } from './harness/index.ts';
import { HarnessInterrupted } from './harness/types.ts';
import type { HarnessAdapter, RunContext, ToolEndInfo } from './harness/types.ts';
import { CONFIG } from './config.ts';
import { HttpError, dayKey, errorMessage, firstLine, newId, now, parseJson, truncate } from './util.ts';
import type { AgentRow, MessageRow, Part, RunRow, ThreadRow, Usage } from './types.ts';

// ---------------------------------------------------------------------------
// In-memory live state for active runs
// ---------------------------------------------------------------------------

interface TextBlockState {
  partId: string;
  partIndex: number;
  buffer: string;
  open: boolean;
}

interface PendingPermission {
  harnessRequestId: string;
  action: string;
  resources: string[];
  message?: string;
  resolving?: boolean;
}

interface ActiveRun {
  runId: string;
  threadId: string;
  agentId: string;
  messageId: string;
  userMessageId: string;
  adapter: HarnessAdapter;
  agent: AgentRow;
  thread: ThreadRow;
  harnessConfig: Record<string, any>;
  settings: Record<string, any>;
  controller: AbortController;
  ctx: RunContext;
  parts: Part[];
  textBlocks: Map<string, TextBlockState>;
  reasoningBlocks: Map<string, TextBlockState>;
  toolParts: Map<string, { partId: string; partIndex: number }>;
  blockSeq: number;
  usage: Usage;
  model: string;
  ackAt: number | null;
  firstTokenAt: number | null;
  sessionId: string | null;
  finishReason: string | null;
  pendingPermissions: Map<string, PendingPermission>;
  flushTimer: NodeJS.Timeout | null;
  startedAt: number;
  finished: boolean;
  interruptRequested: boolean;
  safetyTimer: NodeJS.Timeout | null;
  prompt: string;
}

const activeByRun = new Map<string, ActiveRun>();
const activeByThread = new Map<string, ActiveRun>();
const activeByMessage = new Map<string, ActiveRun>();

interface DoneWaiter {
  promise: Promise<RunOutcome>;
  resolve: (o: RunOutcome) => void;
}
const doneWaiters = new Map<string, DoneWaiter>();
const runHooks = new Map<string, Array<(o: RunOutcome) => void>>();

export interface RunOutcome {
  runId: string;
  threadId: string;
  status: 'succeeded' | 'failed' | 'interrupted';
  message: Record<string, any> | null;
  error: string | null;
}

export function registerRunHook(runId: string, fn: (o: RunOutcome) => void): void {
  const arr = runHooks.get(runId) || [];
  arr.push(fn);
  runHooks.set(runId, arr);
}

export function getActiveRunForThread(threadId: string): { runId: string; messageId: string } | null {
  const a = activeByThread.get(threadId);
  return a ? { runId: a.runId, messageId: a.messageId } : null;
}

export function activeRunsSnapshot(): Array<{ runId: string; threadId: string; agentId: string; startedAt: number }> {
  return [...activeByRun.values()].map((a) => ({ runId: a.runId, threadId: a.threadId, agentId: a.agentId, startedAt: a.startedAt }));
}

setLiveMessageProvider((messageId: string) => {
  const a = activeByMessage.get(messageId);
  if (!a) return null;
  return {
    parts: a.parts,
    text: a.parts.filter((p) => p.type === 'text').map((p) => (p as any).text).join(''),
    reasoning: a.parts.filter((p) => p.type === 'reasoning').map((p) => (p as any).text).join(''),
    status: 'streaming',
  };
});

// ---------------------------------------------------------------------------
// Small DB helpers
// ---------------------------------------------------------------------------

function allocateMessageSeq(threadId: string, ts: number): number {
  const row = dbGet<{ message_seq: number }>(
    'UPDATE threads SET message_seq = message_seq + 1, updated_at = ?, last_message_at = ? WHERE id = ? RETURNING message_seq',
    ts,
    ts,
    threadId,
  );
  if (!row) throw new HttpError(404, 'thread not found', 'thread_not_found');
  return row.message_seq;
}

function indexMessageFts(messageId: string, threadId: string, agentId: string | null, text: string): void {
  dbRun('DELETE FROM messages_fts WHERE message_id = ?', messageId);
  if (text && text.trim()) {
    dbRun('INSERT INTO messages_fts(message_id, thread_id, agent_id, content) VALUES (?,?,?,?)', messageId, threadId, agentId || '', text);
  }
}

function getWaiter(runId: string): DoneWaiter {
  let w = doneWaiters.get(runId);
  if (!w) {
    let resolve!: (o: RunOutcome) => void;
    const promise = new Promise<RunOutcome>((r) => {
      resolve = r;
    });
    w = { promise, resolve };
    doneWaiters.set(runId, w);
  }
  return w;
}

export function waitForRun(runId: string): Promise<RunOutcome> {
  return getWaiter(runId).promise;
}

// ---------------------------------------------------------------------------
// Submit a user message
// ---------------------------------------------------------------------------

export interface SubmitInput {
  text: string;
  files?: Array<{ name?: string; url?: string; mime?: string; mimeType?: string }>;
  metadata?: Record<string, unknown>;
  model?: string;
  parentRunId?: string;
  source?: string;
}

export interface SubmitResult {
  threadId: string;
  runId: string;
  userMessage: Record<string, any>;
  assistantMessageId: string;
  queued: boolean;
  done: Promise<RunOutcome>;
}

export async function submitUserMessage(threadId: string, input: SubmitInput): Promise<SubmitResult> {
  const thread = getThreadRow(threadId);
  if (thread.archived) throw new HttpError(409, 'thread is archived');
  const agent = getAgentRow(thread.agent_id);
  const text = typeof input.text === 'string' ? input.text : '';
  const files = Array.isArray(input.files) ? input.files : [];
  if (!text.trim() && files.length === 0) throw new HttpError(400, 'text is required');
  const adapter = await resolveHarness(agent);
  const threadMeta = parseJson<Record<string, any>>(thread.metadata, {});
  const model = String(input.model || threadMeta.model || agent.model || '');

  const ts = now();
  const userId = newId('msg');
  const assistantId = newId('msg');
  const runId = newId('run');

  const busy = activeByThread.has(threadId) || !!thread.busy;
  const newTitle = !thread.title ? firstLine(text || files[0]?.name || 'New chat', 64) : thread.title;

  const userParts: Part[] = [];
  let userPartIdx = 0;
  if (text) userParts.push({ type: 'text', id: `${userId}_p${userPartIdx++}`, text });
  for (const f of files) {
    userParts.push({
      type: 'file',
      id: `${userId}_p${userPartIdx++}`,
      name: String(f.name || 'file'),
      url: String(f.url || ''),
      mime: String(f.mime || f.mimeType || ''),
    });
  }

  tx(() => {
    const userSeq = allocateMessageSeq(threadId, ts);
    dbRun(
      `INSERT INTO messages(id, thread_id, agent_id, run_id, role, text, reasoning, parts, status, metadata, seq, created_at, updated_at, completed_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      userId, threadId, null, runId, 'user', text, '', JSON.stringify(userParts), 'complete', JSON.stringify(input.metadata || {}), userSeq, ts, ts, ts,
    );
    indexMessageFts(userId, threadId, null, text);

    const aSeq = allocateMessageSeq(threadId, ts);
    dbRun(
      `INSERT INTO messages(id, thread_id, agent_id, run_id, role, text, reasoning, parts, status, metadata, seq, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      assistantId, threadId, agent.id, runId, 'assistant', '', '', '[]', busy ? 'pending' : 'streaming', '{}', aSeq, ts, ts,
    );

    dbRun(
      `INSERT INTO runs(id, thread_id, agent_id, message_id, user_message_id, parent_run_id, harness, harness_session, status, model, queued_at, started_at, meta)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      runId, threadId, agent.id, assistantId, userId, input.parentRunId || null, adapter.key,
      thread.harness_name === adapter.key ? thread.harness_session : null,
      busy ? 'queued' : 'running', model, ts, busy ? null : ts, '{}',
    );
    dbRun('UPDATE threads SET title = ?, busy = 1, updated_at = ?, last_message_at = ? WHERE id = ?', newTitle, ts, ts, threadId);
  });

  getWaiter(runId);
  const userMessage = serializeMessage(getMessageRow(userId));
  const runRow = getRunRow(runId);
  const run = serializeRun(runRow);

  publishThreadEvent(threadId, agent.id, runId, 'message.created', { message: userMessage });
  if (newTitle !== thread.title) {
    publishThreadEvent(threadId, agent.id, null, 'thread.updated', { thread: serializeThread(getThreadRow(threadId)) });
  }

  if (busy) {
    publishThreadEvent(threadId, agent.id, runId, 'run.queued', { run, userMessage, assistantMessageId: assistantId });
  } else {
    startRunEvents(runRow, userMessage);
    void executeRun(runId);
  }

  return {
    threadId,
    runId,
    userMessage,
    assistantMessageId: assistantId,
    queued: busy,
    done: waitForRun(runId),
  };
}

function startRunEvents(runRow: RunRow, userMessage?: Record<string, any> | null): void {
  const userMsg = userMessage === undefined ? serializeMessage(getMessageRow(runRow.user_message_id!)) : userMessage;
  const run = serializeRun(getRunRow(runRow.id));
  publishThreadEvent(runRow.thread_id, runRow.agent_id, runRow.id, 'run.started', {
    run,
    userMessage: userMsg,
    assistantMessageId: runRow.message_id,
  });
  publishThreadEvent(runRow.thread_id, runRow.agent_id, runRow.id, 'message.started', {
    message: {
      id: runRow.message_id,
      threadId: runRow.thread_id,
      agentId: runRow.agent_id,
      runId: runRow.id,
      role: 'assistant',
      text: '',
      reasoning: '',
      parts: [],
      status: 'streaming',
      createdAt: now(),
    },
  });
}

// ---------------------------------------------------------------------------
// Create the active run + ctx and execute through the harness
// ---------------------------------------------------------------------------

function emit(active: ActiveRun, type: string, data: Record<string, unknown>): void {
  publishThreadEvent(active.threadId, active.agentId, active.runId, type, data);
}

async function composePrompt(active: ActiveRun): Promise<string> {
  const userMsg = getMessageRow(active.userMessageId);
  const parts = parseJson<Part[]>(userMsg.parts, []);
  const files = parts.filter((p) => p.type === 'file') as Array<{ name: string; url: string; mime?: string }>;
  let text = userMsg.text || '';
  if (files.length) {
    text += `${text ? '\n\n' : ''}[Attached files: ${files.map((f) => `${f.name} <${f.url}>`).join(', ')}]`;
  }
  // Mistral builds its own system prompt from AGENTS.md; mock ignores it. Other adapters that
  // do not load AGENTS.md natively get the persona/memory index injected once per new session.
  if (!active.sessionId && active.adapter.key !== 'mistral' && active.adapter.key !== 'mock') {
    const probe = await getProbe(active.adapter.key);
    if (!probe.loadsWorkspaceInstructions) {
      try {
        const agentsMd = readFileSync(join(agentRepoDir(active.agentId), 'AGENTS.md'), 'utf8');
        text =
          `<open_skydive_agent_context workspace="${agentRepoDir(active.agentId)}">\n${agentsMd}\n</open_skydive_agent_context>\n\n` + text;
      } catch {}
    }
  }
  return text;
}

function createActiveRun(run: RunRow, thread: ThreadRow, agent: AgentRow, adapter: HarnessAdapter): ActiveRun {
  const controller = new AbortController();
  const harnessConfig = agentHarnessConfig(agent);
  const settings = agentSettings(agent);
  const state: ActiveRun = {
    runId: run.id,
    threadId: thread.id,
    agentId: agent.id,
    messageId: run.message_id!,
    userMessageId: run.user_message_id!,
    adapter,
    agent,
    thread,
    harnessConfig,
    settings,
    controller,
    parts: [],
    textBlocks: new Map(),
    reasoningBlocks: new Map(),
    toolParts: new Map(),
    blockSeq: 0,
    usage: {},
    model: run.model || '',
    ackAt: null,
    firstTokenAt: null,
    sessionId: run.harness_session || null,
    finishReason: null,
    pendingPermissions: new Map(),
    flushTimer: null,
    startedAt: run.started_at || now(),
    finished: false,
    interruptRequested: false,
    safetyTimer: null,
    prompt: '',
    ctx: null as any,
  };

  const touch = () => scheduleFlush(state);

  const getTextBlock = (kind: 'text' | 'reasoning', blockKey: string): TextBlockState => {
    const map = kind === 'text' ? state.textBlocks : state.reasoningBlocks;
    let b = map.get(blockKey);
    if (!b) {
      const partIndex = state.parts.length;
      const partId = `${state.messageId}_p${partIndex}`;
      const part = kind === 'text' ? ({ type: 'text', id: partId, text: '' } as Part) : ({ type: 'reasoning', id: partId, text: '' } as Part);
      state.parts.push(part);
      b = { partId, partIndex, buffer: '', open: false };
      map.set(blockKey, b);
    }
    return b;
  };

  const appendDelta = (kind: 'text' | 'reasoning', delta: string, blockKey = 'default') => {
    if (state.finished || !delta) return;
    if (state.firstTokenAt === null) state.firstTokenAt = now();
    const b = getTextBlock(kind, blockKey);
    if (!b.open) {
      b.open = true;
      emit(state, `${kind}.started`, { messageId: state.messageId, partId: b.partId, partIndex: b.partIndex });
    }
    b.buffer += delta;
    const part = state.parts[b.partIndex] as any;
    part.text = b.buffer;
    emit(state, `${kind}.delta`, { messageId: state.messageId, partId: b.partId, delta });
    touch();
  };

  const endBlock = (kind: 'text' | 'reasoning', blockKey = 'default') => {
    const map = kind === 'text' ? state.textBlocks : state.reasoningBlocks;
    const b = map.get(blockKey);
    if (!b || !b.open) return;
    b.open = false;
    emit(state, `${kind}.ended`, { messageId: state.messageId, partId: b.partId, text: b.buffer });
    touch();
  };

  const ctx: RunContext = {
    agent,
    thread,
    runId: run.id,
    messageId: state.messageId,
    workspace: agentRepoDir(agent.id),
    model: state.model,
    harnessConfig,
    settings,
    env: getAgentEnv(agent.id),
    signal: controller.signal,
    sessionId: state.sessionId,
    text(delta: string, block?: string) {
      appendDelta('text', delta, block || 'default');
    },
    endText(block?: string) {
      endBlock('text', block || 'default');
    },
    reasoning(delta: string, block?: string) {
      appendDelta('reasoning', delta, block || 'default');
    },
    endReasoning(block?: string) {
      endBlock('reasoning', block || 'default');
    },
    toolStart(toolCallId: string, name: string, input?: any) {
      if (state.finished) return;
      if (state.toolParts.has(toolCallId)) return;
      if (state.firstTokenAt === null) state.firstTokenAt = now();
      const partIndex = state.parts.length;
      const partId = `${state.messageId}_p${partIndex}`;
      const part: Part = {
        type: 'tool',
        id: partId,
        toolCallId,
        name: name || 'tool',
        status: 'running',
        ...(input !== undefined ? { input } : {}),
      };
      state.parts.push(part);
      state.toolParts.set(toolCallId, { partId, partIndex });
      emit(state, 'tool.started', { messageId: state.messageId, partId, partIndex, toolCallId, name: part.name, input });
      touch();
    },
    toolInput(toolCallId: string, delta?: string, fullText?: string, input?: any) {
      if (state.finished) return;
      let ref = state.toolParts.get(toolCallId);
      if (!ref) {
        ctx.toolStart(toolCallId, 'tool');
        ref = state.toolParts.get(toolCallId)!;
      }
      const part = state.parts[ref.partIndex] as any;
      if (delta) {
        part.inputRaw = (part.inputRaw || '') + delta;
        emit(state, 'tool.delta', { messageId: state.messageId, toolCallId, delta });
      }
      if (fullText !== undefined) {
        part.inputRaw = fullText;
        try {
          part.input = fullText ? JSON.parse(fullText) : undefined;
        } catch {
          /* keep raw text */
        }
      }
      if (input !== undefined) part.input = input;
      if (delta || fullText !== undefined || input !== undefined) {
        emit(state, 'tool.input', {
          messageId: state.messageId,
          partId: ref.partId,
          toolCallId,
          name: part.name,
          input: part.input,
          inputRaw: part.inputRaw,
        });
        touch();
      }
    },
    toolEnd(toolCallId: string, info: ToolEndInfo) {
      if (state.finished) return;
      let ref = state.toolParts.get(toolCallId);
      if (!ref) {
        ctx.toolStart(toolCallId, 'tool');
        ref = state.toolParts.get(toolCallId)!;
      }
      const part = state.parts[ref.partIndex] as any;
      const isError = !!(info.isError || info.error);
      part.status = isError ? 'error' : 'completed';
      if (info.output !== undefined) part.output = info.output;
      if (info.error !== undefined) part.error = info.error;
      if (info.durationMs !== undefined) part.durationMs = info.durationMs;
      emit(state, 'tool.completed', { messageId: state.messageId, partId: ref.partId, toolCallId, part });
      touch();
    },
    permission(requestId: string, data) {
      if (state.finished) return;
      state.pendingPermissions.set(requestId, {
        harnessRequestId: requestId,
        action: data.action,
        resources: data.resources || [],
        message: data.message,
      });
      emit(state, 'permission.requested', {
        requestId,
        runId: state.runId,
        threadId: state.threadId,
        agentId: state.agentId,
        messageId: state.messageId,
        action: data.action,
        resources: data.resources || [],
        message: data.message || '',
        metadata: data.metadata || {},
      });
      if (settings.autoApprove) {
        queueMicrotask(() => {
          void respondPermissionInternal(state, requestId, 'allow', true).catch(() => {});
        });
      }
    },
    usage(u: Usage, model?: string) {
      if (state.finished) return;
      if (model) {
        state.model = model;
        state.ctx.model = model;
      }
      if (u && Object.keys(u).length) {
        state.usage = { ...state.usage, ...u };
        emit(state, 'usage', { runId: state.runId, usage: state.usage, model: state.model });
        touch();
      }
    },
    setSession(sessionId: string) {
      if (!sessionId || state.sessionId === sessionId) return;
      state.sessionId = sessionId;
      state.ctx.sessionId = sessionId;
      dbRun('UPDATE runs SET harness_session = ? WHERE id = ?', sessionId, state.runId);
      dbRun("UPDATE threads SET harness_session = ?, harness_name = ? WHERE id = ?", sessionId, state.adapter.key, state.threadId);
    },
    ack() {
      if (state.ackAt === null) state.ackAt = now();
    },
    finishReason: undefined,
  };
  state.ctx = ctx;
  return state;
}

function scheduleFlush(state: ActiveRun): void {
  if (state.flushTimer || state.finished) return;
  state.flushTimer = setTimeout(() => {
    state.flushTimer = null;
    persistAssistant(state, false);
  }, 200);
  state.flushTimer.unref?.();
}

function persistAssistant(state: ActiveRun, final: boolean, status?: string, error?: string | null): void {
  const text = state.parts.filter((p) => p.type === 'text').map((p) => (p as any).text).join('');
  const reasoning = state.parts.filter((p) => p.type === 'reasoning').map((p) => (p as any).text).join('');
  const ts = now();
  if (final) {
    dbRun(
      `UPDATE messages SET text = ?, reasoning = ?, parts = ?, usage = ?, status = ?, error = ?, updated_at = ?, completed_at = ? WHERE id = ?`,
      text, reasoning, JSON.stringify(state.parts), JSON.stringify(state.usage), status || 'complete', error ?? null, ts, ts, state.messageId,
    );
  } else {
    dbRun(
      `UPDATE messages SET text = ?, reasoning = ?, parts = ?, usage = ?, updated_at = ? WHERE id = ? AND status = 'streaming'`,
      text, reasoning, JSON.stringify(state.parts), JSON.stringify(state.usage), ts, state.messageId,
    );
  }
}

async function executeRun(runId: string): Promise<void> {
  const run = getRunRow(runId);
  const thread = getThreadRow(run.thread_id);
  const agent = getAgentRow(run.agent_id);
  const adapter = adapters[run.harness];
  if (!adapter) {
    await failRunBeforeStart(run, thread, agent, `unknown harness: ${run.harness}`);
    return;
  }
  const active = createActiveRun(run, thread, agent, adapter);
  activeByRun.set(runId, active);
  activeByThread.set(thread.id, active);
  activeByMessage.set(active.messageId, active);
  try {
    active.prompt = await composePrompt(active);
    if (active.interruptRequested) {
      await finalizeRun(active, { status: 'interrupted' });
      return;
    }
    await adapter.send(active.ctx, active.prompt);
    if (active.finished) return;
    if (active.ctx.finishReason) active.finishReason = active.ctx.finishReason;
    await finalizeRun(active, { status: active.interruptRequested ? 'interrupted' : 'succeeded' });
  } catch (err: any) {
    if (active.finished) return;
    if (err instanceof HarnessInterrupted || active.interruptRequested) {
      await finalizeRun(active, { status: 'interrupted' });
    } else {
      const msg = errorMessage(err);
      const code = err?.code ? `[${err.code}] ` : '';
      await finalizeRun(active, { status: 'failed', error: (code + msg).slice(0, 4000) });
    }
  }
}

async function failRunBeforeStart(run: RunRow, thread: ThreadRow, agent: AgentRow, error: string): Promise<void> {
  const ts = now();
  const nextQueued = hasQueued(run.thread_id);
  tx(() => {
    dbRun("UPDATE runs SET status = 'failed', error = ?, ended_at = ? WHERE id = ?", error, ts, run.id);
    dbRun("UPDATE messages SET status = 'failed', error = ?, completed_at = ?, updated_at = ? WHERE id = ?", error, ts, ts, run.message_id);
    dbRun('UPDATE threads SET busy = ?, updated_at = ? WHERE id = ?', nextQueued ? 1 : 0, ts, run.thread_id);
  });
  const message = serializeMessage(getMessageRow(run.message_id!));
  publishThreadEvent(run.thread_id, agent.id, run.id, 'run.failed', {
    runId: run.id,
    error,
    message,
    durationMs: 0,
  });
  finishWaiter(run.id, { runId: run.id, threadId: run.thread_id, status: 'failed', message, error });
  if (nextQueued) startNextQueued(run.thread_id);
}

function hasQueued(threadId: string): boolean {
  return !!dbGet("SELECT 1 AS x FROM runs WHERE thread_id = ? AND status = 'queued' LIMIT 1", threadId);
}

async function finalizeRun(
  active: ActiveRun,
  outcome: { status: 'succeeded' | 'failed' | 'interrupted'; error?: string },
): Promise<void> {
  if (active.finished) return;
  active.finished = true;
  if (active.flushTimer) {
    clearTimeout(active.flushTimer);
    active.flushTimer = null;
  }
  if (active.safetyTimer) clearTimeout(active.safetyTimer);

  // Close any blocks left open by the harness.
  for (const [key, b] of active.textBlocks) {
    if (b.open) {
      b.open = false;
      emit(active, 'text.ended', { messageId: active.messageId, partId: b.partId, text: b.buffer });
    }
  }
  for (const [key, b] of active.reasoningBlocks) {
    if (b.open) {
      b.open = false;
      emit(active, 'reasoning.ended', { messageId: active.messageId, partId: b.partId, text: b.buffer });
    }
  }
  if (active.ctx.finishReason && !active.finishReason) active.finishReason = active.ctx.finishReason;

  const ts = now();
  const status = outcome.status;
  const error = outcome.error || null;
  const messageStatus = status === 'succeeded' ? 'complete' : status === 'interrupted' ? 'interrupted' : 'failed';
  const nextQueued = hasQueued(active.threadId);

  const startedAt = active.startedAt;
  const ackAt = active.ackAt ?? (status === 'failed' && active.firstTokenAt === null ? null : ts);
  const firstTokenAt = active.firstTokenAt;
  const durationMs = Math.max(0, ts - startedAt);
  const ttftMs = firstTokenAt !== null ? Math.max(0, firstTokenAt - startedAt) : null;
  const dispatchMs = ackAt !== null ? Math.max(0, ackAt - startedAt) : null;
  const meta = { finishReason: active.finishReason, promptChars: active.prompt.length };

  tx(() => {
    persistAssistant(active, true, messageStatus, error);
    dbRun(
      `UPDATE runs SET status = ?, error = ?, usage = ?, model = ?, harness_session = ?, ack_at = ?, first_token_at = ?, ended_at = ?, meta = ? WHERE id = ?`,
      status, error, JSON.stringify(active.usage), active.model || null, active.sessionId,
      ackAt, firstTokenAt, ts, JSON.stringify(meta), active.runId,
    );
    dbRun('UPDATE threads SET busy = ?, updated_at = ? WHERE id = ?', nextQueued ? 1 : 0, ts, active.threadId);
    const text = active.parts.filter((p) => p.type === 'text').map((p) => (p as any).text).join('');
    indexMessageFts(active.messageId, active.threadId, active.agentId, text);
    const day = dayKey(ts);
    const failedInc = status === 'failed' ? 1 : 0;
    const ttftInc = ttftMs !== null ? 1 : 0;
    dbRun(
      `INSERT INTO usage_daily(day, agent_id, runs, failed, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost, duration_ms, ttft_ms_sum, ttft_count)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(day, agent_id) DO UPDATE SET
         runs = runs + 1, failed = failed + excluded.failed,
         input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens,
         cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
         cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
         cost = cost + excluded.cost, duration_ms = duration_ms + excluded.duration_ms,
         ttft_ms_sum = ttft_ms_sum + excluded.ttft_ms_sum, ttft_count = ttft_count + excluded.ttft_count`,
      day, active.agentId, 1, failedInc,
      Number(active.usage.input || 0), Number(active.usage.output || 0),
      Number(active.usage.cacheRead || 0), Number(active.usage.cacheWrite || 0),
      Number(active.usage.cost || 0), durationMs, ttftMs ?? 0, ttftInc,
    );
  });

  activeByRun.delete(active.runId);
  if (activeByThread.get(active.threadId) === active) activeByThread.delete(active.threadId);
  activeByMessage.delete(active.messageId);

  recordRunEnd({
    ttftMs,
    durationMs,
    dispatchMs,
    status,
    harness: active.adapter.key,
    outputTokens: Number(active.usage.output || 0),
  });

  const message = serializeMessage(getMessageRow(active.messageId));
  const run = serializeRun(getRunRow(active.runId));

  // Feed entry (also publishes a global event).
  if (status === 'failed') {
    addFeed({
      agentId: active.agentId,
      threadId: active.threadId,
      runId: active.runId,
      type: 'run.failed',
      title: `${active.agent.name} hit an error`,
      body: truncate(error || 'run failed', 240),
      data: { harness: active.adapter.key },
    });
  } else {
    addFeed({
      agentId: active.agentId,
      threadId: active.threadId,
      runId: active.runId,
      type: status === 'interrupted' ? 'run.interrupted' : 'run.completed',
      title: status === 'interrupted' ? `${active.agent.name} run interrupted` : `${active.agent.name} finished a run`,
      body: firstLine(message.text || '', 180),
      data: { harness: active.adapter.key, durationMs, ttftMs },
    });
  }

  // Thread state update before the terminal event so UIs see a coherent busy flag.
  publishThreadEvent(active.threadId, active.agentId, null, 'thread.updated', {
    thread: serializeThread(getThreadRow(active.threadId)),
  });

  if (status === 'failed') {
    emit(active, 'run.failed', {
      runId: active.runId,
      error: error || 'run failed',
      message,
      run,
      durationMs,
      ttftMs,
      dispatchMs,
    });
  } else {
    emit(active, 'run.completed', {
      runId: active.runId,
      status,
      message,
      run,
      usage: active.usage,
      model: active.model || null,
      durationMs,
      ttftMs,
      dispatchMs,
      startedAt,
      endedAt: ts,
      ...(error ? { error } : {}),
    });
  }

  const runOutcome: RunOutcome = { runId: active.runId, threadId: active.threadId, status, message, error };
  finishWaiter(active.runId, runOutcome);
  publishGlobal('run.finished', {
    runId: active.runId,
    threadId: active.threadId,
    agentId: active.agentId,
    status,
    durationMs,
    ttftMs,
  });

  // Sync the agent repository (memory index, FTS, skills, auto-commit) off the hot path.
  setImmediate(() => {
    import('./repo.ts')
      .then(({ syncAgentRepo }) => syncAgentRepo(active.agent, `agent: ${status === 'succeeded' ? 'run' : status} — ${firstLine(active.prompt, 60)}`))
      .catch(() => {});
  });

  if (nextQueued) startNextQueued(active.threadId);
}

function finishWaiter(runId: string, outcome: RunOutcome): void {
  const w = doneWaiters.get(runId);
  if (w) {
    doneWaiters.delete(runId);
    w.resolve(outcome);
  }
  const hooks = runHooks.get(runId);
  if (hooks) {
    runHooks.delete(runId);
    for (const fn of hooks) {
      try {
        fn(outcome);
      } catch (err) {
        if (process.env.OPEN_SKYDIVE_DEBUG || process.env.SKYDIVE_DEBUG) console.error('[run-hook] error', err);
      }
    }
  }
}

function startNextQueued(threadId: string): void {
  if (activeByThread.has(threadId)) return;
  const next = dbGet<RunRow>("SELECT * FROM runs WHERE thread_id = ? AND status = 'queued' ORDER BY queued_at ASC, id ASC LIMIT 1", threadId);
  if (!next) {
    dbRun('UPDATE threads SET busy = 0, updated_at = ? WHERE id = ?', now(), threadId);
    publishThreadEvent(threadId, null, null, 'thread.updated', { thread: serializeThread(getThreadRow(threadId)) });
    return;
  }
  const ts = now();
  tx(() => {
    dbRun("UPDATE runs SET status = 'running', started_at = ? WHERE id = ?", ts, next.id);
    dbRun("UPDATE messages SET status = 'streaming', updated_at = ? WHERE id = ?", ts, next.message_id);
    dbRun('UPDATE threads SET busy = 1, updated_at = ? WHERE id = ?', ts, threadId);
  });
  startRunEvents(getRunRow(next.id), null);
  void executeRun(next.id);
}

// ---------------------------------------------------------------------------
// Interrupt + permission replies
// ---------------------------------------------------------------------------

/** Cancel runs that are still queued on a thread (e.g. when voice listening is paused). */
export function cancelQueuedRuns(threadId: string, reason = 'Cancelled by user'): number {
  const queued = dbAll<RunRow>("SELECT * FROM runs WHERE thread_id = ? AND status = 'queued' ORDER BY queued_at ASC", threadId);
  if (!queued.length) return 0;
  const ts = now();
  for (const run of queued) {
    tx(() => {
      dbRun("UPDATE runs SET status = 'interrupted', error = ?, ended_at = ? WHERE id = ?", reason, ts, run.id);
      dbRun(
        "UPDATE messages SET status = 'interrupted', error = ?, updated_at = ?, completed_at = ? WHERE id = ? AND status IN ('pending', 'streaming')",
        reason,
        ts,
        ts,
        run.message_id,
      );
    });
    const message = run.message_id ? serializeMessage(getMessageRow(run.message_id)) : null;
    publishThreadEvent(threadId, run.agent_id, run.id, 'run.completed', {
      runId: run.id,
      status: 'interrupted',
      message,
      run: serializeRun(getRunRow(run.id)),
      usage: {},
      model: run.model || null,
      durationMs: 0,
      ttftMs: null,
      dispatchMs: null,
      startedAt: null,
      endedAt: ts,
      error: reason,
    });
    finishWaiter(run.id, { runId: run.id, threadId, status: 'interrupted', message, error: reason });
  }
  if (!activeByThread.has(threadId)) {
    dbRun('UPDATE threads SET busy = 0, updated_at = ? WHERE id = ?', ts, threadId);
  }
  publishThreadEvent(threadId, null, null, 'thread.updated', { thread: serializeThread(getThreadRow(threadId)) });
  return queued.length;
}

export async function interruptThread(threadId: string): Promise<{ interrupted: boolean; runId?: string }> {
  getThreadRow(threadId);
  const active = activeByThread.get(threadId);
  if (!active || active.finished) return { interrupted: false };
  active.interruptRequested = true;
  try {
    await active.adapter.interrupt?.({
      thread: active.thread,
      agent: active.agent,
      run: getRunRow(active.runId),
      sessionId: active.sessionId || active.thread.harness_session,
      harnessConfig: active.harnessConfig,
      signal: active.controller.signal,
    });
  } catch {}
  // For adapters driven by subprocess/HTTP signals (mock, CLI) aborting unblocks the run.
  try {
    active.controller.abort();
  } catch {}
  if (!active.finished) {
    active.safetyTimer = setTimeout(() => {
      if (!active.finished) void finalizeRun(active, { status: 'interrupted' });
    }, 6000);
    active.safetyTimer.unref?.();
  }
  return { interrupted: true, runId: active.runId };
}

async function respondPermissionInternal(
  active: ActiveRun,
  requestId: string,
  decision: 'allow' | 'deny' | 'always',
  auto: boolean,
): Promise<boolean> {
  const pending = active.pendingPermissions.get(requestId);
  if (!pending || pending.resolving) {
    if (auto) return false;
    throw new HttpError(404, `permission request not found: ${requestId}`, 'permission_not_found');
  }
  pending.resolving = true;
  let ok = false;
  try {
    ok = active.adapter.replyPermission
      ? await active.adapter.replyPermission({
          runId: active.runId,
          harnessRequestId: pending.harnessRequestId,
          sessionId: active.sessionId || active.thread.harness_session,
          decision: decision === 'deny' ? 'deny' : 'allow',
          always: decision === 'always',
          harnessConfig: active.harnessConfig,
          agent: active.agent,
        })
      : false;
  } catch {
    ok = false;
  }
  active.pendingPermissions.delete(requestId);
  emit(active, 'permission.resolved', { requestId, runId: active.runId, decision, auto, ok });
  return ok;
}

export async function respondPermission(
  threadId: string,
  requestId: string,
  decision: 'allow' | 'deny' | 'always',
): Promise<{ ok: boolean; requestId: string; decision: string }> {
  getThreadRow(threadId);
  const active = activeByThread.get(threadId);
  if (!active) throw new HttpError(404, 'no active run on this thread', 'no_active_run');
  if (!active.pendingPermissions.has(requestId)) {
    throw new HttpError(404, `permission request not found: ${requestId}`, 'permission_not_found');
  }
  const ok = await respondPermissionInternal(active, requestId, decision, false);
  return { ok, requestId, decision };
}

// ---------------------------------------------------------------------------
// Boot recovery
// ---------------------------------------------------------------------------

export function recoverRunsOnBoot(): { interrupted: number; resumedQueued: number } {
  const ts = now();
  const stale = dbAll<RunRow>("SELECT * FROM runs WHERE status = 'running'");
  for (const r of stale) {
    const err = 'Backend restarted while the run was in progress';
    dbRun("UPDATE runs SET status = 'interrupted', error = ?, ended_at = ? WHERE id = ?", err, ts, r.id);
    dbRun("UPDATE messages SET status = 'interrupted', error = ?, completed_at = ?, updated_at = ? WHERE id = ? AND status = 'streaming'", err, ts, ts, r.message_id);
    addFeed({
      agentId: r.agent_id,
      threadId: r.thread_id,
      runId: r.id,
      type: 'run.interrupted',
      title: 'Run interrupted by restart',
      body: err,
    });
  }
  // Clear busy flags; requeue drains will set them again.
  dbRun('UPDATE threads SET busy = 0 WHERE busy = 1');
  const queuedThreads = dbAll<{ thread_id: string }>("SELECT DISTINCT thread_id FROM runs WHERE status = 'queued'");
  let resumedQueued = 0;
  for (const t of queuedThreads) {
    resumedQueued += dbGet<{ n: number }>("SELECT COUNT(*) AS n FROM runs WHERE thread_id = ? AND status = 'queued'", t.thread_id)?.n || 0;
    startNextQueued(t.thread_id);
  }
  return { interrupted: stale.length, resumedQueued };
}
