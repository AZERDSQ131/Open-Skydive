import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';

function env(name: string, fallback = ''): string {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

export const CONFIG = {
  version: '0.1.0',
  name: 'skydive-backend',
  host: env('SKYDIVE_HOST', '127.0.0.1'),
  port: Number(env('SKYDIVE_PORT', env('PORT', '4517'))),
  home: resolve(env('SKYDIVE_HOME', join(homedir(), '.skydive'))),
  apiKey: env('SKYDIVE_API_KEY', ''),
  corsOrigin: env('SKYDIVE_CORS_ORIGIN', '*'),

  // OpenCode (the only external agent harness for now)
  opencodeUrl: env('SKYDIVE_OPENCODE_URL', env('OPENCODE_SERVER_URL', '')),
  opencodePassword: env('SKYDIVE_OPENCODE_PASSWORD', env('OPENCODE_SERVER_PASSWORD', '')),
  opencodeSpawn: env('SKYDIVE_OPENCODE_SPAWN', '1') !== '0',

  // Mistral — audio transcription (Voxtral)
  mistralApiKey: env('SKYDIVE_MISTRAL_API_KEY', env('MISTRAL_API_KEY', '')),
  mistralBaseUrl: env('SKYDIVE_MISTRAL_BASE_URL', 'https://api.mistral.ai').replace(/\/$/, ''),
  transcriptionModel: env('SKYDIVE_TRANSCRIPTION_MODEL', 'voxtral-mini-transcribe-3'),
  maxAudioBytes: Number(env('SKYDIVE_MAX_AUDIO_MB', '100')) * 1024 * 1024,
  transcriptionTimeoutMs: Number(env('SKYDIVE_TRANSCRIPTION_TIMEOUT_MS', '180000')),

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
    db: join(home, 'skydive.db'),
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
