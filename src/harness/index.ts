import { MistralAdapter } from './mistral.ts';
import { MockAdapter } from './mock.ts';
import { HttpError } from '../util.ts';
import type { AgentRow } from '../types.ts';
import type { HarnessAdapter, HarnessProbe } from './types.ts';

const mistral = new MistralAdapter();
const mock = new MockAdapter();

/**
 * Active harness registry.
 * - `mistral` (default): native agent loop on the Mistral API (Mistral Large 4) with computer-use,
 *   shell and workspace tools.
 * - `mock`: deterministic in-process harness for tests, benchmarks and UI development.
 */
export const adapters: Record<string, HarnessAdapter> = {
  mistral,
  mock,
};

export const HARNESS_NAMES = Object.keys(adapters);

const probeCache = new Map<string, { at: number; probe: HarnessProbe }>();
const PROBE_TTL_MS = 4000;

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

/** Resolve the concrete adapter for an agent. Legacy "opencode" agents are remapped to Mistral. */
export async function resolveHarness(agent: AgentRow): Promise<HarnessAdapter> {
  const raw = String(agent.harness || 'mistral').trim().toLowerCase();
  if (raw === 'mock' || raw === 'echo') return mock;
  if (raw === 'mistral' || raw === 'auto' || raw === '' || raw === 'opencode' || raw === 'computer-use') return mistral;
  if (raw.startsWith('mistral:')) return mistral;
  if (adapters[raw]) return adapters[raw];
  throw new HttpError(400, `unknown harness: ${agent.harness} (available: ${HARNESS_NAMES.join(', ')})`, 'unknown_harness');
}

export async function initHarnesses(): Promise<{ harnesses: HarnessProbe[] }> {
  const harnesses = await listHarnessStatuses(true);
  return { harnesses };
}

export async function shutdownHarnesses(): Promise<void> {
  await Promise.allSettled([mock.shutdown?.()]);
}

export { mistral };
