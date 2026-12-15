import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';

/** Read OPEN_SKYDIVE_<name> (canonical) with a legacy SKYDIVE_<name> fallback. */
function env(name: string, fallback = ''): string {
  const v = process.env[`OPEN_SKYDIVE_${name}`] ?? process.env[`SKYDIVE_${name}`];
  return v === undefined || v === '' ? fallback : v;
}

/** Load KEY=VALUE pairs from <home>/.env and ./.env without overriding real environment variables. */
function loadDotEnv(): void {
  const home = resolve(process.env.OPEN_SKYDIVE_HOME || process.env.SKYDIVE_HOME || join(homedir(), '.open-skydive'));
  for (const file of [join(home, '.env'), join(process.cwd(), '.env')]) {
    try {
      if (!existsSync(file)) continue;
      for (const rawLine of readFileSync(file, 'utf8').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eq = line.indexOf('=');
        if (eq <= 0) continue;
        const key = line.slice(0, eq).trim().replace(/^export\s+/, '');
        let val = line.slice(eq + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
        if (process.env[key] === undefined && key) process.env[key] = val;
      }
    } catch {}
  }
}

loadDotEnv();

export const CONFIG = {
  version: '0.2.0',
  name: 'open-skydive-backend',
  host: env('HOST', '127.0.0.1'),
  port: Number(env('PORT', process.env.PORT || '4517')),
  home: resolve(env('HOME', join(homedir(), '.open-skydive'))),
  apiKey: env('API_KEY', ''),
  corsOrigin: env('CORS_ORIGIN', '*'),

  // Mistral — the agent harness (Mistral Large 4) and Voxtral audio
  mistralApiKey: env('MISTRAL_API_KEY', process.env.MISTRAL_API_KEY || ''),
  mistralBaseUrl: env('MISTRAL_BASE_URL', 'https://api.mistral.ai').replace(/\/$/, ''),
  mistralModel: env('MISTRAL_MODEL', 'mistral-large-4'),
  transcriptionModel: env('TRANSCRIPTION_MODEL', 'voxtral-mini-transcribe-3'),
  realtimeModel: env('REALTIME_MODEL', 'voxtral-mini-transcribe-realtime-3'),
  maxAudioBytes: Number(env('MAX_AUDIO_MB', '100')) * 1024 * 1024,
  transcriptionTimeoutMs: Number(env('TRANSCRIPTION_TIMEOUT_MS', '180000')),

  // Agent loop
  agentMaxSteps: Number(env('AGENT_MAX_STEPS', '16')),
  agentMaxHistory: Number(env('AGENT_MAX_HISTORY', '16')),
  agentTimeoutMs: Number(env('AGENT_TIMEOUT_MS', '180000')),
  reasoningEffort: env('REASONING_EFFORT', 'low'),

  // Computer use (cua-driver + Hyprland native fallback)
  cuaDriverBin: env('CUA_DRIVER_BIN', 'cua-driver'),
  cuaWayland: env('CUA_WAYLAND', '1') !== '0',

  // Live voice loop (mic → Mistral realtime transcription → agent)
  voiceAutostart: env('VOICE_AUTOSTART', '1') !== '0',
  voiceLanguage: env('VOICE_LANGUAGE', ''),
  voiceContextBias: env('VOICE_CONTEXT_BIAS', ''),
  voiceDelayMs: Number(env('VOICE_DELAY_MS', '480')),
  voiceTurnFlushMs: Number(env('VOICE_TURN_FLUSH_MS', '800')),
  voiceSampleRate: Number(env('VOICE_SAMPLE_RATE', '16000')),
  voiceMicCommand: env('MIC_CMD', ''),
  voiceMicDevice: env('MIC_DEVICE', ''),
  voiceAgent: env('VOICE_AGENT', ''),
  voiceThread: env('VOICE_THREAD', ''),

  // Limits / tuning
  eventRetentionPerThread: 3000,
  messagePageDefault: 60,
  sseHeartbeatMs: 15000,
  defaultHarness: 'mistral',
} as const;

export interface Paths {
  home: string;
  db: string;
  agents: string;
  masterKey: string;
  tmp: string;
}

export function getPaths(): Paths {
  const home = CONFIG.home;
  return {
    home,
    db: join(home, 'open-skydive.db'),
    agents: join(home, 'agents'),
    masterKey: join(home, 'master.key'),
    tmp: join(home, 'tmp'),
  };
}

export function ensureHome(): Paths {
  const p = getPaths();
  mkdirSync(p.home, { recursive: true, mode: 0o700 });
  mkdirSync(p.agents, { recursive: true, mode: 0o700 });
  mkdirSync(p.tmp, { recursive: true, mode: 0o700 });
  return p;
}
