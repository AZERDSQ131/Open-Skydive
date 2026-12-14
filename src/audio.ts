import { CONFIG } from './config.ts';
import { resolveMistralKey } from './mistral_api.ts';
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

export const REALTIME_MODELS = [
  {
    id: 'voxtral-mini-transcribe-realtime-3',
    name: 'Voxtral Mini Transcribe Realtime 3',
    hint: 'Live microphone transcription with turn detection (default)',
  },
  {
    id: 'voxtral-mini-transcribe-realtime-2602',
    name: 'Voxtral Mini Transcribe Realtime 2',
    hint: 'Previous realtime generation',
  },
];

export async function transcriptionStatus(agentId?: string): Promise<Record<string, any>> {
  const info = resolveMistralKey(agentId);
  return {
    provider: 'mistral',
    configured: !!info.key,
    source: info.source,
    defaultModel: CONFIG.transcriptionModel,
    realtimeModel: CONFIG.realtimeModel,
    models: TRANSCRIPTION_MODELS,
    realtimeModels: REALTIME_MODELS,
    streaming: true,
    realtime: true,
    endpoint: '/v1/audio/transcriptions',
    liveEndpoint: '/v1/voice',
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

async function callMistral(input: TranscriptionInput, stream: boolean): Promise<{ res: Response; model: string }> {
  if (!input.file || input.file.length === 0) throw new HttpError(400, 'audio file is required (field "file")', 'missing_audio');
  if (input.file.length > CONFIG.maxAudioBytes) {
    throw new HttpError(413, `audio file too large (max ${Math.round(CONFIG.maxAudioBytes / (1024 * 1024))} MB)`, 'audio_too_large');
  }
  const model = (input.model || CONFIG.transcriptionModel).trim();
  const info = resolveMistralKey(input.agentId);
  if (!info.key) {
    throw new HttpError(
      503,
      'Mistral transcription is not configured: set MISTRAL_API_KEY or store it in the Open-Skydive vault (PUT /v1/secrets/MISTRAL_API_KEY).',
      'transcription_not_configured',
    );
  }
  const fd = buildForm(input, model, stream);
  const timeout = AbortSignal.timeout(CONFIG.transcriptionTimeoutMs);
  let res: Response;
  try {
    res = await fetch(`${CONFIG.mistralBaseUrl}/v1/audio/transcriptions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${info.key}`,
        accept: stream ? 'text/event-stream' : 'application/json',
      },
      body: fd,
      signal: input.signal ? AbortSignal.any([timeout, input.signal]) : timeout,
    });
  } catch (err) {
    throw new HttpError(502, `Mistral transcription request failed: ${errorMessage(err)}`, 'mistral_unreachable');
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const status = res.status === 401 || res.status === 403 ? 502 : res.status === 429 ? 429 : res.status >= 500 ? 502 : res.status;
    throw new HttpError(status, `Mistral transcription error (${res.status}): ${mistralErrorText(res.status, text)}`, 'mistral_error');
  }
  return { res, model };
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

/** Start a streaming transcription on Mistral (SSE: transcription.text.delta / transcription.done). */
export async function startStreamingTranscription(input: TranscriptionInput): Promise<{ res: Response; model: string }> {
  const { res, model } = await callMistral(input, true);
  return { res, model };
}
