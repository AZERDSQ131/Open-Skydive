import type { AgentRow, RunRow, ThreadRow, Usage } from '../types.ts';

export interface HarnessModel {
  id: string;
  name?: string;
  provider?: string;
  contextWindow?: number;
  cost?: unknown;
  raw?: unknown;
}

export interface HarnessProbe {
  key: string;
  base: string;
  transport: string;
  installed: boolean;
  ready: boolean;
  detail: string;
  version?: string;
  hint?: string;
  /** True when the harness loads AGENTS.md/persona from the agent workspace by itself. */
  loadsWorkspaceInstructions: boolean;
  capabilities: string[];
}

export interface ToolEndInfo {
  output?: string;
  error?: string;
  isError?: boolean;
  durationMs?: number;
}

export interface RunContext {
  agent: AgentRow;
  thread: ThreadRow;
  runId: string;
  messageId: string;
  workspace: string;
  /** Effective model string (thread override > agent model > ''). */
  model: string;
  harnessConfig: Record<string, any>;
  settings: Record<string, any>;
  env: Record<string, string>;
  signal: AbortSignal;
  /** Existing harness session for this thread + harness key, or null for a new session. */
  sessionId: string | null;

  text(delta: string, block?: string): void;
  endText(block?: string): void;
  reasoning(delta: string, block?: string): void;
  endReasoning(block?: string): void;
  toolStart(toolCallId: string, name: string, input?: any): void;
  toolInput(toolCallId: string, delta?: string, fullText?: string, input?: any): void;
  toolEnd(toolCallId: string, info: ToolEndInfo): void;
  permission(requestId: string, data: { action: string; resources?: string[]; message?: string; metadata?: Record<string, unknown> }): void;
  usage(u: Usage, model?: string): void;
  setSession(sessionId: string): void;
  ack(): void;
  /** Adapter may set this; included in run metadata. */
  finishReason?: string;
}

export interface InterruptInfo {
  thread: ThreadRow;
  agent: AgentRow;
  run: RunRow;
  sessionId: string | null;
  harnessConfig: Record<string, any>;
  signal: AbortSignal;
}

export interface PermissionReplyInfo {
  runId?: string;
  harnessRequestId: string;
  sessionId: string | null;
  decision: 'allow' | 'deny';
  always?: boolean;
  harnessConfig: Record<string, any>;
  agent: AgentRow;
}

export interface HarnessAdapter {
  key: string;
  base: string;
  transport: string;
  probe(): Promise<HarnessProbe>;
  listModels?(): Promise<HarnessModel[]>;
  init?(): Promise<void>;
  shutdown?(): Promise<void>;
  send(ctx: RunContext, prompt: string): Promise<void>;
  interrupt?(info: InterruptInfo): Promise<boolean>;
  replyPermission?(info: PermissionReplyInfo): Promise<boolean>;
}

export class HarnessError extends Error {
  code: string;
  constructor(message: string, code = 'harness_error') {
    super(message);
    this.code = code;
  }
}

export class HarnessInterrupted extends Error {
  constructor(message = 'interrupted') {
    super(message);
  }
}
