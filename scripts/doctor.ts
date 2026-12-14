#!/usr/bin/env node
// Open-Skydive doctor: checks the local runtime, OpenCode harness, Mistral transcription and data dir.
// Usage: npm run doctor   (or: node scripts/doctor.ts)

import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { promisify } from 'node:util';
import { CONFIG, ensureHome } from '../src/config.ts';
import { initDb, closeDb, dbGet } from '../src/db.ts';
import { opencode } from '../src/harness/index.ts';

const execFileP = promisify(execFile);

type Level = 'ok' | 'warn' | 'fail' | 'info';
const rows: Array<{ level: Level; label: string; detail: string }> = [];
const add = (level: Level, label: string, detail: string) => rows.push({ level, label, detail });

async function cmdVersion(cmd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileP(cmd, args, { timeout: 5000 });
    return (stdout || stderr).split('\n')[0].trim().slice(0, 120);
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  // 1. Node
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  add(nodeMajor >= 24 ? 'ok' : 'fail', 'Node.js', `v${process.versions.node}${nodeMajor >= 24 ? '' : ' (need >= 24 for node:sqlite + native TypeScript)'}`);

  // 2. git
  const gitVersion = await cmdVersion('git', ['--version']);
  add(gitVersion ? 'ok' : 'fail', 'git', gitVersion || 'not found on PATH (agent workspaces need git)');

  // 3. Data directory
  let paths;
  try {
    paths = ensureHome();
    add('ok', 'Data directory', paths.home);
  } catch (err: any) {
    add('fail', 'Data directory', `cannot create ${CONFIG.home}: ${err?.message || err}`);
    print();
    process.exit(1);
  }
  const hadDb = existsSync(paths.db);
  if (hadDb) {
    try {
      initDb(paths.db);
      const agents = dbGet<{ n: number }>('SELECT COUNT(*) AS n FROM agents')?.n ?? 0;
      const threads = dbGet<{ n: number }>('SELECT COUNT(*) AS n FROM threads')?.n ?? 0;
      const runs = dbGet<{ n: number }>('SELECT COUNT(*) AS n FROM runs')?.n ?? 0;
      const size = (statSync(paths.db).size / 1024 / 1024).toFixed(1);
      add('ok', 'Database', `${paths.db} (${size} MiB) — ${agents} agents, ${threads} threads, ${runs} runs`);
    } catch (err: any) {
      add('warn', 'Database', `could not read ${paths.db}: ${err?.message || err}`);
    }
  } else {
    add('info', 'Database', `${paths.db} (not created yet — will be created on first start)`);
  }

  // 4. OpenCode
  const ocVersion = await cmdVersion('opencode', ['--version']);
  if (!ocVersion) {
    add('fail', 'OpenCode CLI', '`opencode` not found on PATH — install it or set OPEN_SKYDIVE_OPENCODE_URL');
  } else {
    add('ok', 'OpenCode CLI', ocVersion);
    try {
      const probe = await opencode.probe();
      add(probe.ready ? 'ok' : 'warn', 'OpenCode server', probe.ready ? probe.detail : `${probe.detail}${probe.hint ? ` — ${probe.hint}` : ''}`);
      if (probe.ready) {
        const models = await opencode.listModels();
        const providers = [...new Set(models.map((m) => m.provider))];
        add('ok', 'OpenCode models', `${models.length} models across ${providers.slice(0, 8).join(', ')}${providers.length > 8 ? '…' : ''}`);
      }
    } catch (err: any) {
      add('warn', 'OpenCode server', err?.message || String(err));
    }
  }

  // 5. Mistral transcription key sources (values are never printed)
  const envKey = !!(CONFIG.mistralApiKey || process.env.MISTRAL_API_KEY || process.env.OPEN_SKYDIVE_MISTRAL_API_KEY);
  if (envKey) add('ok', 'Mistral key', 'provided via environment');
  let opencodeKey = '';
  try {
    opencodeKey = await opencode.getMistralApiKey(true);
  } catch {}
  if (opencodeKey) add('ok', 'Mistral key', 'found in OpenCode credentials (integration: mistral, active) — used automatically for transcription');
  if (hadDb) {
    try {
      const vault = dbGet<{ n: number }>("SELECT COUNT(*) AS n FROM secrets WHERE name = 'MISTRAL_API_KEY'")?.n || 0;
      if (vault) add('ok', 'Mistral key', 'found in the Open-Skydive encrypted vault');
    } catch {}
  }
  if (!envKey && !opencodeKey) add('warn', 'Mistral key', 'not configured — transcription will return 503 until you connect Mistral in OpenCode or set MISTRAL_API_KEY');
  add('info', 'Transcription model', CONFIG.transcriptionModel);

  // 6. Environment summary (no values)
  const envNames = [
    'OPEN_SKYDIVE_HOME', 'OPEN_SKYDIVE_PORT', 'OPEN_SKYDIVE_API_KEY', 'OPEN_SKYDIVE_OPENCODE_URL',
    'OPEN_SKYDIVE_OPENCODE_SPAWN', 'OPEN_SKYDIVE_MISTRAL_API_KEY', 'OPEN_SKYDIVE_TRANSCRIPTION_MODEL',
  ];
  const set = envNames.filter((n) => !!process.env[n]);
  add('info', 'Environment overrides', set.length ? set.join(', ') : 'none (defaults in use)');

  await opencode.shutdown().catch(() => {});
  if (hadDb) {
    try {
      closeDb();
    } catch {}
  }
  print();
  const failed = rows.some((r) => r.level === 'fail');
  process.exit(failed ? 1 : 0);
}

function print(): void {
  const icon: Record<Level, string> = { ok: '✓', warn: '!', fail: '✗', info: '·' };
  const colors: Record<Level, string> = { ok: '\x1b[32m', warn: '\x1b[33m', fail: '\x1b[31m', info: '\x1b[36m' };
  const reset = '\x1b[0m';
  const useColor = process.stdout.isTTY;
  console.log('\nOpen-Skydive doctor\n' + '─'.repeat(64));
  for (const r of rows) {
    const c = useColor ? colors[r.level] : '';
    const z = useColor ? reset : '';
    console.log(`${c}${icon[r.level]}${z} ${r.label.padEnd(22)} ${r.detail}`);
  }
  console.log('─'.repeat(64) + '\n');
}

main().catch((err) => {
  console.error('doctor failed:', err);
  process.exit(1);
});
