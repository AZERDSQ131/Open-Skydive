// Screen annotations: transient arrows and text drawn by the agent on the desktop overlay.
// Coordinates are global logical desktop pixels (same space as computer_snapshot).
import { publishGlobal } from './events.ts';
import { HttpError, newId, now } from './util.ts';

export type AnnotationKind = 'arrow' | 'text';

export interface ArrowAnnotation {
  id: string;
  kind: 'arrow';
  from_x: number;
  from_y: number;
  to_x: number;
  to_y: number;
  color: string;
  width: number;
  created_at: number;
}

export interface TextAnnotation {
  id: string;
  kind: 'text';
  x: number;
  y: number;
  text: string;
  color: string;
  size: number;
  created_at: number;
}

export type Annotation = ArrowAnnotation | TextAnnotation;

const DEFAULT_COLOR = '#ff5a36';
const MAX_SHAPES_PER_CALL = 20;
const MAX_ANNOTATIONS = 200;
const MAX_TEXT_LENGTH = 500;

let annotations: Annotation[] = [];
const timers = new Map<string, NodeJS.Timeout>();

function normalizeColor(value: unknown): string {
  if (typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value.trim())) return value.trim().toLowerCase();
  return DEFAULT_COLOR;
}

function finiteNumber(value: unknown, field: string): number {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new HttpError(400, `${field} must be a finite number`);
  return Math.round(n * 100) / 100;
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function scheduleTtl(shape: Annotation, ttlMs: number): void {
  if (ttlMs <= 0) return;
  const timer = setTimeout(() => {
    timers.delete(shape.id);
    const before = annotations.length;
    annotations = annotations.filter((a) => a.id !== shape.id);
    if (annotations.length !== before) publishGlobal('annotations.updated', { annotations: listAnnotations() });
  }, ttlMs);
  timer.unref?.();
  timers.set(shape.id, timer);
}

function buildShape(raw: any, ts: number): { shape: Annotation; ttlMs: number } {
  const input = raw && typeof raw === 'object' ? raw : {};
  const kind = String(input.kind ?? input.type ?? '').toLowerCase();
  if (kind === 'arrow') {
    const shape: ArrowAnnotation = {
      id: newId('ann'),
      kind: 'arrow',
      from_x: finiteNumber(input.from_x, 'from_x'),
      from_y: finiteNumber(input.from_y, 'from_y'),
      to_x: finiteNumber(input.to_x, 'to_x'),
      to_y: finiteNumber(input.to_y, 'to_y'),
      color: normalizeColor(input.color),
      width: clampNumber(input.width, 6, 1, 30),
      created_at: ts,
    };
    return { shape, ttlMs: Math.round(clampNumber(input.ttl_ms, 0, 0, 600000)) };
  }
  if (kind === 'text') {
    const text = String(input.text ?? '').trim();
    if (!text) throw new HttpError(400, 'text is required for a text annotation');
    if (text.length > MAX_TEXT_LENGTH) throw new HttpError(400, `text is too long (max ${MAX_TEXT_LENGTH} characters)`);
    const shape: TextAnnotation = {
      id: newId('ann'),
      kind: 'text',
      x: finiteNumber(input.x, 'x'),
      y: finiteNumber(input.y, 'y'),
      text,
      color: normalizeColor(input.color),
      size: clampNumber(input.size, 30, 8, 200),
      created_at: ts,
    };
    return { shape, ttlMs: Math.round(clampNumber(input.ttl_ms, 0, 0, 600000)) };
  }
  throw new HttpError(400, `unknown annotation kind "${kind}" (expected "arrow" or "text")`);
}

export function listAnnotations(): Annotation[] {
  return annotations.map((a) => ({ ...a }));
}

/** Validate and add one or more arrow/text annotations atomically. */
export function drawAnnotations(input: any[]): Annotation[] {
  if (!Array.isArray(input) || input.length === 0) throw new HttpError(400, 'shapes must be a non-empty array');
  if (input.length > MAX_SHAPES_PER_CALL) throw new HttpError(400, `too many shapes in one call (max ${MAX_SHAPES_PER_CALL})`);
  const ts = now();
  const built = input.map((raw) => buildShape(raw, ts));
  if (annotations.length + built.length > MAX_ANNOTATIONS) {
    throw new HttpError(400, `too many annotations (max ${MAX_ANNOTATIONS}); clear some first`);
  }
  for (const { shape, ttlMs } of built) {
    annotations.push(shape);
    scheduleTtl(shape, ttlMs);
  }
  publishGlobal('annotations.updated', { annotations: listAnnotations() });
  return built.map(({ shape }) => ({ ...shape }));
}

/** Remove one annotation (when id is given) or all annotations. */
export function clearAnnotations(id?: string): number {
  if (id) {
    const target = String(id);
    const timer = timers.get(target);
    if (timer) clearTimeout(timer);
    timers.delete(target);
    const before = annotations.length;
    annotations = annotations.filter((a) => a.id !== target);
    const removed = before - annotations.length;
    if (removed > 0) publishGlobal('annotations.updated', { annotations: listAnnotations() });
    return removed;
  }
  const removed = annotations.length;
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
  annotations = [];
  if (removed > 0) publishGlobal('annotations.updated', { annotations: [] });
  return removed;
}

/** Remove every annotation without emitting an event (used on shutdown/tests if needed). */
export function resetAnnotations(): void {
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
  annotations = [];
}
