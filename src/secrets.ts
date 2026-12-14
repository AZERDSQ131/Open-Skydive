import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { getPaths } from './config.ts';
import { dbAll, dbGet, dbRun } from './db.ts';
import { HttpError, now } from './util.ts';

let cachedKey: Buffer | null = null;

function masterKey(): Buffer {
  if (cachedKey) return cachedKey;
  const p = getPaths().masterKey;
  if (existsSync(p)) {
    const raw = readFileSync(p, 'utf8').trim();
    const key = Buffer.from(raw, 'base64');
    if (key.length === 32) {
      cachedKey = key;
      return key;
    }
  }
  const key = randomBytes(32);
  writeFileSync(p, key.toString('base64') + '\n', { mode: 0o600 });
  try {
    chmodSync(p, 0o600);
  } catch {}
  cachedKey = key;
  return key;
}

function encrypt(plain: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', masterKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]);
}

function decrypt(blob: Buffer | Uint8Array): string {
  const buf = Buffer.from(blob);
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const enc = buf.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', masterKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function validateName(name: string): string {
  const n = String(name || '').trim();
  if (!ENV_NAME_RE.test(n)) throw new HttpError(400, 'secret name must be a valid env var name ([A-Za-z_][A-Za-z0-9_]*)');
  return n;
}

export function setSecret(scope: 'agent' | 'global', scopeId: string, name: string, value: string): { name: string; updatedAt: number } {
  const n = validateName(name);
  if (typeof value !== 'string') throw new HttpError(400, 'value must be a string');
  const ts = now();
  dbRun(
    `INSERT INTO secrets(scope, scope_id, name, value, created_at, updated_at) VALUES (?,?,?,?,?,?)
     ON CONFLICT(scope, scope_id, name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    scope,
    scopeId,
    n,
    encrypt(value),
    ts,
    ts,
  );
  return { name: n, updatedAt: ts };
}

export function deleteSecret(scope: 'agent' | 'global', scopeId: string, name: string): boolean {
  const r = dbRun('DELETE FROM secrets WHERE scope = ? AND scope_id = ? AND name = ?', scope, scopeId, name);
  return r.changes > 0;
}

export function listSecretNames(scope: 'agent' | 'global', scopeId: string): Array<{ name: string; createdAt: number; updatedAt: number }> {
  return dbAll<{ name: string; created_at: number; updated_at: number }>(
    'SELECT name, created_at, updated_at FROM secrets WHERE scope = ? AND scope_id = ? ORDER BY name',
    scope,
    scopeId,
  ).map((r) => ({ name: r.name, createdAt: r.created_at, updatedAt: r.updated_at }));
}

/** Decrypted env for an agent: global secrets merged under agent-specific secrets. */
export function getAgentEnv(agentId: string): Record<string, string> {
  const env: Record<string, string> = {};
  const rows = dbAll<{ name: string; value: Uint8Array }>(
    `SELECT name, value FROM secrets WHERE scope = 'global' AND scope_id = 'default'`,
  );
  for (const r of rows) {
    try {
      env[r.name] = decrypt(r.value);
    } catch {}
  }
  const agentRows = dbAll<{ name: string; value: Uint8Array }>(
    `SELECT name, value FROM secrets WHERE scope = 'agent' AND scope_id = ?`,
    agentId,
  );
  for (const r of agentRows) {
    try {
      env[r.name] = decrypt(r.value);
    } catch {}
  }
  return env;
}

export function hasSecret(scope: 'agent' | 'global', scopeId: string, name: string): boolean {
  return !!dbGet('SELECT 1 AS x FROM secrets WHERE scope = ? AND scope_id = ? AND name = ?', scope, scopeId, name);
}

/** Decrypt a single secret on demand (values never leave the backend except to harness env). */
export function getSecretValue(scope: 'agent' | 'global', scopeId: string, name: string): string | null {
  const row = dbGet<{ value: Uint8Array }>('SELECT value FROM secrets WHERE scope = ? AND scope_id = ? AND name = ?', scope, scopeId, name);
  if (!row) return null;
  try {
    return decrypt(row.value);
  } catch {
    return null;
  }
}
