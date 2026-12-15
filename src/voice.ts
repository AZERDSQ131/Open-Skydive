// Live voice loop: microphone → Mistral realtime transcription (Voxtral) → final transcript → Mistral agent.
// Also exports RealtimeTranscriber for streaming PCM into Mistral's realtime WebSocket.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { CONFIG } from './config.ts';
import { dbGet } from './db.ts';
import { publishGlobal } from './events.ts';
import { findAgentRow, createAgent } from './agents.ts';
import { createThread } from './threads.ts';
import { cancelQueuedRuns, getActiveRunForThread, interruptThread, registerRunHook, submitUserMessage } from './turns.ts';
import { resolveMistralKey } from './mistral_api.ts';
import { WsClient } from './ws.ts';
import { errorMessage, newId, now, sleep } from './util.ts';

const VOICE_AGENT_SOUL = `# Role
You are Skydive, an always-on computer-use copilot. The user talks to you (by voice or text) and you operate their computer to get things done.

# Voice
- The user talks to you by voice, but your replies are shown as TEXT only: Skydive does not speak aloud (no text-to-speech). Keep replies short and readable on screen, 1–2 sentences, in the user's language.
- Lead with the outcome ("C'est fait : …") or what you need ("Il me faut ton mot de passe…").
- Do not narrate every click; act, verify, then report.

# Priorities
- Default to computer-use: look at the screen, then click/type/scroll/drag until the goal is achieved.
- Use shell commands when they are clearly more reliable (files, scripts, tools), and the GUI for apps, websites and settings.
- Verify the result on screen before saying it is done.
- If something irreversible or ambiguous comes up (payment, sending a message to someone, deleting data), confirm briefly first when the user's intent is not explicit.
- Remember durable preferences in .memory/.
`;

const WS_READY_TIMEOUT_MS = 10000;

export interface TranscriberOptions {
  model?: string;
  language?: string;
  contextBias?: string[];
  sampleRate?: number;
  targetDelayMs?: number;
  turnFlushMs?: number;
  onDelta?: (delta: string, fullTurn: string) => void;
  onTurnEnd?: (text: string) => void;
  onDone?: (fullText: string) => void;
  onError?: (error: string) => void;
  onClose?: (info: { code?: number; reason?: string }) => void;
}

/** One Mistral realtime transcription session (WebSocket) with turn detection. */
export class RealtimeTranscriber {
  private ws: WsClient | null = null;
  private ready = false;
  private closing = false;
  private turnText = '';
  private allText = '';
  private flushTimer: NodeJS.Timeout | null = null;
  private pendingAudio: Buffer[] = [];
  private pendingBytes = 0;
  private opts: TranscriberOptions;
  private connectResolve: (() => void) | null = null;
  private connectReject: ((err: Error) => void) | null = null;
  private connectTimer: NodeJS.Timeout | null = null;
  model: string;
  sessionModel = '';
  private finishCalled = false;

  constructor(opts: TranscriberOptions = {}) {
    this.opts = opts;
    this.model = opts.model || CONFIG.realtimeModel;
  }

  get isReady(): boolean {
    return this.ready && !this.closing;
  }

  get partial(): string {
    return this.turnText;
  }

  connect(apiKey: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.connectResolve = resolve;
      this.connectReject = reject;
      const wsUrl = `${CONFIG.mistralBaseUrl.replace(/^http/, 'ws')}/v1/audio/transcriptions/realtime?model=${encodeURIComponent(this.model)}`;
      this.connectTimer = setTimeout(() => {
        if (!this.ready) {
          this.failConnect(new Error('Mistral realtime transcription connection timeout'));
          try {
            this.ws?.close();
          } catch {}
        }
      }, WS_READY_TIMEOUT_MS);
      this.connectTimer.unref?.();
      try {
        this.ws = new WsClient(wsUrl, { headers: { Authorization: `Bearer ${apiKey}` }, timeoutMs: WS_READY_TIMEOUT_MS });
      } catch (err) {
        this.failConnect(err as Error);
        return;
      }
      this.ws.on('open', () => {});
      this.ws.on('error', (err: any) => {
        const msg = errorMessage(err);
        if (!this.ready) this.failConnect(new Error(msg));
        else if (!this.closing) this.opts.onError?.(msg);
      });
      this.ws.on('close', (code: number, reason: string) => {
        if (this.connectTimer) clearTimeout(this.connectTimer);
        const wasReady = this.ready;
        this.ready = false;
        if (!wasReady) this.failConnect(new Error(`realtime socket closed (${code}${reason ? ` ${reason}` : ''})`));
        else if (!this.closing) {
          this.opts.onError?.(`realtime transcription disconnected (${code}${reason ? ` ${reason}` : ''})`);
          this.opts.onClose?.({ code, reason });
        }
        void this;
      });
      this.ws.on('message', (raw: string) => this.handleMessage(raw));
    });
  }

  private failConnect(err: Error): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    const rej = this.connectReject;
    this.connectResolve = null;
    this.connectReject = null;
    rej?.(err);
  }

  private handleMessage(raw: string): void {
    let ev: any;
    try {
      ev = JSON.parse(raw);
    } catch {
      return;
    }
    const type = String(ev?.type || '');
    switch (type) {
      case 'session.created': {
        const session: Record<string, any> = {
          audio_format: { encoding: 'pcm_s16le', sample_rate: this.opts.sampleRate || CONFIG.voiceSampleRate },
          target_streaming_delay_ms: this.opts.targetDelayMs ?? CONFIG.voiceDelayMs,
          turn_detection: {},
        };
        if (this.opts.language) session.language = this.opts.language;
        if (this.opts.contextBias && this.opts.contextBias.length) session.context_bias = this.opts.contextBias;
        this.ws?.sendJson({ type: 'session.update', session });
        break;
      }
      case 'session.updated': {
        this.ready = true;
        this.sessionModel = String(ev.session?.model || this.model);
        if (this.connectTimer) clearTimeout(this.connectTimer);
        const res = this.connectResolve;
        this.connectResolve = null;
        this.connectReject = null;
        res?.();
        // Flush audio captured while connecting.
        const queued = this.pendingAudio;
        this.pendingAudio = [];
        this.pendingBytes = 0;
        for (const chunk of queued) this.sendAudio(chunk);
        break;
      }
      case 'transcription.text.delta': {
        const text = typeof ev.text === 'string' ? ev.text : '';
        if (!text) break;
        this.turnText += text;
        this.allText += text;
        this.opts.onDelta?.(text, this.turnText);
        break;
      }
      case 'turn.start': {
        // A new turn started: if a previous turn was waiting to flush, finalize it now.
        if (this.flushTimer) {
          clearTimeout(this.flushTimer);
          this.flushTimer = null;
          this.finalizeTurn();
        }
        break;
      }
      case 'turn.end': {
        // Trailing text can still arrive within the streaming delay: wait before finalizing.
        if (this.flushTimer) clearTimeout(this.flushTimer);
        const delay = Math.max(150, this.opts.turnFlushMs ?? CONFIG.voiceTurnFlushMs);
        this.flushTimer = setTimeout(() => {
          this.flushTimer = null;
          this.finalizeTurn();
        }, delay);
        this.flushTimer.unref?.();
        break;
      }
      case 'transcription.done': {
        if (this.flushTimer) {
          clearTimeout(this.flushTimer);
          this.flushTimer = null;
        }
        if (typeof ev.text === 'string' && ev.text && !this.allText) this.allText = ev.text;
        this.finalizeTurn();
        if (!this.finishCalled) {
          this.finishCalled = true;
          this.opts.onDone?.(this.allText);
        }
        break;
      }
      case 'error': {
        const msg = String(ev?.error?.message || JSON.stringify(ev?.error || ev));
        if (!this.ready) this.failConnect(new Error(msg));
        else this.opts.onError?.(msg);
        break;
      }
      default:
        break;
    }
  }

  private finalizeTurn(): void {
    const text = this.turnText.trim();
    this.turnText = '';
    if (!text) return;
    if (!/[\p{L}\p{N}]/u.test(text)) return; // ignore pure punctuation / noise
    this.opts.onTurnEnd?.(text);
  }

  /** Append raw PCM s16le mono audio (any length; split into 100 ms frames). */
  sendAudio(pcm: Buffer): void {
    if (this.closing || !pcm || !pcm.length) return;
    if (!this.ready || !this.ws) {
      if (this.pendingBytes < 2 * 1024 * 1024) {
        this.pendingAudio.push(Buffer.from(pcm));
        this.pendingBytes += pcm.length;
      }
      return;
    }
    const rate = this.opts.sampleRate || CONFIG.voiceSampleRate;
    const chunkBytes = Math.max(320, Math.floor((rate / 10) * 2)); // 100 ms of 16-bit mono
    for (let off = 0; off < pcm.length; off += chunkBytes) {
      const part = pcm.subarray(off, Math.min(pcm.length, off + chunkBytes));
      this.ws.sendJson({ type: 'input_audio.append', audio: part.toString('base64') });
    }
  }

  flush(): void {
    if (this.ws && this.ready) this.ws.sendJson({ type: 'input_audio.flush' });
  }

  endAudio(): void {
    if (this.ws && this.ready) this.ws.sendJson({ type: 'input_audio.end' });
  }

  close(): void {
    if (this.closing) return;
    this.closing = true;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    const rej = this.connectReject;
    this.connectReject = null;
    this.connectResolve = null;
    rej?.(new Error('transcriber closed'));
    try {
      this.ws?.close(1000);
    } catch {}
    this.ready = false;
  }
}

export type VoiceState = 'idle' | 'connecting' | 'listening' | 'thinking' | 'paused' | 'error';

const PCM_CHUNK = 3200; // 100 ms @ 16 kHz mono s16le

class VoiceService {
  private wanted = false;
  private paused = false;
  private state: VoiceState = 'idle';
  private error = '';
  private transcriber: RealtimeTranscriber | null = null;
  private mic: ChildProcess | null = null;
  private micBuffer: Buffer = Buffer.alloc(0);
  private micKind = '';
  private backoffMs = 500;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private language = CONFIG.voiceLanguage;
  private micDevice = CONFIG.voiceMicDevice;
  private agentId = '';
  private threadId = '';
  private partial = '';
  private lastFinal: Record<string, any> | null = null;
  private pendingRuns = 0;
  private activeRunId: string | null = null;
  private controlEpoch = 0;
  private dispatchChain: Promise<void> = Promise.resolve();
  private startedAt: number | null = null;
  private sessionModel = '';
  private connecting = false;

  constructor() {
    this.language = CONFIG.voiceLanguage || '';
  }

  status(): Record<string, any> {
    const key = resolveMistralKey(this.agentId || undefined);
    return {
      state: this.state,
      enabled: this.wanted,
      paused: this.paused,
      listening: this.state === 'listening',
      partial: this.partial,
      lastFinal: this.lastFinal,
      threadId: this.threadId || null,
      agentId: this.agentId || null,
      mic: { active: !!this.mic, source: this.micKind || null, device: this.micDevice || null },
      transcription: {
        provider: 'mistral',
        model: this.sessionModel || CONFIG.realtimeModel,
        connected: !!this.transcriber?.isReady,
        language: this.language || null,
        keyConfigured: !!key.key,
        keySource: key.source,
      },
      lastResult: this.lastFinal,
      error: this.error || null,
      pendingRuns: this.pendingRuns,
      activeRunId: this.activeRunId,
      startedAt: this.startedAt,
      config: {
        autostart: CONFIG.voiceAutostart,
        delayMs: CONFIG.voiceDelayMs,
        turnFlushMs: CONFIG.voiceTurnFlushMs,
        sampleRate: CONFIG.voiceSampleRate,
      },
    };
  }

  private setState(state: VoiceState, extra: Record<string, unknown> = {}): void {
    this.state = state;
    publishGlobal('voice.state', {
      state,
      threadId: this.threadId || null,
      agentId: this.agentId || null,
      partial: this.partial,
      error: this.error || null,
      ...extra,
    });
  }

  private async ensureTarget(): Promise<void> {
    if (!this.agentId) {
      let agent = null;
      if (CONFIG.voiceAgent) {
        agent = findAgentRow(CONFIG.voiceAgent);
        if (!agent) throw new Error(`Voice agent "${CONFIG.voiceAgent}" not found`);
      } else {
        agent = findAgentRow('skydive');
        if (!agent) {
          await createAgent({
            name: 'Skydive',
            handle: 'skydive',
            purpose: 'Always-on computer-use copilot: listens to voice commands and operates the computer.',
            avatar: '🛰️',
            harness: 'mistral',
            model: CONFIG.mistralModel,
            soul: VOICE_AGENT_SOUL,
            settings: { autoApprove: true, voice: true },
          });
          agent = findAgentRow('skydive');
        }
      }
      if (!agent) throw new Error('failed to resolve the voice agent');
      this.agentId = agent.id;
    }
    if (!this.threadId) {
      if (CONFIG.voiceThread) {
        const row = dbGet<{ id: string; agent_id: string }>('SELECT id, agent_id FROM threads WHERE id = ?', CONFIG.voiceThread);
        if (row && row.agent_id === this.agentId) this.threadId = row.id;
      }
      if (!this.threadId) {
        const existing = dbGet<{ id: string }>("SELECT id FROM threads WHERE agent_id = ? AND kind = 'voice' AND archived = 0 ORDER BY created_at DESC LIMIT 1", this.agentId);
        if (existing) this.threadId = existing.id;
        else {
          const t = createThread({ agentId: this.agentId, title: 'Voice', kind: 'voice', channel: 'voice' });
          this.threadId = String(t.id);
        }
      }
    }
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (!this.wanted || this.paused || this.reconnectTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 8000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.wanted && !this.paused) void this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private stopMic(): void {
    const child = this.mic;
    this.mic = null; // detach first so the exit handler treats it as an intentional stop
    if (child) {
      try {
        child.kill('SIGTERM');
      } catch {}
    }
    this.micBuffer = Buffer.alloc(0);
  }

  private teardown(): void {
    this.clearReconnect();
    this.stopMic();
    const old = this.transcriber;
    this.transcriber = null;
    if (old) {
      try {
        old.close();
      } catch {}
    }
  }

  private startMic(transcriber: RealtimeTranscriber): void {
    // Choose a capture command producing raw PCM s16le mono at CONFIG.voiceSampleRate on stdout.
    const rate = CONFIG.voiceSampleRate;
    let cmd: string;
    let args: string[];
    let kind: string;
    if (CONFIG.voiceMicCommand) {
      cmd = '/bin/bash';
      args = ['-lc', CONFIG.voiceMicCommand];
      kind = 'custom';
    } else if (existsSync('/usr/bin/parec') || existsSync('/bin/parec')) {
      cmd = 'parec';
      args = ['--format=s16le', `--rate=${rate}`, '--channels=1', '--latency-msec=40'];
      if (this.micDevice) args.push(`--device=${this.micDevice}`);
      kind = 'parec';
    } else if (existsSync('/usr/bin/arecord') || existsSync('/bin/arecord')) {
      cmd = 'arecord';
      args = ['-q', '-f', 'S16_LE', '-r', String(rate), '-c', '1', '-t', 'raw'];
      if (this.micDevice) args.push('-D', this.micDevice);
      kind = 'arecord';
    } else {
      throw new Error('No microphone capture tool found (install pulseaudio-utils/parec or alsa-utils/arecord, or set OPEN_SKYDIVE_MIC_CMD).');
    }
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    this.mic = child;
    this.micKind = kind;
    child.on('error', (err) => {
      if (this.mic === child) this.mic = null;
      this.error = `microphone capture failed (${cmd}): ${errorMessage(err)}`;
      publishGlobal('voice.error', { error: this.error });
      this.setState('error');
      this.scheduleReconnect();
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      this.micBuffer = this.micBuffer.length ? Buffer.concat([this.micBuffer, chunk]) : chunk;
      while (this.micBuffer.length >= PCM_CHUNK) {
        const part = this.micBuffer.subarray(0, PCM_CHUNK);
        this.micBuffer = this.micBuffer.subarray(PCM_CHUNK);
        transcriber.sendAudio(part);
      }
    });
    let micErr = '';
    child.stderr?.on('data', (d) => {
      micErr = (micErr + d.toString()).slice(-500);
    });
    child.on('exit', (code, signal) => {
      // Ignore exits of captures we replaced/killed ourselves (voice switch, pause, reconnect).
      if (this.mic !== child) return;
      this.mic = null;
      if (this.wanted && !this.paused) {
        this.error = `microphone capture stopped (code ${code ?? signal})${micErr ? `: ${micErr.trim().slice(-200)}` : ''}`;
        publishGlobal('voice.error', { error: this.error });
        this.setState('error');
        this.scheduleReconnect();
      }
    });
  }

  private async connect(): Promise<void> {
    if (!this.wanted || this.paused || this.connecting) return;
    this.connecting = true;
    this.clearReconnect();
    this.stopMic();
    const previousTranscriber = this.transcriber;
    this.transcriber = null;
    if (previousTranscriber) {
      try {
        previousTranscriber.close();
      } catch {}
    }
    try {
      await this.ensureTarget();
      const key = resolveMistralKey(this.agentId);
      if (!key.key) {
        this.error = 'Mistral API key is not configured: add MISTRAL_API_KEY (env or ~/.open-skydive/.env) or PUT /v1/secrets/MISTRAL_API_KEY.';
        this.setState('error');
        publishGlobal('voice.error', { error: this.error });
        return;
      }
      this.error = '';
      this.setState('connecting');
      const contextBias = CONFIG.voiceContextBias ? CONFIG.voiceContextBias.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
      const transcriber = new RealtimeTranscriber({
        language: this.language || undefined,
        contextBias,
        onDelta: (delta, full) => {
          this.partial = full;
          publishGlobal('voice.transcript.delta', { delta, text: full, threadId: this.threadId, ts: now() });
        },
        onTurnEnd: (text) => {
          this.partial = '';
          this.lastFinal = { text, ts: now(), threadId: this.threadId };
          publishGlobal('voice.transcript.final', { text, threadId: this.threadId, agentId: this.agentId, ts: now() });
          // Enter "thinking" before submitting so status polls cannot flash "listening" (and clear
          // the transcript in the HUD) while the utterance is being queued.
          if (this.wanted && !this.paused) this.setState('thinking');
          void this.enqueueDispatch(text);
        },
        onError: (err) => {
          this.error = err;
          publishGlobal('voice.error', { error: err });
        },
        onClose: () => {
          if (this.transcriber !== transcriber) return; // intentional close (switch/pause/reconnect)
          if (this.wanted && !this.paused) {
            this.stopMic();
            this.transcriber = null;
            this.setState('connecting');
            this.scheduleReconnect();
          }
        },
      });
      this.transcriber = transcriber;
      await transcriber.connect(key.key);
      if (!this.wanted || this.paused || this.transcriber !== transcriber) {
        try {
          transcriber.close();
        } catch {}
        return;
      }
      this.sessionModel = transcriber.sessionModel || CONFIG.realtimeModel;
      this.startMic(transcriber);
      this.backoffMs = 500;
      this.error = '';
      this.startedAt = this.startedAt || now();
      this.setState('listening', { model: this.sessionModel });
    } catch (err) {
      this.error = `voice setup failed: ${errorMessage(err)}`;
      publishGlobal('voice.error', { error: this.error });
      if (this.transcriber) {
        try {
          this.transcriber.close();
        } catch {}
        this.transcriber = null;
      }
      this.stopMic();
      this.setState('error');
      this.scheduleReconnect();
    } finally {
      this.connecting = false;
    }
  }

  async start(opts: { language?: string; agentId?: string; threadId?: string; device?: string } = {}): Promise<Record<string, any>> {
    if (opts.language !== undefined) this.language = opts.language;
    if (opts.device !== undefined) this.micDevice = String(opts.device || '');
    if (opts.agentId) {
      const a = findAgentRow(opts.agentId);
      if (!a) throw new Error(`agent not found: ${opts.agentId}`);
      this.agentId = a.id;
    }
    if (opts.threadId) this.threadId = opts.threadId;
    this.wanted = true;
    this.paused = false;
    this.startedAt = this.startedAt || now();
    await this.connect();
    return this.status();
  }

  /** Stop the agent work started by voice (active run + queued utterances). */
  private async stopAgentWork(reason: string): Promise<void> {
    if (!this.threadId) return;
    const threadId = this.threadId;
    try {
      cancelQueuedRuns(threadId, reason);
    } catch {}
    try {
      await interruptThread(threadId);
    } catch {}
  }

  async stop(): Promise<Record<string, any>> {
    this.controlEpoch++;
    this.wanted = false;
    this.paused = false;
    this.teardown();
    this.partial = '';
    this.stopMic();
    this.setState('idle');
    await this.stopAgentWork('Cancelled because voice was stopped');
    return this.status();
  }

  async pause(): Promise<Record<string, any>> {
    if (!this.wanted) return this.status();
    this.controlEpoch++;
    // Mark paused first so run completion hooks do not flip the state back to listening.
    this.paused = true;
    this.teardown();
    this.partial = '';
    this.stopMic();
    this.setState('paused');
    await this.stopAgentWork('Cancelled because voice was paused');
    return this.status();
  }

  async resume(): Promise<Record<string, any>> {
    if (!this.wanted) return this.start();
    this.paused = false;
    await this.connect();
    return this.status();
  }

  async restart(opts: { language?: string; agentId?: string; threadId?: string; device?: string } = {}): Promise<Record<string, any>> {
    this.controlEpoch++;
    this.teardown();
    this.wanted = false;
    this.paused = false;
    return this.start(opts);
  }

  private enqueueDispatch(text: string, opts: { allowWhenIdle?: boolean } = {}): Promise<void> {
    const prev = this.dispatchChain.catch(() => {});
    this.dispatchChain = prev.then(() => this.dispatch(text, opts));
    return this.dispatchChain;
  }

  private async dispatch(text: string, opts: { allowWhenIdle?: boolean } = {}): Promise<void> {
    if (this.paused) return;
    if (!opts.allowWhenIdle && !this.wanted) return;
    const epoch = this.controlEpoch;
    try {
      await this.ensureTarget();
      if (this.paused || this.controlEpoch !== epoch || (!opts.allowWhenIdle && !this.wanted)) return;
      const threadId = this.threadId;
      // Count the new command before preempting so the old run's completion hook cannot flip the
      // loop back to "listening" during the handoff.
      this.pendingRuns++;
      // Voice is latest-command-wins: a new utterance preempts the task in progress instead of
      // making the user wait behind it. Chat messages still queue normally.
      try {
        cancelQueuedRuns(threadId, 'Superseded by a new voice command');
      } catch {}
      try {
        if (getActiveRunForThread(threadId)) await interruptThread(threadId);
      } catch {}
      if (this.paused || this.controlEpoch !== epoch) {
        this.pendingRuns = Math.max(0, this.pendingRuns - 1);
        return;
      }
      const result = await submitUserMessage(threadId, {
        text,
        source: 'voice',
        metadata: { voice: true },
      });
      // A pause/stop may have raced with submission: cancel the freshly created run instead of
      // letting the agent keep operating the computer after the user paused.
      if (this.paused || this.controlEpoch !== epoch) {
        try {
          cancelQueuedRuns(threadId, 'Cancelled because voice was paused');
          await interruptThread(threadId);
        } catch {}
        this.pendingRuns = Math.max(0, this.pendingRuns - 1);
        return;
      }
      this.activeRunId = result.runId;
      if (this.lastFinal) this.lastFinal = { ...this.lastFinal, runId: result.runId };
      publishGlobal('voice.command', { text, threadId, agentId: this.agentId, runId: result.runId, queued: result.queued, ts: now() });
      if (this.wanted && !this.paused) this.setState('thinking', { runId: result.runId });
      registerRunHook(result.runId, (outcome) => {
        this.pendingRuns = Math.max(0, this.pendingRuns - 1);
        const replyText = outcome.message?.text || '';
        publishGlobal('voice.result', {
          runId: outcome.runId,
          threadId,
          status: outcome.status,
          text: replyText,
          error: outcome.error || null,
          ts: now(),
        });
        if (outcome.runId === this.activeRunId) this.activeRunId = null;
        if (this.pendingRuns === 0 && !getActiveRunForThread(threadId)) {
          if (this.wanted && !this.paused) this.setState('listening');
          else if (!this.wanted) this.setState('idle');
        }
      });
    } catch (err) {
      this.pendingRuns = Math.max(0, this.pendingRuns - 1);
      const msg = `could not send voice command to the agent: ${errorMessage(err)}`;
      this.error = msg;
      publishGlobal('voice.error', { error: msg });
      if (this.state === 'connecting' || this.state === 'thinking') {
        if (this.wanted && !this.paused) this.setState('listening');
      }
    }
  }

  /** Manually inject a final transcript / typed command into the voice pipeline (bypasses the mic). */
  async say(text: string): Promise<Record<string, any>> {
    const clean = String(text || '').trim();
    if (!clean) throw new Error('text is required');
    await this.ensureTarget();
    this.lastFinal = { text: clean, ts: now(), threadId: this.threadId };
    publishGlobal('voice.transcript.final', { text: clean, threadId: this.threadId, agentId: this.agentId, ts: now(), manual: true });
    await this.enqueueDispatch(clean, { allowWhenIdle: true });
    return this.status();
  }

  /** Called on server boot. Respects OPEN_SKYDIVE_VOICE_AUTOSTART. */
  async autostart(): Promise<void> {
    if (!CONFIG.voiceAutostart) return;
    try {
      await this.start();
    } catch (err) {
      this.error = errorMessage(err);
      this.setState('error');
    }
  }
}

export const voice = new VoiceService();
