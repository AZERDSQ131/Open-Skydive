import { dbGet } from './db.ts';
import { HttpError } from './util.ts';
import type { MessageRow, RoutineRow, RunRow, ThreadRow } from './types.ts';

export function getThreadRow(id: string): ThreadRow {
  const row = dbGet<ThreadRow>('SELECT * FROM threads WHERE id = ?', id);
  if (!row) throw new HttpError(404, `thread not found: ${id}`, 'thread_not_found');
  return row;
}

export function findThreadRow(id: string): ThreadRow | null {
  return dbGet<ThreadRow>('SELECT * FROM threads WHERE id = ?', id) || null;
}

export function getMessageRow(id: string): MessageRow {
  const row = dbGet<MessageRow>('SELECT * FROM messages WHERE id = ?', id);
  if (!row) throw new HttpError(404, `message not found: ${id}`, 'message_not_found');
  return row;
}

export function getRunRow(id: string): RunRow {
  const row = dbGet<RunRow>('SELECT * FROM runs WHERE id = ?', id);
  if (!row) throw new HttpError(404, `run not found: ${id}`, 'run_not_found');
  return row;
}

export function getRoutineRow(id: string): RoutineRow {
  const row = dbGet<RoutineRow>('SELECT * FROM routines WHERE id = ?', id);
  if (!row) throw new HttpError(404, `routine not found: ${id}`, 'routine_not_found');
  return row;
}
