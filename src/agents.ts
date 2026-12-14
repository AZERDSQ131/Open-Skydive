import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG, getPaths } from './config.ts';
import { dbAll, dbGet, dbRun, tx } from './db.ts';
import { publishGlobal } from './events.ts';
import { addFeed } from './feed.ts';
import {
  agentRepoDir,
  ensureAgentRepo,
  gitHead,
  gitLog,
  listMemoryFiles,
  listRepoTree,
  listSkills,
  readMcpConfig,
  readSoul,
  refreshGeneratedFiles,
  syncAgentRepo,
  writeMcpConfig,
  writeSoul,
} from './repo.ts';
import { HttpError, newId, now, parseJson, slugify, truncate } from './util.ts';
import { rmSync } from 'node:fs';
import type { AgentRow } from './types.ts';

export const DEFAULT_SETTINGS = {
  autoApprove: true,
  dailyDreaming: false,
  timezone: '',
};

export function getAgentRow(id: string): AgentRow {
  const row = dbGet<AgentRow>('SELECT * FROM agents WHERE id = ?', id);
  if (!row) throw new HttpError(404, `agent not found: ${id}`, 'agent_not_found');
  return row;
}

export function findAgentRow(ref: string): AgentRow | null {
  return (
    dbGet<AgentRow>('SELECT * FROM agents WHERE id = ?', ref) ||
    dbGet<AgentRow>('SELECT * FROM agents WHERE handle = ?', String(ref || '').replace(/^@/, '')) ||
    null
  );
}

export function agentSettings(row: AgentRow): typeof DEFAULT_SETTINGS & Record<string, any> {
  return { ...DEFAULT_SETTINGS, ...parseJson<Record<string, any>>(row.settings, {}) };
}

export function agentHarnessConfig(row: AgentRow): Record<string, any> {
  return parseJson<Record<string, any>>(row.harness_config, {});
}

function uniqueHandle(base: string, excludeId?: string): string {
  const root = slugify(base, 32) || 'agent';
  let candidate = root;
  let i = 2;
  while (true) {
    const existing = dbGet<{ id: string }>('SELECT id FROM agents WHERE handle = ?', candidate);
    if (!existing || existing.id === excludeId) return candidate;
    candidate = `${root}-${i++}`;
  }
}

export function serializeAgent(row: AgentRow, opts: { detail?: boolean } = {}): Record<string, any> {
  const base: Record<string, any> = {
    id: row.id,
    name: row.name,
    handle: row.handle,
    avatar: row.avatar || '',
    bio: row.bio || '',
    purpose: row.purpose || '',
    harness: row.harness,
    model: row.model || '',
    harnessConfig: parseJson(row.harness_config, {}),
    permissions: parseJson(row.permissions, []),
    settings: agentSettings(row),
    archived: !!row.archived,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (opts.detail) {
    base.soul = readSoul(row.id);
    base.mcp = readMcpConfig(row.id);
    base.repoDir = agentRepoDir(row.id);
    base.workspace = agentRepoDir(row.id);
    base.skills = listSkills(row.id);
    base.memoryFiles = listMemoryFiles(row.id).length;
    base.repoTree = listRepoTree(row.id);
    base.activeRuns = dbGet<{ n: number }>("SELECT COUNT(*) AS n FROM runs WHERE agent_id = ? AND status = 'running'", row.id)?.n || 0;
    base.threads = dbGet<{ n: number }>('SELECT COUNT(*) AS n FROM threads WHERE agent_id = ? AND archived = 0', row.id)?.n || 0;
    base.lastActivityAt =
      dbGet<{ t: number | null }>('SELECT MAX(updated_at) AS t FROM threads WHERE agent_id = ?', row.id)?.t || null;
  }
  return base;
}

export function listAgents(opts: { detail?: boolean } = {}): Record<string, any>[] {
  const rows = dbAll<AgentRow>('SELECT * FROM agents WHERE archived = 0 ORDER BY created_at DESC');
  return rows.map((r) => {
    const a = serializeAgent(r);
    const active = dbGet<{ n: number }>("SELECT COUNT(*) AS n FROM runs WHERE agent_id = ? AND status = 'running'", r.id)?.n || 0;
    const threads = dbGet<{ n: number }>('SELECT COUNT(*) AS n FROM threads WHERE agent_id = ? AND archived = 0', r.id)?.n || 0;
    const last = dbGet<{ t: number | null }>('SELECT MAX(last_message_at) AS t FROM threads WHERE agent_id = ?', r.id)?.t || null;
    return { ...a, status: active > 0 ? 'busy' : 'idle', activeRuns: active, threads, lastActivityAt: last };
  });
}

export interface CreateAgentInput {
  name: string;
  purpose?: string;
  handle?: string;
  avatar?: string;
  bio?: string;
  harness?: string;
  model?: string;
  soul?: string;
  harnessConfig?: Record<string, any>;
  permissions?: any[];
  settings?: Record<string, any>;
  id?: string;
}

export async function createAgent(input: CreateAgentInput): Promise<Record<string, any>> {
  const name = String(input.name || '').trim();
  if (!name) throw new HttpError(400, 'name is required');
  if (name.length > 80) throw new HttpError(400, 'name too long (max 80)');
  const harness = String(input.harness || CONFIG.defaultHarness).trim() || CONFIG.defaultHarness;
  const requestedHandle = input.handle ? slugify(input.handle, 32) : slugify(name, 32);
  const handle = uniqueHandle(requestedHandle);
  const id = input.id && /^agt_[a-z0-9]+$/i.test(input.id) ? input.id : newId('agt');
  const ts = now();
  const settings = { ...DEFAULT_SETTINGS, ...(input.settings || {}) };
  const permissions = Array.isArray(input.permissions) && input.permissions.length ? input.permissions : [{ action: '*', resource: '*', effect: 'allow' }];
  const row: AgentRow = {
    id,
    name,
    handle,
    avatar: input.avatar || '',
    bio: input.bio || '',
    purpose: input.purpose || '',
    harness,
    model: input.model || '',
    harness_config: JSON.stringify(input.harnessConfig || {}),
    permissions: JSON.stringify(permissions),
    settings: JSON.stringify(settings),
    archived: 0,
    created_at: ts,
    updated_at: ts,
  };
  dbRun(
    `INSERT INTO agents(id, name, handle, avatar, bio, purpose, harness, model, harness_config, permissions, settings, archived, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,0,?,?)`,
    row.id, row.name, row.handle, row.avatar, row.bio, row.purpose, row.harness, row.model,
    row.harness_config, row.permissions, row.settings, row.created_at, row.updated_at,
  );
  await ensureAgentRepo(row, { soul: input.soul });
  // A custom soul must survive ensureAgentRepo's default seed.
  if (input.soul) {
    writeSoul(row.id, input.soul);
    refreshGeneratedFiles(row);
  }
  await syncAgentRepo(row, `agent: create ${name}`);
  addFeed({ agentId: row.id, type: 'agent.created', title: `Agent ${name} created`, body: truncate(row.purpose || '', 200), data: { harness: row.harness } });
  publishGlobal('agent.created', { agent: serializeAgent(row) });
  return serializeAgent(getAgentRow(row.id), { detail: true });
}

export interface UpdateAgentInput {
  name?: string;
  handle?: string;
  avatar?: string;
  bio?: string;
  purpose?: string;
  harness?: string;
  model?: string;
  soul?: string;
  harnessConfig?: Record<string, any>;
  permissions?: any[];
  settings?: Record<string, any>;
  mcp?: { servers: Record<string, any> };
}

export async function updateAgent(id: string, patch: UpdateAgentInput): Promise<Record<string, any>> {
  const row = getAgentRow(id);
  const ts = now();
  let handle = row.handle;
  if (patch.handle !== undefined) {
    const h = slugify(patch.handle, 32);
    if (!h) throw new HttpError(400, 'invalid handle');
    handle = uniqueHandle(h, id);
  }
  const next: AgentRow = {
    ...row,
    name: patch.name !== undefined ? String(patch.name).trim() || row.name : row.name,
    handle,
    avatar: patch.avatar !== undefined ? String(patch.avatar) : row.avatar,
    bio: patch.bio !== undefined ? String(patch.bio) : row.bio,
    purpose: patch.purpose !== undefined ? String(patch.purpose) : row.purpose,
    harness: patch.harness !== undefined ? String(patch.harness).trim() || row.harness : row.harness,
    model: patch.model !== undefined ? String(patch.model) : row.model,
    harness_config: patch.harnessConfig !== undefined ? JSON.stringify(patch.harnessConfig || {}) : row.harness_config,
    permissions: patch.permissions !== undefined ? JSON.stringify(patch.permissions || []) : row.permissions,
    settings: patch.settings !== undefined ? JSON.stringify({ ...agentSettings(row), ...patch.settings }) : row.settings,
    updated_at: ts,
  };
  tx(() => {
    dbRun(
      `UPDATE agents SET name=?, handle=?, avatar=?, bio=?, purpose=?, harness=?, model=?, harness_config=?, permissions=?, settings=?, updated_at=? WHERE id=?`,
      next.name, next.handle, next.avatar, next.bio, next.purpose, next.harness, next.model,
      next.harness_config, next.permissions, next.settings, next.updated_at, id,
    );
  });
  let wroteRepo = false;
  if (patch.soul !== undefined) {
    writeSoul(id, String(patch.soul));
    wroteRepo = true;
  }
  if (patch.mcp !== undefined) {
    if (!patch.mcp || typeof patch.mcp.servers !== 'object' || Array.isArray(patch.mcp.servers)) throw new HttpError(400, 'mcp.servers object is required');
    writeMcpConfig(id, { servers: patch.mcp.servers || {} });
    wroteRepo = true;
  }
  refreshGeneratedFiles(next);
  await syncAgentRepo(next, `agent: update ${next.name}${patch.soul !== undefined ? ' (persona)' : ''}`);
  addFeed({ agentId: id, type: 'agent.updated', title: `Agent ${next.name} updated`, body: Object.keys(patch).join(', '), data: { fields: Object.keys(patch) } });
  publishGlobal('agent.updated', { agent: serializeAgent(next) });
  return serializeAgent(getAgentRow(id), { detail: true });
}

export async function deleteAgent(id: string, opts: { keepRepo?: boolean } = {}): Promise<void> {
  const row = getAgentRow(id);
  const threads = dbAll<{ id: string }>('SELECT id FROM threads WHERE agent_id = ?', id);
  tx(() => {
    for (const t of threads) {
      dbRun('DELETE FROM events WHERE thread_id = ?', t.id);
      dbRun('DELETE FROM messages_fts WHERE thread_id = ?', t.id);
    }
    dbRun('DELETE FROM messages_fts WHERE agent_id = ?', id);
    dbRun('DELETE FROM messages WHERE thread_id IN (SELECT id FROM threads WHERE agent_id = ?)', id);
    dbRun('DELETE FROM runs WHERE agent_id = ?', id);
    dbRun('DELETE FROM threads WHERE agent_id = ?', id);
    dbRun('DELETE FROM events WHERE agent_id = ?', id);
    dbRun('DELETE FROM memory_fts WHERE agent_id = ?', id);
    dbRun('DELETE FROM memory_docs WHERE agent_id = ?', id);
    dbRun('DELETE FROM routine_firings WHERE routine_id IN (SELECT id FROM routines WHERE agent_id = ?)', id);
    dbRun('DELETE FROM routines WHERE agent_id = ?', id);
    dbRun("DELETE FROM secrets WHERE scope = 'agent' AND scope_id = ?", id);
    dbRun('DELETE FROM agents WHERE id = ?', id);
  });
  if (!opts.keepRepo) {
    const dir = join(getPaths().agents, id);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
  publishGlobal('agent.deleted', { agentId: id });
}

export async function getAgentVersions(id: string, limit = 30): Promise<ReturnType<typeof gitLog>> {
  getAgentRow(id);
  return gitLog(id, limit);
}
