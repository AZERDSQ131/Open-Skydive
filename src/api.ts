import type { IncomingMessage, ServerResponse } from 'node:http';
import { gzipSync } from 'node:zlib';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG, getPaths } from './config.ts';
import {
  createAgent,
  deleteAgent,
  findAgentRow,
  getAgentRow,
  getAgentVersions,
  listAgents,
  serializeAgent,
  updateAgent,
} from './agents.ts';
import {
  DEFAULT_DREAMING,
  agentRepoDir,
  deleteMemoryFile,
  deleteSkill,
  getSkill,
  gitRestore,
  gitShow,
  gitShowFile,
  listMemoryFiles,
  listRepoTree,
  listSkills,
  putSkill,
  readMemoryFile,
  readMcpConfig,
  readRepoFile,
  readSoul,
  searchMemory,
  syncAgentRepo,
  writeMemoryFile,
  writeRepoFile,
  refreshGeneratedFiles,
} from './repo.ts';
import {
  deleteSecret,
  listSecretNames,
  setSecret,
} from './secrets.ts';
import {
  delegateToAgent,
  createThread,
  deleteThread,
  getMessageDetail,
  getRunDetail,
  getThreadDetail,
  listMessages,
  listRuns,
  listThreads,
  searchMessages,
  updateThread,
} from './threads.ts';
import {
  getActiveRunForThread,
  interruptThread,
  recoverRunsOnBoot,
  respondPermission,
  activeRunsSnapshot,
  submitUserMessage,
} from './turns.ts';
import {
  createRoutine,
  deleteRoutine,
  fireRoutineNow,
  getRoutineDetail,
  listRoutineRuns,
  listRoutines,
  recoverRoutinesOnBoot,
  reschedule,
  stopScheduler,
  updateRoutine,
} from './routines.ts';
import { listFeed, addFeed } from './feed.ts';
import { metricsSnapshot, recordHttp } from './metrics.ts';
import { attachGlobalSse, attachThreadSse, publishGlobal, subscribeThread } from './events.ts';
import { getProbe, listHarnessStatuses, mistral, HARNESS_NAMES } from './harness/index.ts';
import { AGENT_TOOLS } from './harness/tools.ts';
import { computer } from './computer.ts';
import { clearAnnotations, drawAnnotations, listAnnotations } from './annotations.ts';
import { voice } from './voice.ts';
import { startStreamingTranscription, transcribeAudio, transcriptionStatus } from './audio.ts';
import type { TranscriptionInput } from './audio.ts';
import { dbAll, dbGet } from './db.ts';
import { getMessageRow, getRunRow, getThreadRow } from './rows.ts';
import { serializeRoutine } from './routines.ts';
import {
  HttpError,
  clampInt,
  dayKey,
  errorMessage,
  firstLine,
  newId,
  now,
  parseJson,
  truncate,
} from './util.ts';
import type { ThreadEvent } from './types.ts';

const SERVICE_START = Date.now();
const HANDLED = Symbol('handled');

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

interface RouteMeta {
  summary?: string;
  tag?: string;
  rawBody?: boolean;
  audioBody?: boolean;
  public?: boolean;
}

interface Route {
  method: string;
  pattern: string;
  regex: RegExp;
  keys: string[];
  handler: (ctx: Ctx) => Promise<any>;
  meta: RouteMeta;
}

interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
  query: URLSearchParams;
  body: any;
  status: number;
  rawBody?: Buffer;
}

const routes: Route[] = [];

function add(method: string, pattern: string, handler: (ctx: Ctx) => Promise<any>, meta: RouteMeta = {}): void {
  const keys: string[] = [];
  const regexStr =
    '^' +
    pattern
      .split('/')
      .map((seg) => {
        if (seg.startsWith(':')) {
          keys.push(seg.slice(1));
          return '([^/]+)';
        }
        if (seg === '*') {
          keys.push('splat');
          return '(.*)';
        }
        return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      })
      .join('/') +
    '/?$';
  routes.push({ method, pattern, regex: new RegExp(regexStr), keys, handler, meta });
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': CONFIG.corsOrigin,
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key, Last-Event-ID, Accept',
    'Access-Control-Expose-Headers': 'Content-Type, Content-Length',
    'Access-Control-Max-Age': '86400',
  };
}

function sendJson(req: IncomingMessage, res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) {
    try {
      res.end();
    } catch {}
    return;
  }
  let body: Buffer = Buffer.from(JSON.stringify(payload));
  const headers: Record<string, string | number> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...corsHeaders(),
  };
  const ae = String(req.headers['accept-encoding'] || '');
  if (body.length > 1500 && /\bgzip\b/.test(ae)) {
    try {
      body = gzipSync(body, { level: 4 });
      headers['Content-Encoding'] = 'gzip';
    } catch {}
  }
  headers['Content-Length'] = body.length;
  res.writeHead(status, headers);
  res.end(body);
}

function sendError(req: IncomingMessage, res: ServerResponse, status: number, message: string, code?: string, details?: unknown): void {
  sendJson(req, res, status, {
    error: message,
    code: code || (status === 404 ? 'not_found' : status === 400 ? 'bad_request' : 'error'),
    ...(details !== undefined ? { details } : {}),
  });
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        reject(new HttpError(413, `request body too large (max ${Math.round(maxBytes / (1024 * 1024))} MB)`, 'payload_too_large'));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!done) resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (!done) reject(err);
    });
  });
}

async function readJson(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<any> {
  const raw = await readBody(req, maxBytes);
  if (!raw.length) return {};
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON body', 'invalid_json');
  }
}

function ndjsonWrite(res: ServerResponse, obj: unknown): void {
  try {
    res.write(JSON.stringify(obj) + '\n');
  } catch {}
}

// ---------------------------------------------------------------------------
// Service / status / models / metrics
// ---------------------------------------------------------------------------

const modelsCache: { at: number; data: any[] } = { at: 0, data: [] };

add(
  'GET',
  '/',
  async () => ({
    name: CONFIG.name,
    version: CONFIG.version,
    description: 'Open-Skydive backend — self-hosted voice-controlled computer-use agent backend powered by the Mistral API (Mistral Large 4 + Voxtral transcription). Replies are text-only: Skydive does not speak (no TTS).',
    docs: '/openapi.json',
    health: '/health',
    api: '/v1',
  }),
  { summary: 'Service info', public: true },
);

add('GET', '/health', async () => ({ ok: true, ts: now() }), { summary: 'Health check', public: true });
add('GET', '/openapi.json', async () => buildOpenApi(), { summary: 'OpenAPI 3.1 document (generated from routes)', public: true });

add(
  'GET',
  '/v1/status',
  async (ctx) => {
    const force = ctx.query.get('refresh') === '1';
    const harnesses = await listHarnessStatuses(force);
    const transcription = await transcriptionStatus(ctx.query.get('agentId') || undefined);
    const counts = {
      agents: dbGet<{ n: number }>('SELECT COUNT(*) AS n FROM agents WHERE archived = 0')?.n || 0,
      threads: dbGet<{ n: number }>('SELECT COUNT(*) AS n FROM threads WHERE archived = 0')?.n || 0,
      messages: dbGet<{ n: number }>('SELECT COUNT(*) AS n FROM messages')?.n || 0,
      runs: dbGet<{ n: number }>('SELECT COUNT(*) AS n FROM runs')?.n || 0,
      routines: dbGet<{ n: number }>('SELECT COUNT(*) AS n FROM routines')?.n || 0,
      activeRuns: activeRunsSnapshot().length,
    };
    return {
      ok: true,
      name: CONFIG.name,
      version: CONFIG.version,
      uptimeMs: Date.now() - SERVICE_START,
      now: now(),
      counts,
      activeRuns: activeRunsSnapshot(),
      harnesses,
      transcription,
      voice: voice.status(),
      models: { cached: modelsCache.data.length, cachedAt: modelsCache.at || null, default: CONFIG.mistralModel },
      storage: { home: getPaths().home, db: getPaths().db },
    };
  },
  { summary: 'Service status: harness, transcription, counts, active runs', tag: 'system' },
);

add(
  'GET',
  '/v1/harnesses',
  async (ctx) => {
    const force = ctx.query.get('refresh') === '1';
    const data = await listHarnessStatuses(force);
    return { data, active: HARNESS_NAMES };
  },
  { summary: 'Harness status (Mistral Large 4 API, mock)', tag: 'system' },
);

add(
  'GET',
  '/v1/models',
  async (ctx) => {
    const refresh = ctx.query.get('refresh') === '1';
    if (refresh || !modelsCache.at || now() - modelsCache.at > 60_000) {
      try {
        modelsCache.data = await mistral.listModels();
        modelsCache.at = now();
      } catch {
        if (!modelsCache.at) modelsCache.at = now();
      }
    }
    const data = modelsCache.data;
    return { harness: 'mistral', defaultModel: CONFIG.mistralModel, data, count: data.length, cachedAt: modelsCache.at };
  },
  { summary: 'Mistral chat models (tool calling capable; Mistral Large 4 first)', tag: 'system' },
);

add(
  'GET',
  '/v1/tools',
  async () => ({
    data: AGENT_TOOLS.map((t) => ({ name: t.function.name, description: t.function.description, parameters: t.function.parameters })),
  }),
  { summary: 'Tools exposed to the Mistral agent (computer-use, shell, files)', tag: 'system' },
);

add('GET', '/v1/computer/status', async () => computer.status(), {
  summary: 'Computer-use driver status (cua-driver, Wayland/Hyprland, windows)',
  tag: 'computer',
});

add(
  'GET',
  '/v1/annotations',
  async () => {
    const data = listAnnotations();
    return { data, count: data.length };
  },
  { summary: 'Current screen annotations (arrows/text drawn by the agent overlay)', tag: 'computer' },
);

add(
  'POST',
  '/v1/annotations',
  async (ctx) => {
    const b = ctx.body || {};
    const shapes = Array.isArray(b.shapes) ? b.shapes : [b];
    const created = drawAnnotations(shapes);
    ctx.status = 201;
    return { data: created, annotations: listAnnotations() };
  },
  { summary: 'Draw one or more screen annotations ({ shapes: [arrow|text] } or a single shape)', tag: 'computer' },
);

add('DELETE', '/v1/annotations', async () => ({ cleared: clearAnnotations(), annotations: listAnnotations() }), {
  summary: 'Erase all screen annotations',
  tag: 'computer',
});

add('DELETE', '/v1/annotations/:id', async (ctx) => ({ cleared: clearAnnotations(ctx.params.id), annotations: listAnnotations() }), {
  summary: 'Erase one screen annotation by id',
  tag: 'computer',
});

add('GET', '/v1/metrics', async () => metricsSnapshot(), { summary: 'Latency + throughput metrics', tag: 'system' });

add('GET', '/v1/events', async (ctx) => {
  attachGlobalSse(ctx.req, ctx.res, ctx.url);
  return HANDLED;
}, { summary: 'Workspace-wide SSE event stream', tag: 'realtime' });

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------

add('GET', '/v1/agents', async () => ({ data: listAgents() }), { summary: 'List agents', tag: 'agents' });

add(
  'POST',
  '/v1/agents',
  async (ctx) => {
    const b = ctx.body || {};
    if (!b.name) throw new HttpError(400, 'name is required');
    ctx.status = 201;
    return createAgent({
      name: b.name,
      purpose: b.purpose,
      handle: b.handle,
      avatar: b.avatar,
      bio: b.bio,
      harness: b.harness,
      model: b.model,
      soul: b.soul,
      harnessConfig: b.harnessConfig,
      permissions: b.permissions,
      settings: b.settings,
    });
  },
  { summary: 'Create an agent (provisions its git-backed workspace)', tag: 'agents' },
);

add('GET', '/v1/agents/:id', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  const detail = serializeAgent(row, { detail: true });
  return {
    ...detail,
    skills: listSkills(row.id),
    memoryFiles: listMemoryFiles(row.id).length,
    repoTree: listRepoTree(row.id),
    versions: (await getAgentVersions(row.id, 10)).slice(0, 10),
  };
}, { summary: 'Get an agent (persona, repo, skills, versions)', tag: 'agents' });

add(
  'PATCH',
  '/v1/agents/:id',
  async (ctx) => {
    const row = resolveAgentRow(ctx.params.id);
    const b = ctx.body || {};
    return updateAgent(row.id, b);
  },
  { summary: 'Update an agent (identity, persona, harness, model, settings, mcp)', tag: 'agents' },
);

add(
  'DELETE',
  '/v1/agents/:id',
  async (ctx) => {
    const row = resolveAgentRow(ctx.params.id);
    await deleteAgent(row.id, { keepRepo: ctx.query.get('keepRepo') === '1' });
    return { deleted: true, id: row.id };
  },
  { summary: 'Delete an agent and its data', tag: 'agents' },
);

add('GET', '/v1/agents/:id/soul', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  return { text: readSoul(row.id), updatedAt: row.updated_at };
}, { summary: 'Read persona (soul.md)', tag: 'agents' });

add('PUT', '/v1/agents/:id/soul', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  if (typeof ctx.body?.text !== 'string') throw new HttpError(400, 'text is required');
  const updated = await updateAgent(row.id, { soul: ctx.body.text });
  return { text: updated.soul, updatedAt: updated.updatedAt };
}, { summary: 'Replace persona (soul.md) and commit it', tag: 'agents' });

// Repo files
add('GET', '/v1/agents/:id/repo/tree', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  return { data: listRepoTree(row.id) };
}, { summary: 'Agent workspace file tree', tag: 'repo' });

add('GET', '/v1/agents/:id/repo/file', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  const path = ctx.query.get('path') || '';
  return readRepoFile(row.id, path);
}, { summary: 'Read a workspace file (?path=)', tag: 'repo' });

add('PUT', '/v1/agents/:id/repo/file', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  const { path, content, message } = ctx.body || {};
  if (typeof path !== 'string' || typeof content !== 'string') throw new HttpError(400, 'path and content are required');
  const out = writeRepoFile(row.id, path, content);
  refreshGeneratedFiles(getAgentRow(row.id));
  const commit = await syncAgentRepo(getAgentRow(row.id), message || `agent: edit ${out.path}`);
  if (out.path.startsWith('skills/')) addFeed({ agentId: row.id, type: 'skill.updated', title: `Skill file ${out.path} updated`, data: { path: out.path } });
  return { ...out, committed: commit.committed, version: commit.sha || null };
}, { summary: 'Write a workspace file (.memory, skills, tools, soul.md…) and commit', tag: 'repo' });

add('GET', '/v1/agents/:id/repo/blob', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  return gitShowFile(row.id, ctx.query.get('sha') || '', ctx.query.get('path') || '');
}, { summary: 'Read a workspace file at a given git version (?sha=&path=)', tag: 'repo' });

// Skills
add('GET', '/v1/agents/:id/skills', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  return { data: listSkills(row.id) };
}, { summary: 'List skills', tag: 'skills' });

add('GET', '/v1/agents/:id/skills/:name', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  return getSkill(row.id, ctx.params.name);
}, { summary: 'Get a skill (SKILL.md + files)', tag: 'skills' });

add('PUT', '/v1/agents/:id/skills/:name', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  const b = ctx.body || {};
  if (typeof b.content !== 'string') throw new HttpError(400, 'content is required');
  const meta = putSkill(row.id, ctx.params.name, b.content, b.description, b.name);
  const agent = getAgentRow(row.id);
  refreshGeneratedFiles(agent);
  const commit = await syncAgentRepo(agent, `agent: skill ${ctx.params.name}`);
  addFeed({ agentId: row.id, type: 'skill.updated', title: `Skill "${ctx.params.name}" saved`, body: truncate(meta.description || '', 160), data: { skill: ctx.params.name } });
  publishGlobal('agent.updated', { agent: serializeAgent(agent) });
  return { ...meta, committed: commit.committed, version: commit.sha || null };
}, { summary: 'Create or update a skill (SKILL.md); auto-commits', tag: 'skills' });

add('DELETE', '/v1/agents/:id/skills/:name', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  const deleted = deleteSkill(row.id, ctx.params.name);
  if (!deleted) throw new HttpError(404, 'skill not found', 'not_found');
  const agent = getAgentRow(row.id);
  refreshGeneratedFiles(agent);
  const commit = await syncAgentRepo(agent, `agent: delete skill ${ctx.params.name}`);
  addFeed({ agentId: row.id, type: 'skill.deleted', title: `Skill "${ctx.params.name}" deleted` });
  return { deleted: true, name: ctx.params.name, version: commit.sha || null };
}, { summary: 'Delete a skill', tag: 'skills' });

// Memory
add('GET', '/v1/agents/:id/memory', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  return { data: listMemoryFiles(row.id) };
}, { summary: 'List memory files', tag: 'memory' });

add('GET', '/v1/agents/:id/memory/search', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  const q = ctx.query.get('q') || '';
  const limit = clampInt(ctx.query.get('limit'), 1, 50, 12);
  return { query: q, data: searchMemory(row.id, q, limit) };
}, { summary: 'Full-text search in memory (SQLite FTS5)', tag: 'memory' });

add('GET', '/v1/agents/:id/memory/file', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  return readMemoryFile(row.id, ctx.query.get('path') || '');
}, { summary: 'Read a memory file (?path=)', tag: 'memory' });

add('PUT', '/v1/agents/:id/memory/file', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  const { path, content } = ctx.body || {};
  if (typeof path !== 'string' || typeof content !== 'string') throw new HttpError(400, 'path and content are required');
  const out = writeMemoryFile(row.id, path, content);
  const agent = getAgentRow(row.id);
  refreshGeneratedFiles(agent);
  const commit = await syncAgentRepo(agent, `agent: memory ${out.path}`);
  addFeed({ agentId: row.id, type: 'memory.updated', title: `Memory updated: ${out.path}`, body: firstLine(content, 160) });
  return { ...out, committed: commit.committed, version: commit.sha || null };
}, { summary: 'Write a memory file (indexed in FTS5 + committed)', tag: 'memory' });

add('DELETE', '/v1/agents/:id/memory/file', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  const path = ctx.query.get('path') || '';
  const deleted = deleteMemoryFile(row.id, path);
  if (!deleted) throw new HttpError(404, 'memory file not found', 'not_found');
  const agent = getAgentRow(row.id);
  refreshGeneratedFiles(agent);
  const commit = await syncAgentRepo(agent, `agent: forget ${path}`);
  addFeed({ agentId: row.id, type: 'memory.deleted', title: `Memory deleted: ${path}` });
  return { deleted: true, path, version: commit.sha || null };
}, { summary: 'Delete a memory file', tag: 'memory' });

add('POST', '/v1/agents/:id/memory/dream', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  let prompt = DEFAULT_DREAMING;
  try {
    const p = join(agentRepoDir(row.id), 'dreaming.md');
    if (existsSync(p)) prompt = readFileSync(p, 'utf8');
  } catch {}
  if (typeof ctx.body?.instructions === 'string' && ctx.body.instructions.trim()) prompt = ctx.body.instructions;
  const thread = createThread({ agentId: row.id, title: `Dreaming — ${new Date().toISOString().slice(0, 10)}`, kind: 'dream' });
  const result = await submitUserMessage(thread.id, { text: prompt, source: 'dream' });
  addFeed({ agentId: row.id, threadId: thread.id as string, runId: result.runId, type: 'memory.dream', title: 'Memory reflection (dreaming) started' });
  return { thread, runId: result.runId, queued: result.queued };
}, { summary: 'Start a memory reflection (dreaming) run', tag: 'memory' });

// MCP config
add('GET', '/v1/agents/:id/mcp', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  return readMcpConfig(row.id);
}, { summary: 'Read MCP server configuration', tag: 'agents' });

add('PUT', '/v1/agents/:id/mcp', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  const servers = ctx.body?.servers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new HttpError(400, 'servers object is required');
  const updated = await updateAgent(row.id, { mcp: { servers } });
  return { servers: updated.mcp.servers, updatedAt: updated.updatedAt };
}, { summary: 'Replace MCP servers (synced into opencode.json)', tag: 'agents' });

// Agent secrets
add('GET', '/v1/agents/:id/secrets', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  return { data: listSecretNames('agent', row.id) };
}, { summary: 'List agent secret names (values never returned)', tag: 'secrets' });

add('PUT', '/v1/agents/:id/secrets/:name', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  if (typeof ctx.body?.value !== 'string') throw new HttpError(400, 'value is required');
  return setSecret('agent', row.id, ctx.params.name, ctx.body.value);
}, { summary: 'Set an agent secret (write-only, encrypted)', tag: 'secrets' });

add('DELETE', '/v1/agents/:id/secrets/:name', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  return { deleted: deleteSecret('agent', row.id, ctx.params.name), name: ctx.params.name };
}, { summary: 'Delete an agent secret', tag: 'secrets' });

// Versions
add('GET', '/v1/agents/:id/versions', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  return { data: await getAgentVersions(row.id, clampInt(ctx.query.get('limit'), 1, 200, 30)) };
}, { summary: 'Agent workspace version history (git log)', tag: 'versions' });

add('GET', '/v1/agents/:id/versions/:sha', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  return gitShow(row.id, ctx.params.sha);
}, { summary: 'Diff of a version', tag: 'versions' });

add('POST', '/v1/agents/:id/versions/:sha/restore', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  const out = await gitRestore(row.id, ctx.params.sha);
  const agent = getAgentRow(row.id);
  refreshGeneratedFiles(agent);
  await syncAgentRepo(agent, `agent: restore ${ctx.params.sha.slice(0, 10)}`);
  const mem = await import('./repo.ts').then((m) => m.syncMemoryIndex(row.id));
  addFeed({ agentId: row.id, type: 'version.restored', title: `Restored version ${ctx.params.sha.slice(0, 10)}`, data: { sha: out.sha } });
  return { restored: true, sha: out.sha, memoryIndexed: mem.indexed, memoryRemoved: mem.removed };
}, { summary: 'Restore the workspace to a past version', tag: 'versions' });

// Agent usage
add('GET', '/v1/agents/:id/usage', async (ctx) => {
  const row = resolveAgentRow(ctx.params.id);
  return usageReport(clampInt(ctx.query.get('days'), 1, 365, 30), row.id);
}, { summary: 'Agent usage (runs, tokens, cost, latency)', tag: 'usage' });

// ---------------------------------------------------------------------------
// Threads & messages
// ---------------------------------------------------------------------------

add(
  'GET',
  '/v1/threads',
  async (ctx) =>
    listThreads({
      agentId: ctx.query.get('agentId') || undefined,
      archived: ctx.query.get('archived') === '1' || ctx.query.get('archived') === 'true',
      q: ctx.query.get('q') || undefined,
      kind: ctx.query.get('kind') || undefined,
      limit: clampInt(ctx.query.get('limit'), 1, 200, 40),
      offset: clampInt(ctx.query.get('offset'), 0, 1_000_000, 0),
    }),
  { summary: 'List threads (newest activity first)', tag: 'threads' },
);

add('POST', '/v1/threads', async (ctx) => {
  const b = ctx.body || {};
  if (!b.agentId) throw new HttpError(400, 'agentId is required');
  const agent = resolveAgentRow(b.agentId);
  ctx.status = 201;
  return createThread({ agentId: agent.id, title: b.title, kind: b.kind, metadata: b.metadata });
}, { summary: 'Create a thread', tag: 'threads' });

add('GET', '/v1/threads/:id', async (ctx) => getThreadDetail(ctx.params.id), { summary: 'Get a thread', tag: 'threads' });

add('PATCH', '/v1/threads/:id', async (ctx) => {
  const b = ctx.body || {};
  return updateThread(ctx.params.id, { title: b.title, pinned: b.pinned, archived: b.archived, metadata: b.metadata });
}, { summary: 'Update thread (title, pinned, archived)', tag: 'threads' });

add('DELETE', '/v1/threads/:id', async (ctx) => {
  deleteThread(ctx.params.id);
  return { deleted: true, id: ctx.params.id };
}, { summary: 'Delete a thread', tag: 'threads' });

add('GET', '/v1/threads/:id/messages', async (ctx) =>
  listMessages(ctx.params.id, {
    limit: clampInt(ctx.query.get('limit'), 1, 500, CONFIG.messagePageDefault),
    beforeSeq: ctx.query.get('before') ? Number(ctx.query.get('before')) : null,
    afterSeq: ctx.query.get('after') ? Number(ctx.query.get('after')) : null,
  }),
{ summary: 'List messages (?limit=&before=&after=)', tag: 'threads' });

add('GET', '/v1/threads/:id/messages/:mid', async (ctx) => getMessageDetail(ctx.params.id, ctx.params.mid), {
  summary: 'Get one message',
  tag: 'threads',
});

add(
  'POST',
  '/v1/threads/:id/messages',
  async (ctx) => {
    const threadId = ctx.params.id;
    getThreadRow(threadId);
    const b = ctx.body || {};
    if (typeof b.text !== 'string' || (!b.text.trim() && !(Array.isArray(b.files) && b.files.length))) {
      throw new HttpError(400, 'text is required');
    }
    const streamMode = ctx.query.get('stream') === '1' || ctx.query.get('stream') === 'true' || String(ctx.req.headers.accept || '').includes('application/x-ndjson');
    const waitMode = ctx.query.get('wait') === '1' || ctx.query.get('wait') === 'true';
    const input = { text: b.text, files: b.files, metadata: b.metadata, model: b.model, source: 'user' };

    if (waitMode) {
      const result = await submitUserMessage(threadId, input);
      const outcome = await result.done;
      return {
        threadId,
        runId: result.runId,
        queued: result.queued,
        userMessage: result.userMessage,
        assistantMessageId: result.assistantMessageId,
        status: outcome.status,
        message: outcome.message,
        error: outcome.error,
      };
    }

    if (streamMode) {
      // NDJSON stream: accepted → every thread event for this run → terminal event, then close.
      // Capture the head seq before submitting so replay is race-free.
      const head = dbGet<{ event_seq: number }>('SELECT event_seq FROM threads WHERE id = ?', threadId)?.event_seq || 0;
      const result = await submitUserMessage(threadId, input);
      const res = ctx.res;
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        ...corsHeaders(),
      });
      res.flushHeaders?.();
      try {
        ctx.req.socket.setNoDelay(true);
      } catch {}
      ctx.req.on('close', () => cleanup());
      ndjsonWrite(res, {
        type: 'accepted',
        threadId,
        runId: result.runId,
        userMessage: result.userMessage,
        assistantMessageId: result.assistantMessageId,
        queued: result.queued,
      });
      let lastSeq = head;
      let closed = false;
      let unsubscribe = () => {};
      const cleanup = () => {
        if (closed) return;
        closed = true;
        unsubscribe();
        try {
          res.end();
        } catch {}
      };
      const isTerminal = (ev: ThreadEvent) =>
        (ev.type === 'run.completed' || ev.type === 'run.failed') && ev.runId === result.runId;
      const writeEv = (ev: ThreadEvent) => {
        if (ev.seq <= lastSeq) return;
        lastSeq = ev.seq;
        ndjsonWrite(res, ev);
        if (isTerminal(ev)) {
          cleanup();
        }
      };
      // Subscribe first, then replay from SQLite (seq dedupe prevents duplicates).
      unsubscribe = subscribeThread(threadId, writeEv);
      const replay = dbAll<{ payload: string }>('SELECT payload FROM events WHERE thread_id = ? AND seq > ? ORDER BY seq ASC', threadId, head);
      for (const r of replay) {
        if (closed) break;
        try {
          writeEv(JSON.parse(r.payload));
        } catch {}
      }
      // Fallback: if the run ended without us seeing its terminal event, close on done.
      void result.done.then(() => {
        // Flush any remaining persisted events synchronously before closing.
        const tail = dbAll<{ payload: string }>('SELECT payload FROM events WHERE thread_id = ? AND seq > ? ORDER BY seq ASC', threadId, lastSeq);
        for (const r of tail) {
          try {
            writeEv(JSON.parse(r.payload));
          } catch {}
        }
        cleanup();
      });
      return HANDLED;
    }

    const result = await submitUserMessage(threadId, input);
    ctx.status = 202;
    return {
      threadId,
      runId: result.runId,
      userMessage: result.userMessage,
      assistantMessageId: result.assistantMessageId,
      queued: result.queued,
    };
  },
  { summary: 'Send a message. ?stream=1 → NDJSON event stream, ?wait=1 → wait for final result, default → 202 accepted', tag: 'threads' },
);

add(
  'GET',
  '/v1/threads/:id/events',
  async (ctx) => {
    getThreadRow(ctx.params.id);
    attachThreadSse(ctx.req, ctx.res, ctx.url, ctx.params.id);
    return HANDLED;
  },
  { summary: 'SSE stream for one thread (?since=<seq>, Last-Event-ID, ?follow=0, ?heartbeat=ms)', tag: 'realtime' },
);

add('POST', '/v1/threads/:id/interrupt', async (ctx) => interruptThread(ctx.params.id), {
  summary: 'Interrupt the active run of a thread',
  tag: 'threads',
});

add('POST', '/v1/threads/:id/permissions/:requestId', async (ctx) => {
  const decision = String(ctx.body?.decision || '').toLowerCase();
  if (!['allow', 'deny', 'always'].includes(decision)) throw new HttpError(400, 'decision must be allow, deny or always');
  return respondPermission(ctx.params.id, ctx.params.requestId, decision as 'allow' | 'deny' | 'always');
}, { summary: 'Answer a permission request (allow / deny / always)', tag: 'threads' });

add('GET', '/v1/threads/:id/runs', async (ctx) => ({ data: listRuns(ctx.params.id, clampInt(ctx.query.get('limit'), 1, 100, 30)) }), {
  summary: 'List runs of a thread (latency, usage)',
  tag: 'threads',
});

add(
  'POST',
  '/v1/threads/:id/delegate',
  async (ctx) => {
    const b = ctx.body || {};
    if (!b.agentId || typeof b.text !== 'string') throw new HttpError(400, 'agentId and text are required');
    const target = resolveAgentRow(b.agentId);
    ctx.status = b.wait ? 200 : 202;
    return delegateToAgent(ctx.params.id, {
      agentId: target.id,
      text: b.text,
      title: b.title,
      wait: !!b.wait,
      wake: !!b.wake,
    });
  },
  { summary: 'Delegate a task to another agent (subagent child thread, result posted back)', tag: 'threads' },
);

add('GET', '/v1/runs/:id', async (ctx) => getRunDetail(ctx.params.id), { summary: 'Get a run', tag: 'threads' });

// ---------------------------------------------------------------------------
// Routines
// ---------------------------------------------------------------------------

add('GET', '/v1/routines', async (ctx) => ({ data: listRoutines({ agentId: ctx.query.get('agentId') || undefined }) }), {
  summary: 'List routines',
  tag: 'routines',
});

add('POST', '/v1/routines', async (ctx) => {
  const b = ctx.body || {};
  if (!b.agentId) throw new HttpError(400, 'agentId is required');
  if (typeof b.prompt !== 'string' || !b.prompt.trim()) throw new HttpError(400, 'prompt is required');
  if (b.schedule === undefined) throw new HttpError(400, 'schedule is required');
  const agent = resolveAgentRow(b.agentId);
  ctx.status = 201;
  return createRoutine({
    agentId: agent.id,
    name: b.name,
    prompt: b.prompt,
    schedule: b.schedule,
    timezone: b.timezone,
    model: b.model,
    enabled: b.enabled,
  });
}, { summary: 'Create a routine (cron / every / at)', tag: 'routines' });

add('GET', '/v1/routines/:id', async (ctx) => getRoutineDetail(ctx.params.id), { summary: 'Get a routine', tag: 'routines' });

add('PATCH', '/v1/routines/:id', async (ctx) => updateRoutine(ctx.params.id, ctx.body || {}), {
  summary: 'Update a routine',
  tag: 'routines',
});

add('DELETE', '/v1/routines/:id', async (ctx) => {
  deleteRoutine(ctx.params.id);
  return { deleted: true, id: ctx.params.id };
}, { summary: 'Delete a routine', tag: 'routines' });

add('POST', '/v1/routines/:id/run', async (ctx) => fireRoutineNow(ctx.params.id), {
  summary: 'Fire a routine right now',
  tag: 'routines',
});

add('POST', '/v1/routines/:id/pause', async (ctx) => updateRoutine(ctx.params.id, { enabled: false }), {
  summary: 'Pause a routine',
  tag: 'routines',
});

add('POST', '/v1/routines/:id/resume', async (ctx) => {
  const cur = getRoutineDetail(ctx.params.id);
  const patch: any = { enabled: true };
  if (cur.scheduleKind === 'at' && Date.parse(cur.scheduleExpr) <= now()) {
    throw new HttpError(400, 'cannot resume a one-shot routine whose date is in the past (update schedule instead)');
  }
  return updateRoutine(ctx.params.id, patch);
}, { summary: 'Resume a routine', tag: 'routines' });

add('GET', '/v1/routines/:id/runs', async (ctx) => ({ data: listRoutineRuns(ctx.params.id, clampInt(ctx.query.get('limit'), 1, 100, 20)) }), {
  summary: 'Routine firing history',
  tag: 'routines',
});

// ---------------------------------------------------------------------------
// Feed, search, usage, global secrets, webhooks
// ---------------------------------------------------------------------------

add('GET', '/v1/feed', async (ctx) => ({
  data: listFeed({
    limit: clampInt(ctx.query.get('limit'), 1, 200, 50),
    beforeId: ctx.query.get('beforeId') ? Number(ctx.query.get('beforeId')) : undefined,
    agentId: ctx.query.get('agentId') || undefined,
    type: ctx.query.get('type') || undefined,
  }),
}), { summary: 'Workspace activity feed', tag: 'feed' });

add('GET', '/v1/search', async (ctx) => {
  const q = ctx.query.get('q') || '';
  if (!q.trim()) return { query: q, messages: [], memory: [], skills: [] };
  const agentId = ctx.query.get('agentId') || undefined;
  const threadId = ctx.query.get('threadId') || undefined;
  const limit = clampInt(ctx.query.get('limit'), 1, 50, 15);
  const messages = searchMessages({ q, agentId, threadId, limit });
  let memory: any[] = [];
  if (agentId) {
    memory = searchMemory(resolveAgentRow(agentId).id, q, limit).map((m) => ({ agentId, ...m }));
  } else {
    const agents = dbAll<{ id: string }>('SELECT id FROM agents WHERE archived = 0 LIMIT 20');
    for (const a of agents) {
      for (const m of searchMemory(a.id, q, 5)) memory.push({ agentId: a.id, ...m });
    }
    memory = memory.slice(0, limit);
  }
  const skills: any[] = [];
  const ql = q.toLowerCase();
  const agentRows = agentId ? [resolveAgentRow(agentId)] : dbAll<{ id: string }>('SELECT id FROM agents WHERE archived = 0 LIMIT 20').map((a) => getAgentRow(a.id));
  for (const a of agentRows) {
    for (const s of listSkills(a.id)) {
      if (s.name.toLowerCase().includes(ql) || s.description.toLowerCase().includes(ql)) {
        skills.push({ agentId: a.id, ...s });
      }
    }
  }
  return { query: q, messages, memory, skills: skills.slice(0, limit) };
}, { summary: 'Search messages, memory and skills (FTS5)', tag: 'search' });

add('GET', '/v1/usage', async (ctx) => usageReport(clampInt(ctx.query.get('days'), 1, 365, 14), ctx.query.get('agentId') || undefined), {
  summary: 'Workspace usage over the last N days',
  tag: 'usage',
});

add('GET', '/v1/secrets', async () => ({ data: listSecretNames('global', 'default') }), {
  summary: 'List global secret names',
  tag: 'secrets',
});

add('PUT', '/v1/secrets/:name', async (ctx) => {
  if (typeof ctx.body?.value !== 'string') throw new HttpError(400, 'value is required');
  return setSecret('global', 'default', ctx.params.name, ctx.body.value);
}, { summary: 'Set a global secret (e.g. MISTRAL_API_KEY)', tag: 'secrets' });

add('DELETE', '/v1/secrets/:name', async (ctx) => ({ deleted: deleteSecret('global', 'default', ctx.params.name), name: ctx.params.name }), {
  summary: 'Delete a global secret',
  tag: 'secrets',
});

add('POST', '/v1/channels/webhook/:agentRef', async (ctx) => {
  const agent = findAgentRow(ctx.params.agentRef);
  if (!agent) throw new HttpError(404, 'agent not found', 'agent_not_found');
  const b = ctx.body || {};
  if (typeof b.text !== 'string' || !b.text.trim()) throw new HttpError(400, 'text is required');
  let threadId: string;
  if (b.threadId) {
    const t = getThreadRow(String(b.threadId));
    if (t.agent_id !== agent.id) throw new HttpError(400, 'thread does not belong to this agent');
    threadId = t.id;
  } else {
    const channel = String(b.channel || 'webhook').slice(0, 32);
    const thread = createThread({
      agentId: agent.id,
      title: firstLine(b.text, 60),
      kind: 'webhook',
      channel,
      metadata: { userId: b.userId || null, channel },
    });
    threadId = thread.id as string;
  }
  const result = await submitUserMessage(threadId, { text: b.text, metadata: { channel: b.channel || 'webhook', userId: b.userId || null }, source: 'webhook' });
  ctx.status = 202;
  return { threadId, runId: result.runId, messageId: result.userMessage.id, queued: result.queued, agentId: agent.id };
}, { summary: 'Inbound webhook channel: posts a message to an agent (/by id or @handle)', tag: 'channels' });

// ---------------------------------------------------------------------------
// Live voice loop (mic → Mistral realtime transcription → Mistral agent)
// ---------------------------------------------------------------------------

add('GET', '/v1/voice/status', async () => voice.status(), {
  summary: 'Live voice status: state, partial transcript, last final, thread/agent, mic & realtime connection',
  tag: 'voice',
});

add(
  'POST',
  '/v1/voice/start',
  async (ctx) => {
    const b = ctx.body || {};
    if (b.agentId) {
      const a = resolveAgentRow(String(b.agentId));
      b.agentId = a.id;
    }
    return voice.start({ language: b.language, agentId: b.agentId, threadId: b.threadId, device: b.device });
  },
  { summary: 'Start live listening (mic → realtime transcription → agent). Body: { language?, agentId?, threadId?, device? }', tag: 'voice' },
);

add('POST', '/v1/voice/stop', async () => voice.stop(), { summary: 'Stop live listening and release the microphone', tag: 'voice' });
add('POST', '/v1/voice/pause', async () => voice.pause(), { summary: 'Pause live listening (keeps state, releases mic/WS)', tag: 'voice' });
add('POST', '/v1/voice/resume', async () => voice.resume(), { summary: 'Resume paused live listening', tag: 'voice' });

add(
  'POST',
  '/v1/voice/say',
  async (ctx) => {
    const text = typeof ctx.body?.text === 'string' ? ctx.body.text.trim() : '';
    if (!text) throw new HttpError(400, 'text is required');
    try {
      return await voice.say(text);
    } catch (err) {
      throw new HttpError(400, errorMessage(err), 'voice_say_failed');
    }
  },
  { summary: 'Inject a final transcript/typed command into the voice pipeline (no microphone needed)', tag: 'voice' },
);

// ---------------------------------------------------------------------------
// Mistral transcription (Voxtral)
// ---------------------------------------------------------------------------

const transcriptionStatusHandler = async (ctx: Ctx) => transcriptionStatus(ctx.query.get('agentId') || undefined);
add('GET', '/v1/audio/transcriptions/status', transcriptionStatusHandler, { summary: 'Transcription status (Mistral configuration, models)', tag: 'audio' });
add('GET', '/v1/transcription/status', transcriptionStatusHandler, { summary: 'Alias of /v1/audio/transcriptions/status', tag: 'audio' });

function boolFrom(v: unknown): boolean | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'boolean') return v;
  const s = String(v).toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return undefined;
}

function listFromForm(form: FormData, names: string[]): string[] {
  const out: string[] = [];
  for (const n of names) {
    const vals = form.getAll(n);
    for (const v of vals) {
      if (typeof v !== 'string') continue;
      const trimmed = v.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('[')) {
        try {
          const arr = JSON.parse(trimmed);
          if (Array.isArray(arr)) for (const x of arr) if (typeof x === 'string') out.push(x);
          continue;
        } catch {}
      }
      for (const part of trimmed.split(',')) if (part.trim()) out.push(part.trim());
    }
  }
  return out;
}

async function parseTranscriptionInput(ctx: Ctx): Promise<TranscriptionInput> {
  const ct = String(ctx.req.headers['content-type'] || '').toLowerCase();
  const q = ctx.query;
  const base: Partial<TranscriptionInput> = {
    model: q.get('model') || undefined,
    language: q.get('language') || undefined,
    diarize: boolFrom(q.get('diarize')),
    temperature: q.get('temperature') !== null && q.get('temperature') !== '' ? Number(q.get('temperature')) : undefined,
    agentId: q.get('agentId') || undefined,
  };
  if (q.get('context_bias')) base.contextBias = q.get('context_bias')!.split(',').map((s) => s.trim()).filter(Boolean);
  if (q.get('timestamp_granularities')) {
    base.timestampGranularities = q.get('timestamp_granularities')!.split(',').map((s) => s.trim()).filter((s) => s === 'segment' || s === 'word') as any;
  }
  const streamQuery = q.get('stream') === '1' || q.get('stream') === 'true';

  if (ct.startsWith('multipart/form-data')) {
    const raw = ctx.rawBody || Buffer.alloc(0);
    let form: FormData;
    try {
      const req = new Request('http://local/transcribe', { method: 'POST', headers: { 'content-type': String(ctx.req.headers['content-type']) }, body: new Uint8Array(raw) });
      form = await req.formData();
    } catch (err) {
      throw new HttpError(400, `invalid multipart body: ${errorMessage(err)}`, 'invalid_multipart');
    }
    const fileEntry = form.get('file') ?? form.get('audio');
    if (!(fileEntry instanceof File)) {
      const asStr = typeof fileEntry === 'string' ? fileEntry : '';
      if (asStr) {
        // Allow "audio" passed as a base64/data-url string field.
        return finishJsonAudioInput(asStr, form.get('filename'), form.get('mimeType'), form, base, streamQuery);
      }
      throw new HttpError(400, 'audio file is required (multipart field "file")', 'missing_audio');
    }
    const file = Buffer.from(await fileEntry.arrayBuffer());
    const getStr = (k: string) => {
      const v = form.get(k);
      return typeof v === 'string' && v.trim() ? v.trim() : undefined;
    };
    const input: TranscriptionInput = {
      ...base,
      file,
      filename: getStr('filename') || fileEntry.name || 'audio.webm',
      mimeType: fileEntry.type || getStr('mimeType') || 'application/octet-stream',
      model: getStr('model') || base.model,
      language: getStr('language') || base.language,
      diarize: boolFrom(form.get('diarize')) ?? base.diarize,
      temperature: getStr('temperature') !== undefined ? Number(getStr('temperature')) : base.temperature,
      agentId: getStr('agentId') || base.agentId,
    };
    const bias = listFromForm(form, ['context_bias', 'context_bias[]', 'contextBias']);
    if (bias.length) input.contextBias = bias;
    const grains = listFromForm(form, ['timestamp_granularities', 'timestamp_granularities[]']);
    if (grains.length) input.timestampGranularities = grains.filter((g) => g === 'segment' || g === 'word') as any;
    input.stream = streamQuery || boolFrom(form.get('stream')) === true;
    return input;
  }

  if (ct.startsWith('audio/') || ct.startsWith('video/') || ct === 'application/octet-stream') {
    const raw = ctx.rawBody || Buffer.alloc(0);
    const ext = ct.includes('webm') ? 'webm' : ct.includes('ogg') ? 'ogg' : ct.includes('wav') ? 'wav' : ct.includes('mp4') || ct.includes('m4a') ? 'm4a' : ct.includes('mpeg') || ct.includes('mp3') ? 'mp3' : 'bin';
    return {
      ...base,
      file: raw,
      filename: q.get('filename') || `audio.${ext}`,
      mimeType: ct.split(';')[0] || 'application/octet-stream',
      stream: streamQuery,
    };
  }

  if (ct.includes('application/json') || (ctx.rawBody && ctx.rawBody.length && !ct)) {
    let j: any;
    try {
      j = JSON.parse((ctx.rawBody || Buffer.from('{}')).toString('utf8'));
    } catch {
      throw new HttpError(400, 'invalid JSON body', 'invalid_json');
    }
    const rawAudio = j.audio ?? j.audio_base64 ?? j.base64 ?? j.data ?? j.file;
    if (typeof rawAudio !== 'string' || !rawAudio) throw new HttpError(400, 'audio (base64 or data URL) is required', 'missing_audio');
    const mime = j.mimeType || j.mime_type || j.type;
    const filename = j.filename || j.file_name || j.name;
    const input = finishJsonAudioInput(rawAudio, filename, mime, null, base, streamQuery);
    const input2: TranscriptionInput = {
      ...input,
      model: j.model || input.model,
      language: j.language || input.language,
      diarize: boolFrom(j.diarize) ?? input.diarize,
      temperature: typeof j.temperature === 'number' ? j.temperature : input.temperature,
      agentId: j.agentId || input.agentId,
    };
    if (Array.isArray(j.context_bias)) input2.contextBias = j.context_bias.map(String);
    if (Array.isArray(j.timestamp_granularities)) input2.timestampGranularities = j.timestamp_granularities.filter((g: any) => g === 'segment' || g === 'word');
    input2.stream = streamQuery || j.stream === true || j.stream === 'true';
    return input2;
  }

  throw new HttpError(400, 'unsupported content type: send multipart/form-data (field "file"), raw audio/*, or JSON {audio: base64 | dataURL}', 'unsupported_media_type');
}

function finishJsonAudioInput(
  rawAudio: string,
  filename: unknown,
  mimeType: unknown,
  form: FormData | null,
  base: Partial<TranscriptionInput>,
  streamQuery: boolean,
): TranscriptionInput {
  let b64 = rawAudio;
  let mime = typeof mimeType === 'string' && mimeType ? mimeType : 'audio/webm';
  const m = /^data:([^;]+);base64,(.*)$/s.exec(rawAudio);
  if (m) {
    mime = m[1];
    b64 = m[2];
  }
  b64 = b64.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/_-]+=*$/.test(b64)) throw new HttpError(400, 'audio must be base64 encoded', 'invalid_audio');
  const file = Buffer.from(b64, 'base64');
  if (!file.length) throw new HttpError(400, 'audio is empty', 'missing_audio');
  const ext = mime.includes('webm') ? 'webm' : mime.includes('ogg') ? 'ogg' : mime.includes('wav') ? 'wav' : mime.includes('mp4') || mime.includes('m4a') ? 'm4a' : mime.includes('mpeg') || mime.includes('mp3') ? 'mp3' : 'bin';
  return {
    ...base,
    file,
    filename: (typeof filename === 'string' && filename) || `audio.${ext}`,
    mimeType: mime,
    stream: streamQuery,
  };
}

add(
  'POST',
  '/v1/audio/transcriptions',
  async (ctx) => {
    const raw = await readBody(ctx.req, CONFIG.maxAudioBytes + 2 * 1024 * 1024);
    ctx.rawBody = raw;
    const input = await parseTranscriptionInput(ctx);
    if (!input.stream) {
      const out = await transcribeAudio(input);
      return out;
    }
    // Streaming SSE proxy of Mistral transcription.
    const ac = new AbortController();
    ctx.res.on('close', () => ac.abort());
    const started = Date.now();
    const { res: upstream } = await startStreamingTranscription({ ...input, signal: ac.signal });
    const res = ctx.res;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...corsHeaders(),
    });
    res.flushHeaders?.();
    res.write(': connected\n\n');
    if (!upstream.body) {
      res.end();
      return HANDLED;
    }
    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const emitFrame = (dataStr: string) => {
      try {
        const obj = JSON.parse(dataStr);
        if (obj.type === 'transcription.done') {
          obj.provider = 'mistral';
          obj.durationMs = Date.now() - started;
        }
        res.write(`data: ${JSON.stringify(obj)}\n\n`);
      } catch {}
    };
    let doneSeen = false;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of frame.split('\n')) {
            if (line.startsWith('data:')) {
              const dstr = line.slice(5).trim();
              if (dstr) {
                emitFrame(dstr);
                if (dstr.includes('"transcription.done"')) doneSeen = true;
              }
            }
          }
        }
      }
      if (!doneSeen && !ac.signal.aborted) {
        res.write(`data: ${JSON.stringify({ type: 'error', error: 'upstream stream ended before transcription.done', provider: 'mistral' })}\n\n`);
      }
    } catch (err: any) {
      if (!ac.signal.aborted) {
        res.write(`data: ${JSON.stringify({ type: 'error', error: errorMessage(err), provider: 'mistral' })}\n\n`);
      }
    } finally {
      try {
        res.end();
      } catch {}
    }
    return HANDLED;
  },
  { summary: 'Transcribe audio with Mistral Voxtral. Body: multipart (file), raw audio/*, or JSON {audio: base64|dataURL}. stream=true → SSE (transcription.text.delta / transcription.done). For continuous microphone transcription use /v1/voice/*', tag: 'audio', rawBody: true, audioBody: true },
);

// ---------------------------------------------------------------------------
// Helpers used by handlers
// ---------------------------------------------------------------------------

function resolveAgentRow(idOrHandle: string): ReturnType<typeof getAgentRow> {
  const row = findAgentRow(idOrHandle);
  if (!row) throw new HttpError(404, `agent not found: ${idOrHandle}`, 'agent_not_found');
  return row;
}

function usageReport(days: number, agentId?: string): Record<string, any> {
  const d = Math.max(1, Math.min(days, 365));
  const since = dayKey(now() - (d - 1) * 86400000);
  const rows = agentId
    ? dbAll<any>('SELECT * FROM usage_daily WHERE day >= ? AND agent_id = ? ORDER BY day ASC', since, agentId)
    : dbAll<any>('SELECT * FROM usage_daily WHERE day >= ? ORDER BY day ASC, agent_id ASC', since);
  const totals = {
    runs: 0, failed: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    cost: 0, durationMs: 0, ttftMsAvg: 0, ttftCount: 0, _ttftSum: 0,
  };
  const byAgent = new Map<string, any>();
  const daily = rows.map((r) => {
    totals.runs += r.runs;
    totals.failed += r.failed;
    totals.inputTokens += r.input_tokens;
    totals.outputTokens += r.output_tokens;
    totals.cacheReadTokens += r.cache_read_tokens;
    totals.cacheWriteTokens += r.cache_write_tokens;
    totals.cost += r.cost;
    totals.durationMs += r.duration_ms;
    totals._ttftSum += r.ttft_ms_sum;
    totals.ttftCount += r.ttft_count;
    const a = byAgent.get(r.agent_id) || { agentId: r.agent_id, runs: 0, failed: 0, inputTokens: 0, outputTokens: 0, cost: 0 };
    a.runs += r.runs;
    a.failed += r.failed;
    a.inputTokens += r.input_tokens;
    a.outputTokens += r.output_tokens;
    a.cost += r.cost;
    byAgent.set(r.agent_id, a);
    return {
      day: r.day,
      agentId: r.agent_id,
      runs: r.runs,
      failed: r.failed,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      cacheReadTokens: r.cache_read_tokens,
      cacheWriteTokens: r.cache_write_tokens,
      cost: r.cost,
      durationMs: r.duration_ms,
      ttftMsAvg: r.ttft_count ? Math.round(r.ttft_ms_sum / r.ttft_count) : null,
    };
  });
  const ttftMsAvg = totals.ttftCount ? Math.round(totals._ttftSum / totals.ttftCount) : null;
  delete (totals as any)._ttftSum;
  return {
    days: d,
    since,
    ...(agentId ? { agentId } : {}),
    totals: { ...totals, ttftMsAvg, cost: Number(totals.cost.toFixed(6)) },
    daily,
    byAgent: [...byAgent.values()],
  };
}

// ---------------------------------------------------------------------------
// OpenAPI (auto-generated from the route table — always in sync)
// ---------------------------------------------------------------------------

export function buildOpenApi(): Record<string, any> {
  const paths: Record<string, any> = {};
  for (const r of routes) {
    const p = r.pattern.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
    const method = r.method.toLowerCase();
    const op: Record<string, any> = {
      summary: r.meta.summary || r.pattern,
      tags: [r.meta.tag || 'general'],
      responses: {
        '200': { description: 'OK' },
        default: { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      },
    };
    const params = [...r.pattern.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
    if (params.length) op.parameters = params;
    if (['post', 'put', 'patch'].includes(method)) {
      op.requestBody = { required: false, content: { 'application/json': { schema: { type: 'object' } } } };
    }
    paths[p] = paths[p] || {};
    paths[p][method] = op;
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Open-Skydive Backend API',
      version: CONFIG.version,
      description: 'Open-Skydive agent backend: threads, agents, git workspaces, memory, routines, harnesses (Mistral Large 4, mock) and Mistral Voxtral transcription. Voice is input-only: replies are text only (no TTS). See docs/API.md for the full contract and event reference.',
    },
    servers: [{ url: `http://${CONFIG.host}:${CONFIG.port}` }],
    components: {
      securitySchemes: CONFIG.apiKey
        ? { bearerAuth: { type: 'http', scheme: 'bearer' } }
        : { optionalBearer: { type: 'apiKey', in: 'header', name: 'Authorization' } },
      schemas: {
        Error: {
          type: 'object',
          properties: { error: { type: 'string' }, code: { type: 'string' }, details: {} },
        },
        ThreadEvent: {
          type: 'object',
          properties: {
            seq: { type: 'integer' },
            type: { type: 'string' },
            threadId: { type: 'string' },
            agentId: { type: ['string', 'null'] },
            runId: { type: ['string', 'null'] },
            ts: { type: 'integer' },
            data: { type: 'object' },
          },
        },
      },
    },
    paths,
  };
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

function unauthorized(req: IncomingMessage): boolean {
  if (!CONFIG.apiKey) return false;
  const auth = String(req.headers.authorization || '');
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const xkey = String(req.headers['x-api-key'] || '');
  return bearer !== CONFIG.apiKey && xkey !== CONFIG.apiKey;
}

export async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const start = performance.now();
  const method = (req.method || 'GET').toUpperCase();
  let url: URL;
  try {
    url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  } catch {
    sendError(req, res, 400, 'invalid URL');
    return;
  }
  const pathname = url.pathname.replace(/\/+$/, '') || '/';

  if (method === 'OPTIONS') {
    res.writeHead(204, corsHeaders());
    res.end();
    return;
  }

  let matched: { route: Route; params: Record<string, string> } | null = null;
  let pathMatched = false;
  for (const route of routes) {
    const m = route.regex.exec(pathname);
    if (!m) continue;
    pathMatched = true;
    if (route.method !== method) continue;
    const params: Record<string, string> = {};
    route.keys.forEach((k, i) => {
      try {
        params[k] = decodeURIComponent(m[i + 1]);
      } catch {
        params[k] = m[i + 1];
      }
    });
    matched = { route, params };
    break;
  }

  const routeKey = matched ? `${method} ${matched.route.pattern}` : `${method} ${pathname}`;

  if (!matched) {
    if (pathMatched) {
      sendJson(req, res, 405, { error: 'method not allowed', code: 'method_not_allowed' });
    } else {
      sendJson(req, res, 404, { error: `route not found: ${method} ${pathname}`, code: 'not_found' });
    }
    recordHttp(routeKey, performance.now() - start, pathMatched ? 405 : 404);
    return;
  }

  const { route, params } = matched;
  if (!route.meta.public && pathname.startsWith('/v1') && unauthorized(req)) {
    sendJson(req, res, 401, { error: 'unauthorized: provide Authorization: Bearer <OPEN_SKYDIVE_API_KEY>', code: 'unauthorized' });
    recordHttp(routeKey, performance.now() - start, 401);
    return;
  }

  const ctx: Ctx = { req, res, url, params, query: url.searchParams, body: {}, status: 200 };
  let status = 200;
  try {
    if (['POST', 'PUT', 'PATCH'].includes(method)) {
      if (route.meta.audioBody) {
        // The handler reads the raw body itself (audio).
      } else {
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        const len = Number(req.headers['content-length'] || 0);
        if (ct.includes('application/json') || len > 0) {
          // Only consume the body for JSON-ish requests; allow empty bodies.
          if (ct.includes('application/json') || ct === '' || len > 0) {
            const raw = await readBody(req, 4 * 1024 * 1024);
            if (raw.length) {
              try {
                ctx.body = JSON.parse(raw.toString('utf8'));
              } catch {
                throw new HttpError(400, 'invalid JSON body', 'invalid_json');
              }
            }
          }
        }
      }
    }
    const result = await route.handler(ctx);
    if (result === HANDLED) {
      status = res.statusCode || 200;
      return;
    }
    status = ctx.status || 200;
    sendJson(req, res, status, result ?? { ok: true });
  } catch (err: any) {
    if (err instanceof HttpError) {
      status = err.status;
      sendError(req, res, err.status, err.message, err.code, err.details);
    } else {
      status = 500;
      const msg = errorMessage(err);
      if (process.env.OPEN_SKYDIVE_DEBUG || process.env.SKYDIVE_DEBUG) console.error('[api] unhandled error', err);
      sendError(req, res, 500, msg || 'internal error', 'internal_error');
    }
  } finally {
    recordHttp(routeKey, performance.now() - start, status);
  }
}

// Late-bound boot hooks exported for server.ts
export function startApiBoot(): { interrupted: number; resumedQueued: number; firedLate: number; skippedMissed: number } {
  const runs = recoverRunsOnBoot();
  const routines = recoverRoutinesOnBoot();
  return { ...runs, ...routines };
}

export { recoverRunsOnBoot, recoverRoutinesOnBoot, reschedule, stopScheduler };
