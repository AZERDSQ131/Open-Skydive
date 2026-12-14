import { MockAdapter } from './mock.ts';
import { OpenCodeAdapter } from './opencode.ts';
import { HttpError } from '../util.ts';
import type { AgentRow } from '../types.ts';
import type { HarnessAdapter, HarnessProbe } from './types.ts';

const opencode = new OpenCodeAdapter();
const mock = new MockAdapter();

/**
 * Active harness registry. OpenCode is the connected harness; `mock` is the deterministic
 * in-process harness used by tests, benchmarks and UI development.
 */
export const adapters: Record<string, HarnessAdapter> = {
  opencode,
  mock,
};

export const HARNESS_NAMES = Object.keys(adapters);

const probeCache = new Map<string, { at: number; probe: HarnessProbe }>();
const PROBE_TTL_MS = 5000;

export async function getProbe(key: string, force = false): Promise<HarnessProbe> {
  const adapter = adapters[key];
  if (!adapter) throw new HttpError(404, `unknown harness: ${key}`, 'harness_not_found');
  const cached = probeCache.get(key);
  if (!force && cached && Date.now() - cached.at < PROBE_TTL_MS) return cached.probe;
  let probe: HarnessProbe;
  try {
    probe = await adapter.probe();
  } catch (err: any) {
    probe = {
      key,
      base: adapter.base,
      transport: adapter.transport,
      installed: false,
      ready: false,
      detail: `probe failed: ${err?.message || String(err)}`,
      loadsWorkspaceInstructions: false,
      capabilities: [],
    };
  }
  probeCache.set(key, { at: Date.now(), probe });
  return probe;
}

export async function listHarnessStatuses(force = false): Promise<HarnessProbe[]> {
  const keys = Object.keys(adapters);
  return Promise.all(keys.map((k) => getProbe(k, force)));
}

export function invalidateProbe(key?: string): void {
  if (key) probeCache.delete(key);
  else probeCache.clear();
}

/** Resolve the concrete adapter for an agent. Only OpenCode (and mock) are wired for now. */
export async function resolveHarness(agent: AgentRow): Promise<HarnessAdapter> {
  const raw = String(agent.harness || 'opencode').trim().toLowerCase();
  if (raw === 'mock' || raw === 'echo') return mock;
  if (raw === 'opencode' || raw === 'auto' || raw === '') return opencode;
  if (adapters[raw]) return adapters[raw];
  throw new HttpError(400, `unknown harness: ${agent.harness} (available: ${HARNESS_NAMES.join(', ')})`, 'unknown_harness');
}

export async function initHarnesses(): Promise<{ harnesses: HarnessProbe[] }> {
  // Connect the multiplexed OpenCode event stream eagerly so the first run has zero setup latency.
  try {
    await opencode.init();
  } catch {}
  const harnesses = await listHarnessStatuses(true);
  return { harnesses };
}

export async function shutdownHarnesses(): Promise<void> {
  await Promise.allSettled([opencode.shutdown(), mock.shutdown?.()]);
}

export { opencode };
