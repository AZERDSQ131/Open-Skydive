import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseSchedule, nextCronRun, computeNextRun, parseDurationMs } from '../src/routines.ts';
import { startServer, waitFor, sleep } from './helpers.ts';
import type { TestServer } from './helpers.ts';

describe('Schedule parsing and cron engine', () => {
  it('parses durations', () => {
    assert.equal(parseDurationMs('30s'), 30000);
    assert.equal(parseDurationMs('15m'), 900000);
    assert.equal(parseDurationMs('2h'), 7200000);
    assert.equal(parseDurationMs('1d'), 86400000);
    assert.equal(parseDurationMs('500ms'), 500);
    assert.ok(Number.isNaN(parseDurationMs('soon')));
  });

  it('auto-detects and normalises schedule inputs', () => {
    const every = parseSchedule('every:15m', 'UTC');
    assert.equal(every.kind, 'every');
    assert.equal(every.intervalMs, 900000);
    const cron = parseSchedule('*/5 * * * *', 'UTC');
    assert.equal(cron.kind, 'cron');
    assert.equal(cron.expr, '*/5 * * * *');
    const at = parseSchedule({ kind: 'at', at: '2030-01-02T03:04:05Z' }, 'UTC');
    assert.equal(at.kind, 'at');
    assert.equal(Date.parse(at.expr), Date.parse('2030-01-02T03:04:05Z'));
    assert.equal(parseSchedule('2030-01-02T03:04:05Z', 'UTC').kind, 'at');
    assert.equal(parseSchedule('10s', 'UTC').kind, 'every');
    assert.equal(parseSchedule({ kind: 'every', every: 2000 }, 'UTC').intervalMs, 2000);
    assert.throws(() => parseSchedule('not a schedule', 'UTC'));
    assert.throws(() => parseSchedule('every:500ms', 'UTC'));
    assert.throws(() => parseSchedule({ kind: 'cron', expr: '61 * * * *' }, 'UTC'));
    assert.throws(() => parseSchedule({ kind: 'cron', expr: '* * * *' }, 'UTC'));
    assert.throws(() => parseSchedule('*/5 * * * *', 'Mars/Olympus'));
  });

  it('computes cron occurrences in UTC', () => {
    const from = Date.parse('2026-12-14T10:02:00Z');
    assert.equal(nextCronRun('*/5 * * * *', 'UTC', from), Date.parse('2026-12-14T10:05:00Z'));
    assert.equal(nextCronRun('0 * * * *', 'UTC', Date.parse('2026-12-14T10:00:00Z')), Date.parse('2026-12-14T11:00:00Z'));
    assert.equal(nextCronRun('30 9 * * *', 'UTC', Date.parse('2026-12-14T09:30:00Z')), Date.parse('2026-12-15T09:30:00Z'));
    assert.equal(nextCronRun('0 0 1 jan *', 'UTC', from), Date.parse('2027-01-01T00:00:00Z'));
    assert.equal(nextCronRun('15,45 8-10 * * *', 'UTC', Date.parse('2026-12-14T08:46:00Z')), Date.parse('2026-12-14T09:15:00Z'));
  });

  it('handles weekdays, months and day-of-month OR day-of-week semantics', () => {
    // 2026-12-14 is a Monday. Next weekday 09:00 from Monday 10:00 UTC is Tuesday 09:00.
    assert.equal(nextCronRun('0 9 * * mon-fri', 'UTC', Date.parse('2026-12-14T10:00:00Z')), Date.parse('2026-12-15T09:00:00Z'));
    // Friday after 09:00 → Monday.
    assert.equal(nextCronRun('0 9 * * 1-5', 'UTC', Date.parse('2026-12-18T10:00:00Z')), Date.parse('2026-12-21T09:00:00Z'));
    // Sunday as 0 or 7 both work.
    assert.equal(nextCronRun('0 12 * * 7', 'UTC', Date.parse('2026-12-14T00:00:00Z')), Date.parse('2026-12-20T12:00:00Z'));
    // dom=15 OR dow=Monday from Monday 10:00 → Monday 12:00 the same day matches via dow.
    assert.equal(nextCronRun('0 12 15 * 1', 'UTC', Date.parse('2026-12-14T10:00:00Z')), Date.parse('2026-12-14T12:00:00Z'));
    // From Monday 13:00 → Tuesday the 15th matches via dom before next Monday.
    assert.equal(nextCronRun('0 12 15 * 1', 'UTC', Date.parse('2026-12-14T13:00:00Z')), Date.parse('2026-12-15T12:00:00Z'));
    // dom restricted, dow=* → only the 15th.
    assert.equal(nextCronRun('0 12 15 * *', 'UTC', Date.parse('2026-12-14T10:00:00Z')), Date.parse('2026-12-15T12:00:00Z'));
  });

  it('respects timezones and DST transitions', () => {
    // 09:00 in Paris (winter, UTC+1) = 08:00 UTC; from Friday 10:00 local → Monday 09:00 local.
    const from = Date.parse('2026-12-18T10:00:00+01:00');
    assert.equal(nextCronRun('0 9 * * 1-5', 'Europe/Paris', from), Date.parse('2026-12-21T09:00:00+01:00'));
    // Summer (UTC+2).
    assert.equal(nextCronRun('0 9 * * *', 'Europe/Paris', Date.parse('2027-07-01T10:00:00+02:00')), Date.parse('2027-07-02T09:00:00+02:00'));
    // DST spring forward in Paris: 2027-03-28 02:00→03:00, so 02:30 does not exist that day.
    const dst = nextCronRun('30 2 * * *', 'Europe/Paris', Date.parse('2027-03-27T23:00:00Z'));
    assert.equal(dst, Date.parse('2027-03-29T02:30:00+02:00'));
    // New York: 09:00 EST = 14:00 UTC.
    assert.equal(nextCronRun('0 9 * * *', 'America/New_York', Date.parse('2026-12-14T15:00:00Z')), Date.parse('2026-12-15T14:00:00Z'));
  });

  it('computeNextRun handles at and every', () => {
    const now = Date.parse('2026-12-14T10:00:00Z');
    assert.equal(computeNextRun({ kind: 'every', expr: '15m', timezone: 'UTC', intervalMs: 900000 }, now), now + 900000);
    assert.equal(computeNextRun({ kind: 'at', expr: '2026-12-14T11:00:00Z', timezone: 'UTC' }, now), Date.parse('2026-12-14T11:00:00Z'));
    assert.equal(computeNextRun({ kind: 'at', expr: '2026-12-14T09:00:00Z', timezone: 'UTC' }, now), null);
  });
});

describe('Routines API and scheduler', () => {
  let s: TestServer;
  let agentId: string;

  before(async () => {
    s = await startServer();
    const r = await s.api('POST', '/v1/agents', {
      name: 'Routine Agent',
      harness: 'mock',
      harnessConfig: { reply: 'Routine done', chunkDelayMs: 0 },
    });
    agentId = r.data.id;
  });
  after(async () => {
    await s.stop();
  });

  it('validates routine payloads', async () => {
    const noAgent = await s.api('POST', '/v1/routines', { prompt: 'x', schedule: 'every:1m' });
    assert.equal(noAgent.status, 400);
    const noPrompt = await s.api('POST', '/v1/routines', { agentId, schedule: 'every:1m' });
    assert.equal(noPrompt.status, 400);
    const badCron = await s.api('POST', '/v1/routines', { agentId, prompt: 'x', schedule: '99 * * * *' });
    assert.equal(badCron.status, 400);
    const past = await s.api('POST', '/v1/routines', { agentId, prompt: 'x', schedule: '2020-01-01T00:00:00Z' });
    assert.equal(past.status, 400);
    const unknown = await s.api('POST', '/v1/routines', { agentId: 'agt_nope', prompt: 'x', schedule: 'every:1m' });
    assert.equal(unknown.status, 404);
  });

  it('creates, updates, pauses and resumes a cron routine', async () => {
    const created = await s.api('POST', '/v1/routines', {
      agentId,
      name: 'Morning report',
      prompt: 'Post the morning summary',
      schedule: { kind: 'cron', expr: '0 9 * * 1-5' },
      timezone: 'Europe/Paris',
      model: 'mock/thinker',
    });
    assert.equal(created.status, 201, created.text);
    const r = created.data;
    assert.equal(r.name, 'Morning report');
    assert.equal(r.schedule.kind, 'cron');
    assert.equal(r.timezone, 'Europe/Paris');
    assert.equal(r.enabled, true);
    assert.ok(r.nextRunAt > Date.now());
    assert.equal(new Date(r.nextRunAt).getUTCHours(), 8); // 09:00 Paris = 08:00 UTC in December
    assert.equal(r.model, 'mock/thinker');

    const paused = await s.api('POST', `/v1/routines/${r.id}/pause`);
    assert.equal(paused.status, 200);
    assert.equal(paused.data.enabled, false);
    assert.equal(paused.data.nextRunAt, null);

    const resumed = await s.api('POST', `/v1/routines/${r.id}/resume`);
    assert.equal(resumed.status, 200);
    assert.equal(resumed.data.enabled, true);
    assert.ok(resumed.data.nextRunAt > Date.now());

    const patched = await s.api('PATCH', `/v1/routines/${r.id}`, { prompt: 'Updated prompt', schedule: 'every:1h', name: 'Hourly report' });
    assert.equal(patched.status, 200, patched.text);
    assert.equal(patched.data.prompt, 'Updated prompt');
    assert.equal(patched.data.name, 'Hourly report');
    assert.equal(patched.data.schedule.kind, 'every');
    assert.ok(patched.data.nextRunAt <= Date.now() + 3600000 + 1000);

    const list = await s.api('GET', `/v1/routines?agentId=${agentId}`);
    assert.ok(list.data.data.some((x: any) => x.id === r.id));
    const detail = await s.api('GET', `/v1/routines/${r.id}`);
    assert.equal(detail.data.id, r.id);
  });

  it('fires a routine now and records its run history', async () => {
    const created = await s.api('POST', '/v1/routines', {
      agentId,
      name: 'On demand',
      prompt: 'Say something useful',
      schedule: 'every:1h',
      model: 'mock/fast',
    });
    const r = created.data;
    const before = r.nextRunAt;
    const fire = await s.api('POST', `/v1/routines/${r.id}/run`);
    assert.equal(fire.status, 200, fire.text);
    assert.ok(fire.data.threadId);
    assert.ok(fire.data.runId);
    const msgs = await waitFor(async () => {
      const m = (await s.api('GET', `/v1/threads/${fire.data.threadId}/messages`)).data.data;
      return m.length === 2 && m[1].status === 'complete' ? m : null;
    }, 4000, 40);
    assert.equal(msgs[0].text, 'Say something useful');
    assert.equal(msgs[1].text, 'Routine done');
    const thread = (await s.api('GET', `/v1/threads/${fire.data.threadId}`)).data;
    assert.equal(thread.kind, 'routine');
    assert.equal(thread.routineId, r.id);

    const after = await s.api('GET', `/v1/routines/${r.id}`);
    assert.equal(after.data.nextRunAt, before, 'run-now must not move the schedule');

    const history = await waitFor(async () => {
      const h = (await s.api('GET', `/v1/routines/${r.id}/runs`)).data.data;
      return h.length === 1 && h[0].status === 'succeeded' ? h : null;
    }, 4000, 40);
    assert.equal(history[0].runId, fire.data.runId);
    assert.equal(history[0].threadId, fire.data.threadId);
    assert.ok(history[0].endedAt);
  });

  it('fires recurring routines on schedule and records suceeding firings', async () => {
    // 1 second interval to keep the test fast.
    const created = await s.api('POST', '/v1/routines', {
      agentId,
      name: 'Fast tick',
      prompt: 'Tick',
      schedule: 'every:1s',
    });
    assert.equal(created.status, 201, created.text);
    const id = created.data.id;
    assert.ok(created.data.nextRunAt > Date.now());
    const history = await waitFor(async () => {
      const h = (await s.api('GET', `/v1/routines/${id}/runs`)).data.data;
      return h.some((f: any) => f.status === 'succeeded') ? h : null;
    }, 6000, 80);
    assert.ok(history.some((f: any) => f.status === 'succeeded'));
    const after = await s.api('GET', `/v1/routines/${id}`);
    assert.equal(after.data.enabled, true);
    assert.ok(after.data.nextRunAt > Date.now() - 1000);
    // Pause so it stops firing during the rest of the test run.
    await s.api('POST', `/v1/routines/${id}/pause`);
  });

  it('fires one-shot routines once and disables them', async () => {
    const at = new Date(Date.now() + 400).toISOString();
    const created = await s.api('POST', '/v1/routines', { agentId, name: 'Reminder', prompt: 'One shot', schedule: `at:${at}` });
    assert.equal(created.status, 201, created.text);
    const id = created.data.id;
    assert.equal(created.data.schedule.kind, 'at');
    const history = await waitFor(async () => {
      const h = (await s.api('GET', `/v1/routines/${id}/runs`)).data.data;
      return h.length && h[0].status === 'succeeded' ? h : null;
    }, 5000, 60);
    assert.equal(history[0].status, 'succeeded');
    const after = await s.api('GET', `/v1/routines/${id}`);
    assert.equal(after.data.enabled, false);
    assert.equal(after.data.nextRunAt, null);
    const resume = await s.api('POST', `/v1/routines/${id}/resume`);
    assert.equal(resume.status, 400);

    const threadId = history[0].threadId;
    const msgs = (await s.api('GET', `/v1/threads/${threadId}/messages`)).data.data;
    assert.equal(msgs[0].text, 'One shot');
  });

  it('deletes a routine and its scheduled work stops', async () => {
    const created = await s.api('POST', '/v1/routines', { agentId, name: 'Delete me', prompt: 'x', schedule: 'every:1h' });
    const del = await s.api('DELETE', `/v1/routines/${created.data.id}`);
    assert.equal(del.status, 200);
    assert.equal((await s.api('GET', `/v1/routines/${created.data.id}`)).status, 404);
    assert.equal((await s.api('DELETE', `/v1/routines/${created.data.id}`)).status, 404);
  });

  it('surfaces routine activity in the feed', async () => {
    const feed = await s.api('GET', '/v1/feed?limit=100');
    const types = feed.data.data.map((f: any) => f.type);
    assert.ok(types.includes('routine.created'));
    assert.ok(types.includes('routine.fired'));
  });
});
