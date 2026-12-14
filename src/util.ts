import { randomBytes, createHash } from 'node:crypto';

export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${randomBytes(6).toString('base64url')}`;
}

export function now(): number {
  return Date.now();
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class HttpError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, message: string, code?: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code || defaultCode(status);
    this.details = details;
  }
}

function defaultCode(status: number): string {
  switch (status) {
    case 400: return 'bad_request';
    case 401: return 'unauthorized';
    case 403: return 'forbidden';
    case 404: return 'not_found';
    case 405: return 'method_not_allowed';
    case 409: return 'conflict';
    case 422: return 'unprocessable';
    case 429: return 'rate_limited';
    default: return status >= 500 ? 'internal_error' : 'error';
  }
}

export function parseJson<T = any>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export function slugify(input: string, max = 40): string {
  const s = (input || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
  return s || 'agent';
}

export function sha1(text: string): string {
  return createHash('sha1').update(text).digest('hex');
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function truncate(text: string, max: number): string {
  if (typeof text !== 'string') return '';
  return text.length <= max ? text : text.slice(0, max) + '…';
}

export function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === 'number' ? v : parseInt(String(v ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/** Normalise text for FTS5 MATCH: quote each token, prefix-match the last token. */
export function ftsQuery(q: string): string {
  const tokens = (q || '')
    .replace(/["'()*:^~{}[\]\\]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 12);
  if (!tokens.length) return '';
  return tokens
    .map((t, i) => (i === tokens.length - 1 && t.length >= 2 ? `"${t}"*` : `"${t}"`))
    .join(' AND ');
}

export function dayKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

export function firstLine(text: string, max = 100): string {
  const line = (text || '').trim().split('\n').find((l) => l.trim().length > 0) || '';
  return truncate(line.trim(), max);
}

/** Strip huge data: URIs / base64 blobs from tool output before persisting. */
export function sanitizeOutput(text: string, max = 4000): string {
  if (!text) return '';
  let s = String(text);
  s = s.replace(/data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{200,}/gi, '[binary data omitted]');
  s = s.replace(/[A-Za-z0-9+/]{2000,}={0,2}/g, '[base64 omitted]');
  if (s.length > max) s = s.slice(0, max) + `\n… [truncated, ${s.length - max} more chars]`;
  return s;
}

export function safeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

export class RingBuffer<T> {
  private items: T[] = [];
  private cap: number;
  constructor(cap: number) {
    this.cap = cap;
  }
  push(v: T): void {
    this.items.push(v);
    if (this.items.length > this.cap) this.items.splice(0, this.items.length - this.cap);
  }
  values(): T[] {
    return this.items;
  }
  clear(): void {
    this.items = [];
  }
}

export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

/** Resolve a relative path safely inside a root directory. Returns null if it escapes. */
export function safeJoin(root: string, rel: string): string | null {
  if (!rel || typeof rel !== 'string') return null;
  if (rel.includes('\0')) return null;
  const norm = rel.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts: string[] = [];
  for (const seg of norm.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') return null;
    parts.push(seg);
  }
  if (!parts.length) return root;
  return root + '/' + parts.join('/');
}
