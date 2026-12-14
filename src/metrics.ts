import { existsSync, statSync } from 'node:fs';
import { getPaths } from './config.ts';
import { activeSubscriberCounts } from './events.ts';
import { percentile, RingBuffer } from './util.ts';

const processStart = Date.now();

export interface HttpStat {
  route: string;
  count: number;
  errors: number;
  totalMs: number;
  maxMs: number;
  samples: RingBuffer<number>;
}

const httpStats = new Map<string, HttpStat>();

export function recordHttp(route: string, ms: number, status: number): void {
  let s = httpStats.get(route);
  if (!s) {
    s = { route, count: 0, errors: 0, totalMs: 0, maxMs: 0, samples: new RingBuffer<number>(2048) };
    httpStats.set(route, s);
  }
  s.count++;
  if (status >= 400) s.errors++;
  s.totalMs += ms;
  if (ms > s.maxMs) s.maxMs = ms;
  if (s.samples.values().length < 2000) s.samples.push(ms);
}

export interface RunMetricInput {
  ttftMs: number | null;
  durationMs: number;
  dispatchMs: number | null;
  status: string;
  harness: string;
  outputTokens: number;
}

const runSamples = {
  ttft: new RingBuffer<number>(1024),
  duration: new RingBuffer<number>(1024),
  dispatch: new RingBuffer<number>(1024),
};
const runCounts = { total: 0, succeeded: 0, failed: 0, interrupted: 0 };
const runCountsByHarness = new Map<string, number>();
let tokensOutTotal = 0;

export function recordRunEnd(input: RunMetricInput): void {
  runCounts.total++;
  if (input.status === 'succeeded') runCounts.succeeded++;
  else if (input.status === 'failed') runCounts.failed++;
  else runCounts.interrupted++;
  runCountsByHarness.set(input.harness, (runCountsByHarness.get(input.harness) || 0) + 1);
  tokensOutTotal += input.outputTokens || 0;
  if (input.ttftMs !== null) runSamples.ttft.push(input.ttftMs);
  runSamples.duration.push(input.durationMs);
  if (input.dispatchMs !== null) runSamples.dispatch.push(input.dispatchMs);
}

function summarize(samples: number[]): { n: number; p50: number; p95: number; p99: number; max: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    n: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted.length ? sorted[sorted.length - 1] : 0,
  };
}

export function metricsSnapshot(): Record<string, any> {
  const routes: Record<string, any> = {};
  for (const [route, s] of httpStats) {
    const so = [...s.samples.values()].sort((a, b) => a - b);
    routes[route] = {
      count: s.count,
      errors: s.errors,
      avgMs: s.count ? Number((s.totalMs / s.count).toFixed(3)) : 0,
      p50Ms: percentile(so, 50),
      p95Ms: percentile(so, 95),
      p99Ms: percentile(so, 99),
      maxMs: s.maxMs,
    };
  }
  const dbPath = getPaths().db;
  let dbBytes = 0;
  try {
    if (existsSync(dbPath)) dbBytes = statSync(dbPath).size;
    if (existsSync(dbPath + '-wal')) dbBytes += statSync(dbPath + '-wal').size;
  } catch {}
  const mem = process.memoryUsage();
  const ttft = summarize(runSamples.ttft.values());
  const dur = summarize(runSamples.duration.values());
  const disp = summarize(runSamples.dispatch.values());
  return {
    uptimeMs: Date.now() - processStart,
    rssBytes: mem.rss,
    heapUsedBytes: mem.heapUsed,
    dbBytes,
    subscribers: activeSubscriberCounts(),
    http: { routes },
    runs: {
      ...runCounts,
      byHarness: Object.fromEntries(runCountsByHarness),
      outputTokens: tokensOutTotal,
      ttftMs: ttft,
      durationMs: dur,
      dispatchMs: disp,
      avgTokensPerSec: dur.n && dur.p50 > 0 ? Number(((tokensOutTotal / Math.max(1, runCounts.total)) / (dur.p50 / 1000)).toFixed(1)) : 0,
    },
  };
}
