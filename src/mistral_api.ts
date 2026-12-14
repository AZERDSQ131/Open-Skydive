// Shared Mistral API helpers: key resolution (environment or encrypted vault — no OpenCode dependency),
// model catalog, and low-level request helpers used by the agent harness and voice services.
import { CONFIG } from './config.ts';
import { getSecretValue, hasSecret } from './secrets.ts';
import { now } from './util.ts';

export interface MistralKeyInfo {
  key: string;
  source: 'env' | 'vault' | 'none';
  scope?: 'agent' | 'global';
  agentId?: string;
}

function envKey(): string {
  return (
    CONFIG.mistralApiKey ||
    process.env.OPEN_SKYDIVE_MISTRAL_API_KEY ||
    process.env.MISTRAL_API_KEY ||
    ''
  );
}

/** Resolve the Mistral API key: environment, then agent vault secret, then global vault secret. */
export function resolveMistralKeySync(agentId?: string): MistralKeyInfo {
  const ek = envKey();
  if (ek) return { key: ek, source: 'env' };
  try {
    if (agentId && hasSecret('agent', agentId, 'MISTRAL_API_KEY')) {
      const v = getSecretValue('agent', agentId, 'MISTRAL_API_KEY');
      if (v) return { key: v, source: 'vault', scope: 'agent', agentId };
    }
    if (hasSecret('global', 'default', 'MISTRAL_API_KEY')) {
      const v = getSecretValue('global', 'default', 'MISTRAL_API_KEY');
      if (v) return { key: v, source: 'vault', scope: 'global' };
    }
  } catch {
    // DB not initialised (e.g. doctor before first run): ignore.
  }
  return { key: '', source: 'none' };
}

export const resolveMistralKey = resolveMistralKeySync;

export interface MistralModelInfo {
  id: string;
  name: string;
  provider: string;
  contextWindow?: number;
  capabilities?: Record<string, boolean>;
  aliases?: string[];
}

let modelsCache: { at: number; key: string; models: MistralModelInfo[] } | null = null;

export async function fetchMistralModels(apiKey: string, force = false): Promise<MistralModelInfo[]> {
  if (!force && modelsCache && modelsCache.key === apiKey && now() - modelsCache.at < 5 * 60_000) return modelsCache.models;
  const res = await fetch(`${CONFIG.mistralBaseUrl}/v1/models`, {
    headers: { authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw Object.assign(new Error(`Mistral /v1/models → HTTP ${res.status}: ${text.slice(0, 200)}`), { status: res.status });
  }
  const j: any = await res.json();
  const rows: any[] = Array.isArray(j?.data) ? j.data : [];
  const models: MistralModelInfo[] = rows.map((m) => ({
    id: String(m.id),
    name: String(m.name || m.id),
    provider: 'mistral',
    contextWindow: typeof m.max_context_length === 'number' ? m.max_context_length : undefined,
    capabilities: m.capabilities && typeof m.capabilities === 'object' ? m.capabilities : undefined,
    aliases: typeof m.aliases === 'object' && m.aliases ? Object.values(m.aliases).map(String).filter((a) => a !== m.id) : undefined,
  }));
  modelsCache = { at: now(), key: apiKey, models };
  return models;
}
