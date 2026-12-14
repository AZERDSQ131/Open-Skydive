import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getPaths } from './config.ts';
import { dbAll, dbGet, dbRun, tx } from './db.ts';
import {
  HttpError,
  errorMessage,
  firstLine,
  ftsQuery,
  now,
  parseJson,
  safeFilename,
  safeJoin,
  sha1,
  sha256,
  truncate,
} from './util.ts';
import type { AgentRow } from './types.ts';

const execFileP = promisify(execFile);

export const DEFAULT_SOUL = `# Role
You are a capable, autonomous agent. You own the outcome: plan, act with your tools, and report back concisely.

# Voice
- Direct, warm, and concrete. No filler.
- Lead with the answer or the result; then the important details.
- Ask only when a decision is genuinely blocked on the owner.

# Priorities
- Finish the job end to end before replying.
- Verify your work instead of guessing.
- When you learn something durable about the owner, a project, or a process, save it in memory.
`;

export const DEFAULT_DREAMING = `# Dreaming — memory reflection pass

Review the recent conversations and the files under \`.memory/\`.
1. Find durable facts, preferences, corrections, and decisions worth keeping.
2. Fold them into the right memory files (users/, projects/, reference/, feedback/) — merge instead of duplicating, delete stale claims.
3. Keep every memory file short and factual. Update \`.memory/index.md\` with a one-line summary per file.
4. If nothing worth keeping surfaced, change nothing and reply "No changes."
Reply with a short summary of what you consolidated.
`;

const REPO_TEMPLATE_INDEX_TS = `// Agent harness entrypoint (optional).
// Each Open-Skydive agent is backed by this git repository ("the self").
// The backend drives the agent through its configured harness (OpenCode, Hermes,
// OpenClaw, or any CLI). This file is reserved for custom entrypoints and tools.
export {};
`;

const TOOLS_README = `# Tools

Custom in-process tool definitions live here. They are committed with the agent
repository so the owner can review, diff, and version them.
`;

export function agentRepoDir(agentId: string): string {
  return join(getPaths().agents, agentId, 'repo');
}

export function agentHomeDir(agentId: string): string {
  return join(getPaths().agents, agentId);
}

function atomicWrite(path: string, content: string): boolean {
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) {
    try {
      if (readFileSync(path, 'utf8') === content) return false;
    } catch {}
  }
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, path);
  return true;
}

export function atomicWriteFile(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

// ---------------------------------------------------------------------------
// Git helpers (serialized per agent)
// ---------------------------------------------------------------------------

const gitQueues = new Map<string, Promise<unknown>>();

function withGitLock<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
  const prev = gitQueues.get(agentId) || Promise.resolve();
  const next = prev.then(fn, fn);
  gitQueues.set(
    agentId,
    next.catch(() => {}),
  );
  return next;
}

async function git(agentId: string, args: string[], opts: { allowFail?: boolean } = {}): Promise<{ stdout: string; stderr: string; code: number }> {
  const cwd = agentRepoDir(agentId);
  try {
    const { stdout, stderr } = await execFileP('git', args, {
      cwd,
      timeout: 15000,
      maxBuffer: 16 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_NAME: 'Open-Skydive',
        GIT_AUTHOR_EMAIL: 'agent@open-skydive.local',
        GIT_COMMITTER_NAME: 'Open-Skydive',
        GIT_COMMITTER_EMAIL: 'agent@open-skydive.local',
      },
    });
    return { stdout, stderr, code: 0 };
  } catch (err: any) {
    if (opts.allowFail) {
      return { stdout: String(err?.stdout || ''), stderr: String(err?.stderr || ''), code: typeof err?.code === 'number' ? err.code : 1 };
    }
    throw err;
  }
}

async function gitInit(agentId: string): Promise<void> {
  const dir = agentRepoDir(agentId);
  if (!existsSync(join(dir, '.git'))) {
    await git(agentId, ['init', '-q', '-b', 'main'], { allowFail: true });
    await git(agentId, ['-c', 'user.name=Open-Skydive', '-c', 'user.email=agent@open-skydive.local', 'commit', '-q', '--allow-empty', '-m', 'open-skydive: initialise agent repository'], { allowFail: true });
  }
}

/** Cheap HEAD lookup without spawning git (falls back to empty string). */
export function gitHead(agentId: string): string {
  try {
    const gitDir = join(agentRepoDir(agentId), '.git');
    const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
    if (head.startsWith('ref: ')) {
      const ref = head.slice(5).trim();
      const loose = join(gitDir, ref);
      if (existsSync(loose)) return readFileSync(loose, 'utf8').trim();
      const packed = join(gitDir, 'packed-refs');
      if (existsSync(packed)) {
        for (const line of readFileSync(packed, 'utf8').split('\n')) {
          const [sha, name] = line.trim().split(/\s+/);
          if (name === ref && sha) return sha;
        }
      }
      return '';
    }
    return head;
  } catch {
    return '';
  }
}

export async function gitCommit(agentId: string, message: string): Promise<{ committed: boolean; sha?: string }> {
  return withGitLock(agentId, async () => {
    if (!existsSync(join(agentRepoDir(agentId), '.git'))) return { committed: false };
    try {
      await git(agentId, ['add', '-A']);
      const diff = await git(agentId, ['diff', '--cached', '--quiet'], { allowFail: true });
      if (diff.code === 0) return { committed: false };
      await git(agentId, [
        '-c', 'user.name=Open-Skydive',
        '-c', 'user.email=agent@open-skydive.local',
        '-c', 'commit.gpgsign=false',
        'commit', '-q', '--no-verify', '-m', message,
      ]);
      logCache.delete(agentId);
      const sha = (await git(agentId, ['rev-parse', 'HEAD'])).stdout.trim();
      return { committed: true, sha };
    } catch (err) {
      return { committed: false, sha: undefined };
    }
  });
}

export interface GitVersion {
  sha: string;
  message: string;
  author: string;
  timestamp: number;
}

// git log is a subprocess (~6-8 ms); cache it keyed by HEAD so detail views stay sub-millisecond.
const logCache = new Map<string, { at: number; head: string; entries: GitVersion[]; complete: boolean }>();

export async function gitLog(agentId: string, limit = 30): Promise<GitVersion[]> {
  const dir = agentRepoDir(agentId);
  if (!existsSync(join(dir, '.git'))) return [];
  const n = Math.max(1, Math.min(limit, 200));
  const head = gitHead(agentId);
  const cached = logCache.get(agentId);
  if (head && cached && cached.head === head && now() - cached.at < 5000 && (n <= cached.entries.length || cached.complete)) {
    return cached.entries.slice(0, n);
  }
  const r = await git(agentId, ['log', '-n', '200', '--format=%H%x1f%s%x1f%an%x1f%ct'], { allowFail: true });
  if (r.code !== 0) return [];
  const entries: GitVersion[] = r.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha, message, author, ts] = line.split('\x1f');
      return { sha, message, author, timestamp: Number(ts) * 1000 };
    });
  if (head) logCache.set(agentId, { at: now(), head, entries, complete: entries.length < 200 });
  return entries.slice(0, n);
}

export async function gitShow(agentId: string, sha: string): Promise<{ sha: string; message: string; diff: string; stat: string; timestamp: number }> {
  if (!/^[0-9a-fA-F]{4,40}$/.test(sha)) throw new HttpError(400, 'invalid sha');
  const r = await git(agentId, ['show', '--stat', '--patch', '--format=%H%x1f%s%x1f%ct', sha], { allowFail: true });
  if (r.code !== 0) throw new HttpError(404, 'version not found', 'not_found');
  const lines = r.stdout.split('\n');
  const head = lines.shift() || '';
  const [fullSha, message, ts] = head.split('\x1f');
  return { sha: fullSha || sha, message: message || '', diff: lines.join('\n'), stat: '', timestamp: Number(ts) * 1000 };
}

export async function gitShowFile(agentId: string, sha: string, relPath: string): Promise<{ path: string; content: string; sha: string }> {
  if (!/^[0-9a-fA-F]{4,40}$/.test(sha)) throw new HttpError(400, 'invalid sha');
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm || norm.includes('..') || norm.startsWith('.git')) throw new HttpError(400, 'invalid path');
  const r = await git(agentId, ['show', `${sha}:${norm}`], { allowFail: true });
  if (r.code !== 0) throw new HttpError(404, 'file not found at this version', 'not_found');
  return { path: norm, content: r.stdout, sha };
}

export async function gitRestore(agentId: string, sha: string, message = ''): Promise<{ sha: string }> {
  if (!/^[0-9a-fA-F]{4,40}$/.test(sha)) throw new HttpError(400, 'invalid sha');
  const check = await git(agentId, ['cat-file', '-e', `${sha}^{commit}`], { allowFail: true });
  if (check.code !== 0) throw new HttpError(404, 'version not found', 'not_found');
  // Restore tracked files to the snapshot, keep untracked files (e.g. new memory) removed if tracked then deleted.
  return withGitLock(agentId, async () => {
    await git(agentId, ['checkout', sha, '--', '.']);
    await git(agentId, ['add', '-A']);
    await git(agentId, [
      '-c', 'user.name=Open-Skydive', '-c', 'user.email=agent@open-skydive.local', '-c', 'commit.gpgsign=false',
      'commit', '-q', '--no-verify', '--allow-empty', '-m', message || `open-skydive: restore ${sha.slice(0, 10)}`,
    ]);
    logCache.delete(agentId);
    const head = (await git(agentId, ['rev-parse', 'HEAD'])).stdout.trim();
    return { sha: head };
  });
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

export interface SkillMeta {
  name: string;
  description: string;
  path: string;
  updatedAt: number;
  size: number;
}

export function parseFrontmatter(text: string): { data: Record<string, string>; body: string } {
  const m = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?/.exec(text || '');
  if (!m) return { data: {}, body: text || '' };
  const data: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    data[key] = val;
  }
  return { data, body: text.slice(m[0].length) };
}

function skillsDir(agentId: string): string {
  return join(agentRepoDir(agentId), 'skills');
}

export function listSkills(agentId: string): SkillMeta[] {
  const dir = skillsDir(agentId);
  if (!existsSync(dir)) return [];
  const out: SkillMeta[] = [];
  let entries: any[] = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue;
    let skillFile: string | null = null;
    if (ent.isDirectory()) {
      const f = join(dir, ent.name, 'SKILL.md');
      if (existsSync(f)) skillFile = f;
    } else if (ent.isFile() && ent.name.endsWith('.md') && ent.name !== 'SKILL.md') {
      skillFile = join(dir, ent.name);
    }
    if (!skillFile) continue;
    try {
      const st = statSync(skillFile);
      const text = readFileSync(skillFile, 'utf8');
      const fm = parseFrontmatter(text);
      const fallbackName = ent.isDirectory() ? ent.name : ent.name.replace(/\.md$/, '');
      out.push({
        name: fm.data.name || fallbackName,
        description: fm.data.description || '',
        path: relative(agentRepoDir(agentId), skillFile).replace(/\\/g, '/'),
        updatedAt: Math.trunc(st.mtimeMs),
        size: st.size,
      });
    } catch {}
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

export function getSkill(agentId: string, name: string): { name: string; description: string; path: string; content: string; files: string[]; updatedAt: number } {
  const clean = safeFilename(name);
  if (!clean || clean !== name || name.includes('..')) throw new HttpError(400, 'invalid skill name');
  const dir = join(skillsDir(agentId), clean);
  const file = join(dir, 'SKILL.md');
  if (!existsSync(file)) throw new HttpError(404, 'skill not found', 'not_found');
  const content = readFileSync(file, 'utf8');
  const fm = parseFrontmatter(content);
  const files: string[] = [];
  const walk = (d: string, prefix: string) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      if (ent.name.startsWith('.')) continue;
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(join(d, ent.name), rel);
      else files.push(rel);
    }
  };
  try {
    walk(dir, '');
  } catch {}
  return {
    name: fm.data.name || clean,
    description: fm.data.description || '',
    path: `skills/${clean}/SKILL.md`,
    content,
    files,
    updatedAt: Math.trunc(statSync(file).mtimeMs),
  };
}

export function putSkill(agentId: string, name: string, content: string, extraDescription?: string, extraName?: string): SkillMeta {
  const clean = safeFilename(name);
  if (!clean || clean !== name || name.startsWith('.')) throw new HttpError(400, 'invalid skill name (use [a-zA-Z0-9._-])');
  if (typeof content !== 'string' || !content.trim()) throw new HttpError(400, 'content is required');
  let body = content;
  if (!body.startsWith('---')) {
    const desc = (extraDescription || '').replace(/\r?\n/g, ' ').trim();
    const fmName = extraName || name;
    body = `---\nname: ${fmName}\ndescription: ${desc || `Skill ${fmName}`}\n---\n\n${body}`;
  }
  const file = join(skillsDir(agentId), clean, 'SKILL.md');
  atomicWrite(file, body.endsWith('\n') ? body : body + '\n');
  return listSkills(agentId).find((s) => s.path === `skills/${clean}/SKILL.md`) || {
    name: clean,
    description: '',
    path: `skills/${clean}/SKILL.md`,
    updatedAt: now(),
    size: body.length,
  };
}

export function deleteSkill(agentId: string, name: string): boolean {
  const clean = safeFilename(name);
  if (!clean || clean !== name || name.includes('..')) throw new HttpError(400, 'invalid skill name');
  const dir = join(skillsDir(agentId), clean);
  if (!existsSync(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------

function memoryDir(agentId: string): string {
  return join(agentRepoDir(agentId), '.memory');
}

function walkMemoryFiles(agentId: string): Array<{ path: string; abs: string; mtime: number; size: number }> {
  const root = memoryDir(agentId);
  if (!existsSync(root)) return [];
  const out: Array<{ path: string; abs: string; mtime: number; size: number }> = [];
  const walk = (dir: string) => {
    let entries: any[] = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile() && /\.(md|markdown|txt)$/i.test(ent.name)) {
        try {
          const st = statSync(abs);
          out.push({ path: relative(root, abs).replace(/\\/g, '/'), abs, mtime: Math.trunc(st.mtimeMs), size: st.size });
        } catch {}
      }
    }
  };
  walk(root);
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

export function listMemoryFiles(agentId: string): Array<{ path: string; size: number; updatedAt: number; preview: string }> {
  return walkMemoryFiles(agentId)
    .filter((f) => f.path !== 'index.md')
    .map((f) => {
      let preview = '';
      try {
        preview = firstLine(readFileSync(f.abs, 'utf8').replace(/^#+\s*/gm, ''), 140);
      } catch {}
      return { path: f.path, size: f.size, updatedAt: f.mtime, preview };
    });
}

export function readMemoryFile(agentId: string, relPath: string): { path: string; content: string; updatedAt: number } {
  const abs = safeJoin(memoryDir(agentId), relPath);
  if (!abs) throw new HttpError(400, 'invalid path');
  if (!/\.(md|markdown|txt)$/i.test(abs) && !abs.endsWith('.gitkeep')) throw new HttpError(400, 'memory files must be .md/.markdown/.txt');
  if (!existsSync(abs)) throw new HttpError(404, 'memory file not found', 'not_found');
  const st = statSync(abs);
  return { path: relPath, content: readFileSync(abs, 'utf8'), updatedAt: Math.trunc(st.mtimeMs) };
}

export function writeMemoryFile(agentId: string, relPath: string, content: string): { path: string; updatedAt: number; size: number } {
  if (typeof content !== 'string') throw new HttpError(400, 'content must be a string');
  if (typeof relPath !== 'string' || !relPath.trim()) throw new HttpError(400, 'path is required');
  const norm = relPath.replace(/\\/g, '/').replace(/^\.memory\//, '').replace(/^\/+/, '');
  const abs = safeJoin(memoryDir(agentId), norm);
  if (!abs || abs === memoryDir(agentId)) throw new HttpError(400, 'invalid path');
  if (!/\.(md|markdown|txt)$/i.test(abs)) throw new HttpError(400, 'memory files must end with .md, .markdown or .txt');
  if (norm === 'index.md') throw new HttpError(400, 'index.md is generated automatically');
  atomicWrite(abs, content.endsWith('\n') || content === '' ? content : content + '\n');
  const st = statSync(abs);
  indexMemoryFile(agentId, norm, abs, Math.trunc(st.mtimeMs), st.size);
  rebuildMemoryIndex(agentId);
  return { path: norm, updatedAt: Math.trunc(st.mtimeMs), size: st.size };
}

export function deleteMemoryFile(agentId: string, relPath: string): boolean {
  const norm = (relPath || '').replace(/\\/g, '/').replace(/^\.memory\//, '').replace(/^\/+/, '');
  if (norm === 'index.md' || norm === 'MEMORY.md') throw new HttpError(400, 'cannot delete this file');
  const abs = safeJoin(memoryDir(agentId), norm);
  if (!abs) throw new HttpError(400, 'invalid path');
  if (!existsSync(abs)) return false;
  rmSync(abs, { force: true });
  dbRun('DELETE FROM memory_docs WHERE agent_id = ? AND path = ?', agentId, norm);
  dbRun('DELETE FROM memory_fts WHERE agent_id = ? AND path = ?', agentId, norm);
  rebuildMemoryIndex(agentId);
  return true;
}

function indexMemoryFile(agentId: string, rel: string, abs: string, mtime: number, size: number): void {
  let content = '';
  try {
    content = readFileSync(abs, 'utf8');
  } catch {}
  tx(() => {
    dbRun('DELETE FROM memory_fts WHERE agent_id = ? AND path = ?', agentId, rel);
    dbRun('INSERT INTO memory_fts(agent_id, path, content) VALUES (?,?,?)', agentId, rel, content);
    dbRun(
      `INSERT INTO memory_docs(agent_id, path, mtime, size) VALUES (?,?,?,?)
       ON CONFLICT(agent_id, path) DO UPDATE SET mtime = excluded.mtime, size = excluded.size`,
      agentId,
      rel,
      mtime,
      size,
    );
  });
}

/** Incrementally sync memory FTS with the files on disk. */
export function syncMemoryIndex(agentId: string): { indexed: number; removed: number } {
  const files = walkMemoryFiles(agentId).filter((f) => f.path !== 'index.md');
  const existing = dbAll<{ path: string; mtime: number; size: number }>('SELECT path, mtime, size FROM memory_docs WHERE agent_id = ?', agentId);
  const map = new Map(existing.map((e) => [e.path, e]));
  let indexed = 0;
  let removed = 0;
  const seen = new Set<string>();
  for (const f of files) {
    seen.add(f.path);
    const prev = map.get(f.path);
    if (!prev || prev.mtime !== f.mtime || prev.size !== f.size) {
      indexMemoryFile(agentId, f.path, f.abs, f.mtime, f.size);
      indexed++;
    }
  }
  for (const e of existing) {
    if (!seen.has(e.path)) {
      tx(() => {
        dbRun('DELETE FROM memory_fts WHERE agent_id = ? AND path = ?', agentId, e.path);
        dbRun('DELETE FROM memory_docs WHERE agent_id = ? AND path = ?', agentId, e.path);
      });
      removed++;
    }
  }
  return { indexed, removed };
}

/** Regenerate .memory/index.md from files on disk. Stable output (no timestamps) for prompt-cache friendliness. */
export function rebuildMemoryIndex(agentId: string): boolean {
  const files = walkMemoryFiles(agentId).filter((f) => f.path !== 'index.md');
  const lines: string[] = [
    '# Memory index',
    '',
    'Persistent knowledge shared across all conversations. Files live under `.memory/`.',
    'Open the relevant file when a question touches its topic; update files and this index when you learn something durable.',
    '',
  ];
  if (!files.length) {
    lines.push('_No memories recorded yet._');
  } else {
    for (const f of files) {
      let summary = '';
      try {
        const text = readFileSync(f.abs, 'utf8');
        const cleaned = text
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('---') && !/^[a-z_]+:\s/i.test(l))
          .map((l) => l.replace(/^#+\s*/, '').replace(/^[-*]\s*/, ''));
        summary = truncate(cleaned.slice(0, 2).join(' — '), 140);
      } catch {}
      lines.push(`- [${f.path}](${f.path})${summary ? ` — ${summary}` : ''}`);
    }
  }
  const content = lines.join('\n') + '\n';
  return atomicWrite(join(memoryDir(agentId), 'index.md'), content);
}

export function searchMemory(agentId: string, query: string, limit = 12): Array<{ path: string; snippet: string; score: number }> {
  const q = ftsQuery(query);
  if (!q) return [];
  try {
    const rows = dbAll<{ path: string; snippet: string; score: number }>(
      `SELECT path, snippet(memory_fts, 2, '', '', '…', 24) AS snippet, bm25(memory_fts) AS score
       FROM memory_fts WHERE agent_id = ? AND memory_fts MATCH ? ORDER BY score LIMIT ?`,
      agentId,
      q,
      Math.max(1, Math.min(limit, 50)),
    );
    return rows.map((r) => ({ path: r.path, snippet: r.snippet, score: -r.score }));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Generated workspace files: AGENTS.md, opencode.json, soul.md, mcp config
// ---------------------------------------------------------------------------

export function readSoul(agentId: string): string {
  const p = join(agentRepoDir(agentId), 'soul.md');
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return '';
  }
}

export function writeSoul(agentId: string, text: string): void {
  atomicWrite(join(agentRepoDir(agentId), 'soul.md'), text.endsWith('\n') ? text : text + '\n');
}

export function readMcpConfig(agentId: string): { servers: Record<string, any> } {
  const p = join(agentRepoDir(agentId), 'mcp.config.json');
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.servers || typeof parsed.servers !== 'object') return { servers: {} };
    return parsed;
  } catch {
    return { servers: {} };
  }
}

export function writeMcpConfig(agentId: string, config: { servers: Record<string, any> }): void {
  atomicWrite(join(agentRepoDir(agentId), 'mcp.config.json'), JSON.stringify(config, null, 2) + '\n');
}

function mcpServersForOpenCode(servers: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [name, raw] of Object.entries(servers || {})) {
    if (!raw || typeof raw !== 'object') continue;
    const s: any = raw;
    if (s.type === 'local' || s.type === 'remote') {
      out[name] = s;
      continue;
    }
    const transport = String(s.transport || s.type || 'stdio').toLowerCase();
    if (transport === 'stdio' || transport === 'local' || s.command) {
      const cmd = Array.isArray(s.command) ? s.command.map(String) : [String(s.command || '')];
      if (Array.isArray(s.args)) cmd.push(...s.args.map(String));
      const entry: any = { type: 'local', command: cmd };
      if (s.cwd) entry.cwd = s.cwd;
      if (s.env && typeof s.env === 'object') entry.environment = s.env;
      if (s.disabled === true || s.enabled === false) entry.disabled = true;
      out[name] = entry;
    } else if (s.url) {
      const entry: any = { type: 'remote', url: String(s.url) };
      if (s.headers && typeof s.headers === 'object') entry.headers = s.headers;
      if (s.disabled === true || s.enabled === false) entry.disabled = true;
      out[name] = entry;
    }
  }
  return out;
}

export function buildOpencodeJson(agent: AgentRow): Record<string, any> {
  const rules = parseJson<any[]>(agent.permissions, []);
  const permissions = Array.isArray(rules) && rules.length ? rules : [{ action: '*', resource: '*', effect: 'allow' }];
  const mcp = readMcpConfig(agent.id);
  const cfg: Record<string, any> = {
    $schema: 'https://opencode.ai/config.json',
    permissions,
    skills: { paths: ['skills'] },
  };
  const servers = mcpServersForOpenCode(mcp.servers);
  if (Object.keys(servers).length) cfg.mcp = { servers };
  return cfg;
}

export function buildAgentsMd(agent: AgentRow): string {
  const soul = readSoul(agent.id).trim();
  const index = (() => {
    try {
      return readFileSync(join(memoryDir(agent.id), 'index.md'), 'utf8').trim();
    } catch {
      return '# Memory index\n\n_No memories recorded yet._';
    }
  })();
  const skills = listSkills(agent.id);
  const skillsBlock = skills.length
    ? skills.map((s) => `- **${s.name}** — ${s.description || 'no description'} (\`${s.path}\`)`).join('\n')
    : '_No skills yet. Add reusable workflows as `skills/<name>/SKILL.md`._';

  return `# ${agent.name}${agent.handle ? ` (@${agent.handle})` : ''}

${agent.purpose ? `**Purpose:** ${agent.purpose}\n\n` : ''}## Persona (\`soul.md\`)

${soul || DEFAULT_SOUL.trim()}

## Workspace & self

You are running inside your own git-versioned workspace (the current directory). It is the source of truth for who you are and what you know; everything here is committed automatically.

- \`soul.md\` — your persona and standing instructions.
- \`.memory/\` — durable memory shared across every conversation, teammate, and channel. When you learn a fact, preference, decision, or correction worth keeping, write it to a markdown file under \`.memory/\` (\`users/\`, \`projects/\`, \`reference/\`, \`feedback/\`) and keep \`.memory/index.md\` updated with a one-line summary per file. Keep memories short and factual; merge and delete stale notes.
- \`skills/<name>/SKILL.md\` — reusable workflows (instructions, optionally scripts and references). Follow a matching skill whenever one applies, and write a new skill when you work out a repeatable process.
- \`mcp.config.json\` — MCP servers connected to you.
- \`dreaming.md\` — instructions for your periodic memory reflection pass.
- \`tools/\` — custom tool definitions.
Never write secrets or credentials into files.

## Memory index

${index}

## Skills

${skillsBlock}
`;
}

/** Refresh generated files. Cheap: only writes when content changed. */
export function refreshGeneratedFiles(agent: AgentRow): { changed: boolean } {
  rebuildMemoryIndex(agent.id);
  const agentsPath = join(agentRepoDir(agent.id), 'AGENTS.md');
  const before = existsSync(agentsPath) ? readFileSync(agentsPath, 'utf8') : '';
  const next = buildAgentsMd(agent);
  let changed = false;
  if (before !== next) {
    atomicWrite(agentsPath, next);
    changed = true;
  }
  const ocPath = join(agentRepoDir(agent.id), 'opencode.json');
  const ocNext = JSON.stringify(buildOpencodeJson(agent), null, 2) + '\n';
  const ocBefore = existsSync(ocPath) ? readFileSync(ocPath, 'utf8') : '';
  if (ocBefore !== ocNext) {
    atomicWrite(ocPath, ocNext);
    changed = true;
  }
  return { changed };
}

/** Full sync: scan files, update indexes and FTS, regenerate files, commit if dirty. */
export async function syncAgentRepo(agent: AgentRow, commitMessage?: string): Promise<{ changed: boolean; committed: boolean; sha?: string }> {
  const dir = agentRepoDir(agent.id);
  if (!existsSync(dir)) return { changed: false, committed: false };
  const mem = syncMemoryIndex(agent.id);
  const gen = refreshGeneratedFiles(agent);
  const changed = mem.indexed > 0 || mem.removed > 0 || gen.changed;
  // Always check for git dirtiness (the agent may have written arbitrary files in its workspace).
  const commit = await gitCommit(agent.id, commitMessage || `agent: sync ${agent.name}`);
  return { changed: changed || commit.committed, committed: commit.committed, sha: commit.sha };
}

export async function ensureAgentRepo(agent: AgentRow, opts: { soul?: string } = {}): Promise<void> {
  const dir = agentRepoDir(agent.id);
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(dir, 'skills'), { recursive: true });
  mkdirSync(join(dir, 'tools'), { recursive: true });
  mkdirSync(join(dir, '.memory'), { recursive: true });
  for (const sub of ['users', 'projects', 'reference', 'feedback']) {
    mkdirSync(join(dir, '.memory', sub), { recursive: true });
    atomicWrite(join(dir, '.memory', sub, '.gitkeep'), '');
  }
  atomicWrite(join(dir, 'soul.md'), (opts.soul ?? DEFAULT_SOUL).trim() + '\n');
  if (!existsSync(join(dir, 'dreaming.md'))) atomicWrite(join(dir, 'dreaming.md'), DEFAULT_DREAMING.trim() + '\n');
  if (!existsSync(join(dir, 'mcp.config.json'))) atomicWrite(join(dir, 'mcp.config.json'), JSON.stringify({ servers: {} }, null, 2) + '\n');
  if (!existsSync(join(dir, '.memory', 'MEMORY.md'))) {
    atomicWrite(
      join(dir, '.memory', 'MEMORY.md'),
      `# Memory\n\nDurable notes that do not belong to a specific person or project.\n`,
    );
  }
  if (!existsSync(join(dir, 'tools', 'README.md'))) atomicWrite(join(dir, 'tools', 'README.md'), TOOLS_README);
  if (!existsSync(join(dir, 'index.ts'))) atomicWrite(join(dir, 'index.ts'), REPO_TEMPLATE_INDEX_TS);
  await gitInit(agent.id);
  refreshGeneratedFiles(agent);
  syncMemoryIndex(agent.id);
}

// ---------------------------------------------------------------------------
// Generic repo file access (for the frontend file explorer / editor)
// ---------------------------------------------------------------------------

const REPO_ALLOWED_ROOT_FILES = new Set(['soul.md', 'dreaming.md', 'mcp.config.json', 'AGENTS.md', 'opencode.json', 'index.ts', 'tools/README.md']);

export function listRepoTree(agentId: string, maxEntries = 500): Array<{ path: string; type: 'dir' | 'file'; size?: number }> {
  const root = agentRepoDir(agentId);
  const out: Array<{ path: string; type: 'dir' | 'file'; size?: number }> = [];
  const walk = (dir: string, prefix: string) => {
    if (out.length >= maxEntries) return;
    let entries: any[] = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1));
    for (const ent of entries) {
      if (out.length >= maxEntries) return;
      if (ent.name === '.git' || ent.name.startsWith('.tmp-') || ent.name === 'node_modules') continue;
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) {
        out.push({ path: rel, type: 'dir' });
        walk(abs, rel);
      } else if (ent.isFile()) {
        try {
          out.push({ path: rel, type: 'file', size: statSync(abs).size });
        } catch {}
      }
    }
  };
  walk(root, '');
  return out;
}

export function readRepoFile(agentId: string, relPath: string): { path: string; content: string; size: number; updatedAt: number } {
  const root = agentRepoDir(agentId);
  const abs = safeJoin(root, relPath);
  if (!abs || abs.startsWith(join(root, '.git'))) throw new HttpError(400, 'invalid path');
  if (!existsSync(abs) || !statSync(abs).isFile()) throw new HttpError(404, 'file not found', 'not_found');
  const buf = readFileSync(abs);
  if (buf.length > 2 * 1024 * 1024) throw new HttpError(413, 'file too large');
  const st = statSync(abs);
  return { path: relPath.replace(/\\/g, '/'), content: buf.toString('utf8'), size: st.size, updatedAt: Math.trunc(st.mtimeMs) };
}

export function writeRepoFile(agentId: string, relPath: string, content: string): { path: string; size: number } {
  const root = agentRepoDir(agentId);
  const norm = (relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const abs = safeJoin(root, norm);
  if (!abs || abs.startsWith(join(root, '.git'))) throw new HttpError(400, 'invalid path');
  if (typeof content !== 'string') throw new HttpError(400, 'content must be a string');
  if (content.length > 2 * 1024 * 1024) throw new HttpError(413, 'file too large');
  // Only allow editing known workspace text files, memory, skills and tools.
  const allowed =
    REPO_ALLOWED_ROOT_FILES.has(norm) ||
    norm.startsWith('.memory/') ||
    norm.startsWith('skills/') ||
    norm.startsWith('tools/');
  if (!allowed) throw new HttpError(400, 'path is not editable through the API (use memory/skills/repo endpoints)');
  if (norm === '.memory/index.md') throw new HttpError(400, 'index.md is generated automatically');
  atomicWrite(abs, content);
  if (norm.startsWith('.memory/') && /\.(md|markdown|txt)$/i.test(norm)) {
    const sub = norm.slice('.memory/'.length);
    const st = statSync(abs);
    indexMemoryFile(agentId, sub, abs, Math.trunc(st.mtimeMs), st.size);
    rebuildMemoryIndex(agentId);
  }
  return { path: norm, size: Buffer.byteLength(content) };
}
