import { CONFIG } from './config.ts';
import { getAgentEnv, hasSecret } from './secrets.ts';
import { opencode } from './harness/index.ts';
import { HttpError, errorMessage } from './util.ts';

export const TRANSCRIPTION_MODELS = [
  {
    id: 'voxtral-mini-transcribe-3',
    name: 'Voxtral Mini Transcribe 3',
    hint: 'Fast, accurate file transcription (default)',
  },
  {
    id: 'voxtral-small-transcribe-3',
    name: 'Voxtral Small Transcribe 3',
    hint: 'Higher quality for recorded files',
  },
  { id: 'voxtral-mini-latest', name: 'Voxtral Mini (latest)', hint: 'Legacy alias' },
];

export interface MistralKeyInfo {
  key: string;
  source: 'env' | 'vault' | 'opencode' | 'none';
}

/** Resolve the Mistral API key: env → Open-Skydive vault → active Mistral credential connected in OpenCode. */
export async function resolveMistralKey(agentId?: string, opts: { agentOnly?: boolean } = {}): Promise<MistralKeyInfo> {
  if (!opts.agentOnly && CONFIG.mistralApiKey) return { key: CONFIG.mistralApiKey, source: 'env' };
  const legacyEnvKey = process.env.OPEN_SKYDIVE_MISTRAL_API_KEY || process.env.SKYDIVE_MISTRAL_API_KEY;
  if (legacyEnvKey && !opts.agentOnly) return { key: legacyEnvKey, source: 'env' };
  // Vault first (explicit user override), agent scope wins over global.
  if (agentId && hasSecret('agent', agentId, 'MISTRAL_API_KEY')) {
    const env = getAgentEnv(agentId);
    if (env.MISTRAL_API_KEY) return { key: env.MISTRAL_API_KEY, source: 'vault' };
  }
  if (hasSecret('global', 'default', 'MISTRAL_API_KEY')) {
    const env = getAgentEnv('__none__');
    if (env.MISTRAL_API_KEY) return { key: env.MISTRAL_API_KEY, source: 'vault' };
  }
  // Otherwise reuse the Mistral credential the user already connected in OpenCode.
  try {
    const key = await opencode.getMistralApiKey(false);
    if (key) return { key, source: 'opencode' };
  } catch {}
  return { key: '', source: 'none' };
}

export async function transcriptionStatus(agentId?: string): Promise<Record<string, any>> {
  const info = await resolveMistralKey(agentId);
  return {
    provider: 'mistral',
    configured: !!info.key,
    source: info.source,
    defaultModel: CONFIG.transcriptionModel,
    models: TRANSCRIPTION_MODELS,
    streaming: true,
    endpoint: '/v1/audio/transcriptions',
    maxAudioBytes: CONFIG.maxAudioBytes,
    formats: ['mp3', 'wav', 'm4a', 'flac', 'ogg', 'webm', 'mp4'],
  };
}

export interface TranscriptionInput {
  file: Buffer;
  filename: string;
  mimeType: string;
  model?: string;
  language?: string;
  diarize?: boolean;
  contextBias?: string[];
  timestampGranularities?: Array<'segment' | 'word'>;
  temperature?: number;
  stream?: boolean;
  agentId?: string;
  /** Aborts the upstream Mistral request (client disconnected). */
  signal?: AbortSignal;
}

function buildForm(input: TranscriptionInput, model: string, stream: boolean): FormData {
  const fd = new FormData();
  const blob = new Blob([new Uint8Array(input.file)], { type: input.mimeType || 'application/octet-stream' });
  fd.append('file', blob, input.filename || 'audio.webm');
  fd.append('model', model);
  if (input.language) fd.append('language', input.language);
  if (input.diarize !== undefined) fd.append('diarize', input.diarize ? 'true' : 'false');
  if (input.temperature !== undefined && Number.isFinite(input.temperature)) fd.append('temperature', String(input.temperature));
  for (const term of input.contextBias || []) {
    if (typeof term === 'string' && term.trim()) fd.append('context_bias', term.trim());
  }
  for (const g of input.timestampGranularities || []) {
    if (g === 'segment' || g === 'word') fd.append('timestamp_granularities', g);
  }
  if (stream) fd.append('stream', 'true');
  return fd;
}

function mistralErrorText(status: number, body: string): string {
  try {
    const j = JSON.parse(body);
    const msg = j?.message || j?.error?.message || j?.detail;
    if (typeof msg === 'string' && msg) return msg;
    if (Array.isArray(j?.detail) && j.detail[0]?.msg) return String(j.detail[0].msg);
  } catch {}
  return body.slice(0, 300) || `HTTP ${status}`;
}

async function callMistral(input: TranscriptionInput, stream: boolean): Promise<{ res: Response; keyInfo: MistralKeyInfo; model: string }> {
  if (!input.file || input.file.length === 0) throw new HttpError(400, 'audio file is required (field "file")', 'missing_audio');
  if (input.file.length > CONFIG.maxAudioBytes) {
    throw new HttpError(413, `audio file too large (max ${Math.round(CONFIG.maxAudioBytes / (1024 * 1024))} MB)`, 'audio_too_large');
  }
  const model = (input.model || CONFIG.transcriptionModel).trim();
  let info = await resolveMistralKey(input.agentId);
  if (!info.key) {
    throw new HttpError(
      503,
      'Mistral transcription is not configured: connect a Mistral key in OpenCode, set MISTRAL_API_KEY, or add the MISTRAL_API_KEY secret.',
      'transcription_not_configured',
    );
  }
  const doFetch = async (key: string): Promise<Response> => {
    const fd = buildForm(input, model, stream);
    const timeout = AbortSignal.timeout(CONFIG.transcriptionTimeoutMs);
    return fetch(`${CONFIG.mistralBaseUrl}/v1/audio/transcriptions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        accept: stream ? 'text/event-stream' : 'application/json',
      },
      body: fd,
      signal: input.signal ? AbortSignal.any([timeout, input.signal]) : timeout,
    });
  };
  let res: Response;
  try {
    res = await doFetch(info.key);
  } catch (err) {
    throw new HttpError(502, `Mistral transcription request failed: ${errorMessage(err)}`, 'mistral_unreachable');
  }
  if (res.status === 401 && info.source === 'opencode') {
    // Key in OpenCode may have been rotated: refresh once.
    try {
      await res.body?.cancel();
    } catch {}
    const fresh = await opencode.getMistralApiKey(true);
    if (fresh && fresh !== info.key) {
      info = { key: fresh, source: 'opencode' };
      try {
        res = await doFetch(info.key);
      } catch (err) {
        throw new HttpError(502, `Mistral transcription request failed: ${errorMessage(err)}`, 'mistral_unreachable');
      }
    }
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const status = res.status === 401 || res.status === 403 ? 502 : res.status === 429 ? 429 : res.status >= 500 ? 502 : res.status;
    throw new HttpError(status, `Mistral transcription error (${res.status}): ${mistralErrorText(res.status, text)}`, 'mistral_error');
  }
  return { res, keyInfo: info, model };
}

/** Transcribe an audio file (non-streaming) via Mistral Voxtral. */
export async function transcribeAudio(input: TranscriptionInput): Promise<Record<string, any>> {
  const started = Date.now();
  const { res, model } = await callMistral(input, false);
  let data: any;
  try {
    data = await res.json();
  } catch (err) {
    throw new HttpError(502, `Invalid response from Mistral: ${errorMessage(err)}`, 'mistral_bad_response');
  }
  return {
    provider: 'mistral',
    model: data?.model || model,
    text: typeof data?.text === 'string' ? data.text : '',
    language: data?.language ?? null,
    segments: Array.isArray(data?.segments) ? data.segments : [],
    usage: data?.usage ?? null,
    finishReason: data?.finish_reason ?? null,
    durationMs: Date.now() - started,
  };
}

/**
 * Start a streaming transcription on Mistral (SSE: transcription.text.delta / transcription.done).
 * Returns the upstream Response whose body is a stream of normalized frames.
 */
export async function startStreamingTranscription(input: TranscriptionInput): Promise<{ res: Response; model: string }> {
  const { res, model } = await callMistral(input, true);
  return { res, model };
}
