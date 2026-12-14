import { dbAll, dbGet, dbRun } from './db.ts';
import { publishGlobal } from './events.ts';
import { addFeed } from './feed.ts';
import { getAgentRow } from './agents.ts';
import { getRoutineRow } from './rows.ts';
import { createThread } from './threads.ts';
import { registerRunHook, submitUserMessage } from './turns.ts';
import { HttpError, firstLine, newId, now, sleep } from './util.ts';
import type { RoutineRow } from './types.ts';

// ---------------------------------------------------------------------------
// Schedule parsing (cron 5-field, fixed interval, one-shot ISO date)
// ---------------------------------------------------------------------------

export interface ParsedSchedule {
  kind: 'cron' | 'every' | 'at';
  expr: string;
  timezone: string;
  intervalMs?: number;
}

interface CronSpec {
  minutes: number[];
  hours: number[];
  doms: number[] | null;
  months: number[] | null;
  dows: number[] | null;
}

const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};
const DOW_NAMES: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

function parseField(field: string, min: number, max: number, names?: Record<string, number>, allow7As0 = false): number[] | null {
  const f = field.trim().toLowerCase();
  if (f === '*' || f === '?') return null;
  const out = new Set<number>();
  for (const part of f.split(',')) {
    const [rangePart, stepPart] = part.split('/');
    const step = stepPart === undefined ? 1 : parseInt(stepPart, 10);
    if (!Number.isFinite(step) || step <= 0) throw new HttpError(400, `invalid cron step: ${part}`);
    let lo: number;
    let hi: number;
    if (rangePart === '*') {
      lo = min;
      hi = max;
    } else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-');
      lo = parseCronValue(a, names);
      hi = parseCronValue(b, names);
    } else {
      lo = parseCronValue(rangePart, names);
      hi = stepPart === undefined ? lo : max;
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo < min || hi > max || lo > hi) {
      throw new HttpError(400, `invalid cron field: ${field}`);
    }
    for (let v = lo; v <= hi; v += step) {
      out.add(allow7As0 && v === 7 ? 0 : v);
    }
  }
  return [...out].sort((a, b) => a - b);
}

function parseCronValue(v: string, names?: Record<string, number>): number {
  const t = v.trim().toLowerCase();
  if (names && t in names) return names[t];
  const n = parseInt(t, 10);
  return Number.isFinite(n) ? n : NaN;
}

export function parseCron(expr: string): CronSpec {
  const fields = String(expr || '').trim().split(/\s+/);
  if (fields.length !== 5) throw new HttpError(400, 'cron expression must have 5 fields: minute hour day-of-month month day-of-week');
  const minutes = parseField(fields[0], 0, 59) || Array.from({ length: 60 }, (_, i) => i);
  const hours = parseField(fields[1], 0, 23) || Array.from({ length: 24 }, (_, i) => i);
  const doms = parseField(fields[2], 1, 31);
  const months = parseField(fields[3], 1, 12, MONTH_NAMES);
  const dows = parseField(fields[4], 0, 7, DOW_NAMES, true);
  return { minutes, hours, doms, months, dows };
}

const tzFormatterCache = new Map<string, Intl.DateTimeFormat>();

function tzFormatter(tz: string): Intl.DateTimeFormat {
  let f = tzFormatterCache.get(tz);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    } catch {
      throw new HttpError(400, `invalid timezone: ${tz}`);
    }
    tzFormatterCache.set(tz, f);
  }
  return f;
}

function zonedParts(ms: number, tz: string): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const parts = tzFormatter(tz).formatToParts(new Date(ms));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value || 0);
  return { y: get('year'), mo: get('month'), d: get('day'), h: get('hour') % 24, mi: get('minute'), s: get('second') };
}

function offsetAt(ms: number, tz: string): number {
  const p = zonedParts(ms, tz);
  const asUtc = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** Convert a wall-clock time in tz to UTC epoch ms. Returns null when the wall time does not exist (DST gap). */
function zonedWallToUtc(y: number, mo: number, d: number, h: number, mi: number, tz: string): number | null {
  const wall = Date.UTC(y, mo - 1, d, h, mi, 0);
  let guess = wall - offsetAt(wall, tz);
  for (let i = 0; i < 3; i++) {
    const next = wall - offsetAt(guess, tz);
    if (next === guess) break;
    guess = next;
  }
  const check = zonedParts(guess, tz);
  if (check.y !== y || check.mo !== mo || check.d !== d || check.h !== h || check.mi !== mi) return null;
  return guess;
}

/** Next cron occurrence strictly after `fromMs`. Returns null when nothing matches within ~2 years. */
export function nextCronRun(expr: string, tz: string, fromMs: number): number | null {
  const spec = parseCron(expr);
  tzFormatter(tz);
  const p = zonedParts(fromMs, tz);
  const start = Date.UTC(p.y, p.mo - 1, p.d);
  for (let i = 0; i < 740; i++) {
    const dt = new Date(start + i * 86400000);
    const y = dt.getUTCFullYear();
    const mo = dt.getUTCMonth() + 1;
    const d = dt.getUTCDate();
    const dow = dt.getUTCDay();
    if (spec.months && !spec.months.includes(mo)) continue;
    const domOk = spec.doms ? spec.doms.includes(d) : null;
    const dowOk = spec.dows ? spec.dows.includes(dow) : null;
    let dayOk: boolean;
    if (domOk === null && dowOk === null) dayOk = true;
    else if (domOk === null) dayOk = dowOk!;
    else if (dowOk === null) dayOk = domOk;
    else dayOk = domOk || dowOk; // standard cron: both restricted → OR
    if (!dayOk) continue;
    for (const h of spec.hours) {
      for (const mi of spec.minutes) {
        const ts = zonedWallToUtc(y, mo, d, h, mi, tz);
        if (ts !== null && ts > fromMs) return ts;
      }
    }
  }
  return null;
}

export function parseDurationMs(text: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i.exec(String(text).trim());
  if (!m) return NaN;
  const n = parseFloat(m[1]);
  const unit = m[2].toLowerCase();
  const mult = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60000 : unit === 'h' ? 3600000 : 86400000;
  return Math.round(n * mult);
}

export function defaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function parseSchedule(input: any, timezone?: string): ParsedSchedule {
  const tz = (timezone || '').trim() || defaultTimezone();
  tzFormatter(tz); // validate
  if (input && typeof input === 'object') {
    const kind = String(input.kind || '').toLowerCase();
    if (kind === 'cron') {
      const expr = String(input.expr || input.cron || '').trim();
      parseCron(expr);
      return { kind: 'cron', expr, timezone: (input.timezone || tz).trim() };
    }
    if (kind === 'every') {
      const v = input.every ?? input.interval ?? input.intervalMs;
      const ms = typeof v === 'number' ? v : parseDurationMs(String(v || ''));
      if (!Number.isFinite(ms) || ms < 1000) throw new HttpError(400, 'every interval must be >= 1s (e.g. "15m", "2h")');
      return { kind: 'every', expr: String(v), timezone: (input.timezone || tz).trim(), intervalMs: Math.round(ms) };
    }
    if (kind === 'at') {
      const raw = input.at ?? input.date ?? input.when;
      const ms = typeof raw === 'number' ? raw : Date.parse(String(raw || ''));
      if (!Number.isFinite(ms)) throw new HttpError(400, 'invalid "at" date (use ISO 8601)');
      return { kind: 'at', expr: new Date(ms).toISOString(), timezone: (input.timezone || tz).trim() };
    }
    throw new HttpError(400, 'schedule.kind must be cron, every or at');
  }
  const s = String(input || '').trim();
  if (!s) throw new HttpError(400, 'schedule is required');
  const pref = /^(cron|every|at):(.+)$/i.exec(s);
  if (pref) {
    const kind = pref[1].toLowerCase();
    const val = pref[2].trim();
    if (kind === 'cron') {
      parseCron(val);
      return { kind: 'cron', expr: val, timezone: tz };
    }
    if (kind === 'every') {
      const ms = parseDurationMs(val);
      if (!Number.isFinite(ms) || ms < 1000) throw new HttpError(400, 'invalid every interval');
      return { kind: 'every', expr: val, timezone: tz, intervalMs: Math.round(ms) };
    }
    const ms = Date.parse(val);
    if (!Number.isFinite(ms)) throw new HttpError(400, 'invalid at date');
    return { kind: 'at', expr: new Date(ms).toISOString(), timezone: tz };
  }
  // Auto-detect
  if (/^\d{4}-\d{2}-\d{2}([T ]|$)/.test(s)) {
    const ms = Date.parse(s);
    if (!Number.isFinite(ms)) throw new HttpError(400, 'invalid at date');
    return { kind: 'at', expr: new Date(ms).toISOString(), timezone: tz };
  }
  if (/^\d+(\.\d+)?\s*(ms|s|m|h|d)$/i.test(s)) {
    const ms = parseDurationMs(s);
    if (!Number.isFinite(ms) || ms < 1000) throw new HttpError(400, 'invalid every interval');
    return { kind: 'every', expr: s, timezone: tz, intervalMs: Math.round(ms) };
  }
  if (s.split(/\s+/).length === 5) {
    parseCron(s);
    return { kind: 'cron', expr: s, timezone: tz };
  }
  throw new HttpError(400, 'unrecognised schedule (use cron "*/5 * * * *", "every:15m", "at:2026-12-15T09:00" or ISO date)');
}

export function computeNextRun(parsed: ParsedSchedule, fromMs: number): number | null {
  if (parsed.kind === 'at') {
    const t = Date.parse(parsed.expr);
    return t > fromMs ? t : null;
  }
  if (parsed.kind === 'every') {
    return fromMs + (parsed.intervalMs || 60000);
  }
  return nextCronRun(parsed.expr, parsed.timezone, fromMs);
}

// ---------------------------------------------------------------------------
// Serialization + CRUD
// ---------------------------------------------------------------------------

export function serializeRoutine(row: RoutineRow): Record<string, any> {
  let schedule: Record<string, any>;
  if (row.schedule_kind === 'every') {
    schedule = { kind: 'every', every: row.schedule, timezone: row.timezone };
  } else if (row.schedule_kind === 'at') {
    schedule = { kind: 'at', at: row.schedule, timezone: row.timezone };
  } else {
    schedule = { kind: 'cron', expr: row.schedule, timezone: row.timezone };
  }
  return {
    id: row.id,
    agentId: row.agent_id,
    name: row.name,
    prompt: row.prompt,
    schedule,
    scheduleKind: row.schedule_kind,
    scheduleExpr: row.schedule,
    timezone: row.timezone,
    model: row.model || '',
    enabled: !!row.enabled,
    nextRunAt: row.enabled ? row.next_run_at : null,
    lastRunAt: row.last_run_at,
    lastThreadId: row.last_thread_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface CreateRoutineInput {
  agentId: string;
  name?: string;
  prompt: string;
  schedule: any;
  timezone?: string;
  model?: string;
  enabled?: boolean;
}

export function createRoutine(input: CreateRoutineInput): Record<string, any> {
  const agent = getAgentRow(input.agentId);
  const prompt = String(input.prompt || '').trim();
  if (!prompt) throw new HttpError(400, 'prompt is required');
  const parsed = parseSchedule(input.schedule, input.timezone);
  const t = now();
  const ts = now();
  const nextRunAt = input.enabled === false ? null : computeNextRun(parsed, t);
  if (input.enabled !== false && nextRunAt === null && parsed.kind === 'at') {
    throw new HttpError(400, 'the "at" date is in the past');
  }
  const id = newId('rtn');
  const name = String(input.name || '').trim() || firstLine(prompt, 48);
  const model = String(input.model || '').trim();
  dbRun(
    `INSERT INTO routines(id, agent_id, name, prompt, schedule_kind, schedule, timezone, model, enabled, next_run_at, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, agent.id, name, prompt, parsed.kind, parsed.expr, parsed.timezone, model, input.enabled === false ? 0 : 1, nextRunAt, ts, ts,
  );
  addFeed({ agentId: agent.id, type: 'routine.created', title: `Routine "${name}" scheduled`, body: prompt.slice(0, 160), data: { routineId: id } });
  publishGlobal('routine.created', { routine: serializeRoutine(getRoutineRow(id)) });
  reschedule();
  return serializeRoutine(getRoutineRow(id));
}

export function listRoutines(opts: { agentId?: string } = {}): Record<string, any>[] {
  const rows = opts.agentId
    ? dbAll<RoutineRow>('SELECT * FROM routines WHERE agent_id = ? ORDER BY created_at DESC', opts.agentId)
    : dbAll<RoutineRow>('SELECT * FROM routines ORDER BY created_at DESC');
  return rows.map(serializeRoutine);
}

export function getRoutineDetail(id: string): Record<string, any> {
  return serializeRoutine(getRoutineRow(id));
}

export interface UpdateRoutineInput {
  name?: string;
  prompt?: string;
  schedule?: any;
  timezone?: string;
  model?: string;
  enabled?: boolean;
}

export function updateRoutine(id: string, patch: UpdateRoutineInput): Record<string, any> {
  const row = getRoutineRow(id);
  const ts = now();
  const prompt = patch.prompt !== undefined ? String(patch.prompt).trim() : row.prompt;
  if (!prompt) throw new HttpError(400, 'prompt cannot be empty');
  const name = patch.name !== undefined ? String(patch.name).trim() || row.name : row.name;
  const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : row.enabled;
  const model = patch.model !== undefined ? String(patch.model).trim() : row.model;
  let kind = row.schedule_kind;
  let expr = row.schedule;
  let tz = patch.timezone !== undefined ? patch.timezone : row.timezone;
  if (patch.schedule !== undefined) {
    const parsed = parseSchedule(patch.schedule, tz);
    kind = parsed.kind;
    expr = parsed.expr;
    tz = parsed.timezone;
  }
  let nextRunAt: number | null = row.next_run_at;
  if (patch.schedule !== undefined || patch.enabled !== undefined || patch.timezone !== undefined) {
    if (!enabled) nextRunAt = null;
    else {
      const parsed: ParsedSchedule =
        kind === 'every'
          ? { kind: 'every', expr, timezone: tz, intervalMs: parseDurationMs(expr) }
          : kind === 'at'
            ? { kind: 'at', expr, timezone: tz }
            : { kind: 'cron', expr, timezone: tz };
      nextRunAt = computeNextRun(parsed, ts);
    }
  }
  dbRun(
    'UPDATE routines SET name = ?, prompt = ?, schedule_kind = ?, schedule = ?, timezone = ?, model = ?, enabled = ?, next_run_at = ?, updated_at = ? WHERE id = ?',
    name, prompt, kind, expr, tz, model, enabled, nextRunAt, ts, id,
  );
  reschedule();
  publishGlobal('routine.updated', { routine: serializeRoutine(getRoutineRow(id)) });
  return serializeRoutine(getRoutineRow(id));
}

export function deleteRoutine(id: string): void {
  getRoutineRow(id);
  dbRun('DELETE FROM routines WHERE id = ?', id);
  reschedule();
  publishGlobal('routine.deleted', { routineId: id });
}

export function listRoutineRuns(routineId: string, limit = 20): Record<string, any>[] {
  getRoutineRow(routineId);
  const rows = dbAll<any>(
    `SELECT f.*, t.title AS thread_title FROM routine_firings f LEFT JOIN threads t ON t.id = f.thread_id
     WHERE f.routine_id = ? ORDER BY f.created_at DESC LIMIT ?`,
    routineId, Math.max(1, Math.min(limit, 100)),
  );
  return rows.map((r) => ({
    id: r.id,
    routineId: r.routine_id,
    threadId: r.thread_id,
    threadTitle: r.thread_title || '',
    runId: r.run_id,
    scheduledFor: r.scheduled_for,
    status: r.status,
    error: r.error,
    createdAt: r.created_at,
    endedAt: r.ended_at,
  }));
}

// ---------------------------------------------------------------------------
// Scheduler: single timer on the earliest next_run_at (no polling)
// ---------------------------------------------------------------------------

let timer: NodeJS.Timeout | null = null;
let firing = false;

export function reschedule(): void {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  const next = dbGet<RoutineRow>('SELECT * FROM routines WHERE enabled = 1 AND next_run_at IS NOT NULL ORDER BY next_run_at ASC LIMIT 1');
  if (!next || next.next_run_at === null) return;
  const delay = Math.max(0, Math.min(next.next_run_at - now(), 2_000_000_000));
  timer = setTimeout(() => {
    timer = null;
    void tick();
  }, delay);
  timer.unref?.();
}

async function tick(): Promise<void> {
  if (firing) {
    reschedule();
    return;
  }
  firing = true;
  try {
    const t = now();
    const due = dbAll<RoutineRow>('SELECT * FROM routines WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC LIMIT 25', t);
    for (const r of due) {
      fireRoutine(r, r.next_run_at, true).catch(() => {});
    }
  } finally {
    firing = false;
    reschedule();
  }
}

export async function fireRoutineNow(routineId: string): Promise<Record<string, any>> {
  const row = getRoutineRow(routineId);
  return fireRoutine(row, now(), false);
}

async function fireRoutine(row: RoutineRow, scheduledFor: number | null, advance: boolean): Promise<Record<string, any>> {
  const t = now();
  if (advance) {
    if (row.schedule_kind === 'at') {
      dbRun('UPDATE routines SET enabled = 0, next_run_at = NULL, last_run_at = ?, updated_at = ? WHERE id = ?', t, t, row.id);
    } else {
      const parsed: ParsedSchedule =
        row.schedule_kind === 'every'
          ? { kind: 'every', expr: row.schedule, timezone: row.timezone, intervalMs: parseDurationMs(row.schedule) }
          : { kind: 'cron', expr: row.schedule, timezone: row.timezone };
      const next = computeNextRun(parsed, Math.max(t, scheduledFor || t));
      dbRun('UPDATE routines SET next_run_at = ?, last_run_at = ?, updated_at = ? WHERE id = ?', next, t, t, row.id);
    }
  } else {
    dbRun('UPDATE routines SET last_run_at = ?, updated_at = ? WHERE id = ?', t, t, row.id);
  }

  const firingId = newId('fir');
  dbRun(
    'INSERT INTO routine_firings(id, routine_id, scheduled_for, status, created_at) VALUES (?,?,?,?,?)',
    firingId, row.id, scheduledFor, 'running', t,
  );

  const agent = getAgentRow(row.agent_id);
  const stamp = new Date(t).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const thread = createThread({
    agentId: row.agent_id,
    title: `${row.name} — ${stamp}`,
    kind: 'routine',
    routineId: row.id,
    metadata: { routineId: row.id, firingId, ...(row.model ? { model: row.model } : {}) },
  });
  dbRun('UPDATE routine_firings SET thread_id = ? WHERE id = ?', thread.id, firingId);
  dbRun('UPDATE routines SET last_thread_id = ? WHERE id = ?', thread.id, row.id);
  addFeed({
    agentId: agent.id,
    threadId: thread.id,
    type: 'routine.fired',
    title: `Routine "${row.name}" fired`,
    body: row.prompt.slice(0, 160),
    data: { routineId: row.id, firingId },
  });

  let submitResult;
  try {
    submitResult = await submitUserMessage(thread.id, { text: row.prompt, source: 'routine' });
  } catch (err: any) {
    dbRun("UPDATE routine_firings SET status = 'failed', error = ?, ended_at = ? WHERE id = ?", String(err?.message || err).slice(0, 500), now(), firingId);
    throw err;
  }
  dbRun('UPDATE routine_firings SET run_id = ? WHERE id = ?', submitResult.runId, firingId);
  registerRunHook(submitResult.runId, (outcome) => {
    dbRun(
      'UPDATE routine_firings SET status = ?, error = ?, ended_at = ? WHERE id = ?',
      outcome.status === 'succeeded' ? 'succeeded' : outcome.status === 'interrupted' ? 'interrupted' : 'failed',
      outcome.error || null,
      now(),
      firingId,
    );
    publishGlobal('routine.run.finished', { routineId: row.id, threadId: thread.id, runId: outcome.runId, status: outcome.status });
  });
  publishGlobal('routine.fired', { routineId: row.id, threadId: thread.id, runId: submitResult.runId });
  reschedule();
  return { routineId: row.id, firingId, threadId: thread.id, runId: submitResult.runId, scheduledFor };
}

/** On boot: fire overdue one-shot routines once; skip missed recurring runs (record them) and move to the next slot. */
export function recoverRoutinesOnBoot(): { firedLate: number; skippedMissed: number } {
  const t = now();
  const overdue = dbAll<RoutineRow>('SELECT * FROM routines WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?', t);
  let firedLate = 0;
  let skippedMissed = 0;
  for (const row of overdue) {
    if (row.schedule_kind === 'at') {
      firedLate++;
      fireRoutine(row, row.next_run_at, true).catch(() => {});
    } else {
      skippedMissed++;
      const parsed: ParsedSchedule =
        row.schedule_kind === 'every'
          ? { kind: 'every', expr: row.schedule, timezone: row.timezone, intervalMs: parseDurationMs(row.schedule) }
          : { kind: 'cron', expr: row.schedule, timezone: row.timezone };
      const next = computeNextRun(parsed, t);
      dbRun('UPDATE routines SET next_run_at = ? WHERE id = ?', next, row.id);
      dbRun(
        "INSERT INTO routine_firings(id, routine_id, scheduled_for, status, error, created_at, ended_at) VALUES (?,?,?,?,?,?,?)",
        newId('fir'), row.id, row.next_run_at, 'missed', 'Backend was not running at the scheduled time', t, t,
      );
    }
  }
  reschedule();
  return { firedLate, skippedMissed };
}

export function stopScheduler(): void {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}
