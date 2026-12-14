#!/usr/bin/env node
// Open-Skydive doctor: checks the runtime, Mistral API (key, model, realtime), computer-use driver,
// microphone capture and data directory.
// Usage: npm run doctor   (or: node scripts/doctor.ts)

import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { promisify } from 'node:util';
import { CONFIG, ensureHome } from '../src/config.ts';
import { initDb, closeDb, dbGet } from '../src/db.ts';
import { fetchMistralModels, resolveMistralKey } from '../src/mistral_api.ts';
import { computer } from '../src/computer.ts';

const execFileP = promisify(execFile);

type Level = 'ok' | 'warn' | 'fail' | 'info';
const rows: Array<{ level: Level; label: string; detail: string }> = [];
const add = (level: Level, label: string, detail: string) => rows.push({ level, label, detail });

async function cmdVersion(cmd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileP(cmd, args, { timeout: 5000 });
    return (stdout || stderr).split('\n')[0].trim().slice(0, 140);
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

  // 3. Data directory + database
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

  // 4. Mistral API key + models
  const keyInfo = resolveMistralKey();
  if (!keyInfo.key) {
    add('fail', 'Mistral API key', 'missing — set MISTRAL_API_KEY (env or ~/.open-skydive/.env) or run: node scripts/secret.ts set MISTRAL_API_KEY <key>');
  } else {
    add('ok', 'Mistral API key', `configured (source: ${keyInfo.source})`);
    try {
      const models = await fetchMistralModels(keyInfo.key, true);
      const chatModels = models.filter((m) => m.capabilities?.completion_chat && m.capabilities?.function_calling);
      const want = CONFIG.mistralModel;
      const found = models.find((m) => m.id === want || m.aliases?.includes(want));
      add(found ? 'ok' : 'warn', 'Mistral agent model', `${want} ${found ? `(${found.name}, ${Math.round((found.contextWindow || 0) / 1024)}k ctx, vision=${!!found.capabilities?.vision}, reasoning=${!!found.capabilities?.reasoning})` : 'not listed in /v1/models'}`);
      add('ok', 'Mistral models', `${chatModels.length} chat/tool models available (${models.length} total)`);
      const rt = models.find((m) => m.id === CONFIG.realtimeModel || m.aliases?.includes(CONFIG.realtimeModel));
      add(rt ? 'ok' : 'warn', 'Realtime transcription', `${CONFIG.realtimeModel}${rt ? ` (${rt.name})` : ' not listed'}`);
      const fileModel = models.find((m) => m.id === CONFIG.transcriptionModel || m.aliases?.includes(CONFIG.transcriptionModel));
      add(fileModel ? 'ok' : 'warn', 'File transcription', CONFIG.transcriptionModel);
    } catch (err: any) {
      add('fail', 'Mistral API', `cannot reach API or invalid key: ${String(err?.message || err).slice(0, 180)}`);
    }
  }

  // 5. Computer-use driver
  try {
    const st = await computer.status();
    if (st.cua?.installed && st.cua?.ready) {
      add('ok', 'Computer use', `cua-driver ready${st.hyprland ? ' · Hyprland' : ''}${st.wayland ? ' · Wayland' : ''} · ${st.windows} window(s) visible`);
    } else if (st.cua?.installed) {
      add('warn', 'Computer use', `cua-driver installed but not ready${st.lastError ? `: ${st.lastError}` : ''} — native fallbacks (hyprctl/grim/wtype) still work for screenshots and keyboard`);
    } else {
      add('warn', 'Computer use', 'cua-driver not installed — mouse control unavailable; install https://github.com/trycua/cua');
    }
  } catch (err: any) {
    add('warn', 'Computer use', String(err?.message || err));
  }
  const grim = await cmdVersion('grim', ['-h']);
  add(grim ? 'ok' : 'info', 'grim', grim ? 'Wayland screenshots available' : 'not found (cua-driver capture will be used)');

  // 6. Microphone capture
  const parec = await cmdVersion('parec', ['--version']);
  const arecord = await cmdVersion('arecord', ['--version']);
  const micCmd = CONFIG.voiceMicCommand;
  if (micCmd) add('ok', 'Microphone', `custom capture command: ${micCmd.slice(0, 80)}`);
  else if (parec || arecord) add('ok', 'Microphone', parec ? 'parec (PulseAudio/PipeWire) available' : 'arecord (ALSA) available');
  else add('warn', 'Microphone', 'neither parec nor arecord found — set OPEN_SKYDIVE_MIC_CMD to a command producing 16 kHz mono s16le PCM on stdout');
  add('info', 'Voice loop', `autostart=${CONFIG.voiceAutostart} · language=${CONFIG.voiceLanguage || 'auto'} · realtime=${CONFIG.realtimeModel} · flush=${CONFIG.voiceTurnFlushMs}ms`);

  // 7. Environment overrides summary (no values)
  const envNames = [
    'OPEN_SKYDIVE_HOME', 'OPEN_SKYDIVE_PORT', 'OPEN_SKYDIVE_API_KEY', 'OPEN_SKYDIVE_MISTRAL_API_KEY',
    'OPEN_SKYDIVE_MISTRAL_MODEL', 'OPEN_SKYDIVE_REALTIME_MODEL', 'OPEN_SKYDIVE_VOICE_LANGUAGE',
    'OPEN_SKYDIVE_VOICE_AUTOSTART', 'OPEN_SKYDIVE_REASONING_EFFORT',
  ];
  const set = envNames.filter((n) => !!process.env[n]);
  add('info', 'Environment overrides', set.length ? set.join(', ') : 'none (defaults in use)');

  if (hadDb) {
    try {
      closeDb();
    } catch {}
  }
  computer.shutdown();
  print();
  const failed = rows.some((r) => r.level === 'fail');
  process.exit(failed ? 1 : 0);
}

function print(): void {
  const icon: Record<Level, string> = { ok: '✓', warn: '!', fail: '✗', info: '·' };
  const colors: Record<Level, string> = { ok: '\x1b[32m', warn: '\x1b[33m', fail: '\x1b[31m', info: '\x1b[36m' };
  const reset = '\x1b[0m';
  const useColor = process.stdout.isTTY;
  console.log('\nOpen-Skydive doctor\n' + '─'.repeat(70));
  for (const r of rows) {
    const c = useColor ? colors[r.level] : '';
    const z = useColor ? reset : '';
    console.log(`${c}${icon[r.level]}${z} ${r.label.padEnd(25)} ${r.detail}`);
  }
  console.log('─'.repeat(70) + '\n');
}

main().catch((err) => {
  console.error('doctor failed:', err);
  process.exit(1);
});
