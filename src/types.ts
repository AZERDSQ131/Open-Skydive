export interface AgentRow {
  id: string;
  name: string;
  handle: string;
  avatar: string;
  bio: string;
  purpose: string;
  harness: string;
  model: string;
  harness_config: string;
  permissions: string;
  settings: string;
  archived: number;
  created_at: number;
  updated_at: number;
}

export interface ThreadRow {
  id: string;
  agent_id: string;
  title: string;
  kind: string;
  channel: string;
  parent_thread_id: string | null;
  routine_id: string | null;
  metadata: string;
  harness_session: string | null;
  harness_name: string | null;
  pinned: number;
  archived: number;
  busy: number;
  event_seq: number;
  message_seq: number;
  created_at: number;
  updated_at: number;
  last_message_at: number | null;
}

export interface MessageRow {
  id: string;
  thread_id: string;
  agent_id: string | null;
  run_id: string | null;
  role: string;
  text: string;
  reasoning: string;
  parts: string;
  status: string;
  error: string | null;
  usage: string | null;
  metadata: string;
  seq: number;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

export interface RunRow {
  id: string;
  thread_id: string;
  agent_id: string;
  message_id: string | null;
  user_message_id: string | null;
  parent_run_id: string | null;
  harness: string;
  harness_session: string | null;
  status: string;
  error: string | null;
  usage: string | null;
  model: string | null;
  queued_at: number;
  started_at: number | null;
  ack_at: number | null;
  first_token_at: number | null;
  ended_at: number | null;
  meta: string;
}

export interface RoutineRow {
  id: string;
  agent_id: string;
  name: string;
  prompt: string;
  schedule_kind: string;
  schedule: string;
  timezone: string;
  model: string;
  enabled: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_thread_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface Usage {
  input?: number;
  output?: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: number;
  total?: number;
}

export type Part =
  | { type: 'text'; id: string; text: string }
  | { type: 'reasoning'; id: string; text: string }
  | {
      type: 'tool';
      id: string;
      toolCallId: string;
      name: string;
      status: 'running' | 'completed' | 'error';
      input?: unknown;
      inputRaw?: string;
      output?: string;
      error?: string;
      durationMs?: number;
    }
  | { type: 'file'; id: string; name: string; url: string; mime?: string };

export interface ThreadEvent {
  seq: number;
  type: string;
  threadId: string;
  agentId: string | null;
  runId: string | null;
  ts: number;
  data: Record<string, unknown>;
}

export type EventSink = (ev: ThreadEvent) => void;
