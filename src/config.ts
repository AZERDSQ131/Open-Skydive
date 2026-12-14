import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';

/** Read OPEN_SKYDIVE_<name> (canonical) with a legacy SKYDIVE_<name> fallback. */
function env(name: string, fallback = ''): string {
  const v = process.env[`OPEN_SKYDIVE_${name}`] ?? process.env[`SKYDIVE_${name}`];
  return v === undefined || v === '' ? fallback : v;
}

export const CONFIG = {
  version: '0.1.0',
  name: 'open-skydive-backend',
  host: env('HOST', '127.0.0.1'),
  port: Number(env('PORT', process.env.PORT || '4517')),
  home: resolve(env('HOME', join(homedir(), '.open-skydive'))),
  apiKey: env('API_KEY', ''),
  corsOrigin: env('CORS_ORIGIN', '*'),

  // OpenCode (the only external agent harness for now)
  opencodeUrl: env('OPENCODE_URL', process.env.OPENCODE_SERVER_URL || ''),
  opencodePassword: env('OPENCODE_PASSWORD', process.env.OPENCODE_SERVER_PASSWORD || ''),
  opencodeSpawn: env('OPENCODE_SPAWN', '1') !== '0',

  // Mistral — audio transcription (Voxtral)
  mistralApiKey: env('MISTRAL_API_KEY', process.env.MISTRAL_API_KEY || ''),
  mistralBaseUrl: env('MISTRAL_BASE_URL', 'https://api.mistral.ai').replace(/\/$/, ''),
  transcriptionModel: env('TRANSCRIPTION_MODEL', 'voxtral-mini-transcribe-3'),
  maxAudioBytes: Number(env('MAX_AUDIO_MB', '100')) * 1024 * 1024,
  transcriptionTimeoutMs: Number(env('TRANSCRIPTION_TIMEOUT_MS', '180000')),

  // Limits / tuning
  eventRetentionPerThread: 3000,
  messagePageDefault: 60,
  sseHeartbeatMs: 15000,
  defaultHarness: 'opencode',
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
