import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { CONFIG } from '../config.ts';
import { errorMessage, now, sanitizeOutput, sleep } from '../util.ts';
import { HarnessError, HarnessInterrupted } from './types.ts';
import type { HarnessAdapter, HarnessModel, HarnessProbe, InterruptInfo, PermissionReplyInfo, RunContext, ToolEndInfo } from './types.ts';

const execFileP = (cmd: string, args: string[], opts: any = {}) =>
  new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(cmd, args, { timeout: 3000, ...opts }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stdout: String(stdout || ''), stderr: String(stderr || '') }));
      else resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });

interface OpenCodeRunState {
  ctx: RunContext;
  sessionId: string;
  startedAt: number;
  resolve: () => void;
  reject: (err: Error) => void;
  settled: boolean;
  textLens: Map<string, number>;
  reasoningLens: Map<string, number>;
  toolNames: Map<string, string>;
  usage: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number; cost: number };
  textEmitted: boolean;
  sawExecutionStart: boolean;
  interruptTimer?: NodeJS.Timeout;
}

function contentToText(content: any): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content);
  const parts: string[] = [];
  for (const c of content) {
    if (!c) continue;
    if (typeof c === 'string') parts.push(c);
    else if (c.type === 'text' && typeof c.text === 'string') parts.push(c.text);
    else if (c.type === 'file') parts.push('[file]');
    else if (typeof c.text === 'string') parts.push(c.text);
  }
  return parts.join('\n');
}

function structuredError(err: any): string {
  if (!err) return 'OpenCode execution failed';
  if (typeof err === 'string') return err;
  if (typeof err.message === 'string') return err.message;
  if (err.data?.message) return String(err.data.message);
  try {
    return JSON.stringify(err).slice(0, 500);
  } catch {
    return String(err);
  }
}

export class OpenCodeAdapter implements HarnessAdapter {
  key = 'opencode';
  base = 'opencode';
  transport = 'http';

  private baseUrl = '';
  private authHeader = '';
  private version = '';
  private installed: boolean | null = null;
  private discovering: Promise<boolean> | null = null;
  private lastError = '';
  private managedChild: ChildProcess | null = null;
  private sseAbort: AbortController | null = null;
  private sseConnected = false;
  private wantSse = false;
  private sseLoopRunning = false;
  private backoffMs = 250;
  private runsBySession = new Map<string, OpenCodeRunState>();
  private modelsCache: { at: number; models: any[] } | null = null;
  private mistralKeyCache: { at: number; key: string } | null = null;

  /**
   * Reuse the Mistral API key already connected in OpenCode (active credential,
   * integrationID "mistral"). Cached briefly in memory; never logged or persisted here.
   */
  async getMistralApiKey(force = false): Promise<string> {
    if (!force && this.mistralKeyCache && now() - this.mistralKeyCache.at < 60_000) return this.mistralKeyCache.key;
    const ok = await this.ensureEndpoint(false);
    if (!ok) return '';
    try {
      const res = await this.request('GET', '/api/credential', undefined, undefined, 3000);
      const j: any = await res.json();
      const list: any[] = Array.isArray(j?.data) ? j.data : [];
      const cred = list.find(
        (c) => c && c.integrationID === 'mistral' && c.active === true && c.value?.type === 'key' && typeof c.value.key === 'string' && c.value.key,
      );
      const key = cred ? String(cred.value.key) : '';
      this.mistralKeyCache = { at: now(), key };
      return key;
    } catch {
      return '';
    }
  }

  // -------------------------------------------------------------------------
  // Discovery / lifecycle
  // -------------------------------------------------------------------------

  private servicePassword(): string {
    const candidates = [
      process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, 'opencode', 'service.json') : '',
      join(homedir(), '.config', 'opencode', 'service.json'),
    ].filter(Boolean);
    for (const p of candidates) {
      try {
        if (existsSync(p)) {
          const j = JSON.parse(readFileSync(p, 'utf8'));
          if (j && typeof j.password === 'string') return j.password;
        }
      } catch {}
    }
    return '';
  }

  private async serviceStatusUrl(): Promise<string> {
    try {
      const r = await execFileP('opencode', ['service', 'status']);
      const url = r.stdout.trim().split('\n').map((l) => l.trim()).find((l) => /^https?:\/\//.test(l));
      return url || '';
    } catch {
      return '';
    }
  }

  private authFor(password: string): string {
    return 'Basic ' + Buffer.from(`opencode:${password}`).toString('base64');
  }

  private async ping(baseUrl: string, authHeader: string, timeoutMs = 1500): Promise<any | null> {
    try {
      const res = await fetch(baseUrl.replace(/\/$/, '') + '/api/info', {
        headers: { authorization: authHeader },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  private async tryConfigure(baseUrl: string, password: string): Promise<boolean> {
    const url = baseUrl.replace(/\/$/, '');
    const auth = this.authFor(password);
    const info = await this.ping(url, auth);
    if (!info) return false;
    this.baseUrl = url;
    this.authHeader = auth;
    this.version = String(info.version || '');
    this.lastError = '';
    return true;
  }

  /** Resolve a live OpenCode server: explicit env → shared background service → managed child. */
  async ensureEndpoint(force = false): Promise<boolean> {
    if (!force && this.baseUrl && this.authHeader) {
      // Lightweight liveness check is skipped on the hot path; errors trigger force rediscovery.
      return true;
    }
    if (this.discovering) return this.discovering;
    this.discovering = (async () => {
      // 1. Explicit URL
      if (CONFIG.opencodeUrl) {
        const pw = CONFIG.opencodePassword || this.servicePassword();
        if (await this.tryConfigure(CONFIG.opencodeUrl, pw)) return true;
      }
      // 2. Shared background service
      try {
        const url = await this.serviceStatusUrl();
        const pw = this.servicePassword();
        if (url && pw && (await this.tryConfigure(url, pw))) return true;
      } catch {}
      // 3. Explicit password with service URL only
      if (CONFIG.opencodePassword) {
        const url = await this.serviceStatusUrl();
        if (url && (await this.tryConfigure(url, CONFIG.opencodePassword))) return true;
      }
      // 4. Managed child server
      if (CONFIG.opencodeSpawn) {
        const ok = await this.spawnManagedServer();
        if (ok) return true;
      }
      this.lastError = this.lastError || 'OpenCode server not reachable (is `opencode` installed and is the service running?)';
      return false;
    })();
    try {
      return await this.discovering;
    } finally {
      this.discovering = null;
    }
  }

  private freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
      const srv = createServer();
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        srv.close(() => resolve(port));
      });
    });
  }

  private async spawnManagedServer(): Promise<boolean> {
    if (this.managedChild && this.baseUrl) return true;
    let port: number;
    try {
      port = await this.freePort();
    } catch {
      return false;
    }
    return new Promise((resolve) => {
      let child: ChildProcess;
      try {
        child = spawn('opencode', ['serve', '--hostname', '127.0.0.1', '--port', String(port)], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env },
          detached: false,
        });
      } catch (err) {
        this.lastError = `failed to spawn opencode serve: ${errorMessage(err)}`;
        this.installed = false;
        resolve(false);
        return;
      }
      let settled = false;
      let out = '';
      const finish = async (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ok) {
          this.managedChild = child;
          child.on('exit', () => {
            if (this.managedChild === child) {
              this.managedChild = null;
              if (this.baseUrl === `http://127.0.0.1:${port}`) {
                this.baseUrl = '';
                this.authHeader = '';
              }
            }
          });
          resolve(true);
        } else {
          try {
            child.kill('SIGTERM');
          } catch {}
          resolve(false);
        }
      };
      const timer = setTimeout(() => finish(false), 12000);
      const onData = async (chunk: Buffer) => {
        out += chunk.toString('utf8');
        const urlM = /server listening on (https?:\/\/\S+)/.exec(out);
        const pwM = /server password (\S+)/.exec(out);
        if (urlM && pwM) {
          const ok = await this.tryConfigure(urlM[1].trim(), pwM[1].trim());
          finish(ok);
        }
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.on('error', (err: any) => {
        this.installed = err?.code === 'ENOENT' ? false : this.installed;
        this.lastError = `opencode serve: ${err?.message || String(err)}`;
        finish(false);
      });
      child.on('exit', (code) => {
        if (!settled) {
          this.lastError = `opencode serve exited early (code ${code})`;
          finish(false);
        }
      });
    });
  }

  private async checkInstalled(): Promise<boolean> {
    if (this.installed !== null) return this.installed;
    try {
      await execFileP('opencode', ['--version']);
      this.installed = true;
    } catch {
      this.installed = false;
    }
    return this.installed;
  }

  async init(): Promise<void> {
    const ok = await this.ensureEndpoint();
    if (ok) this.startSse();
  }

  async shutdown(): Promise<void> {
    this.wantSse = false;
    this.sseAbort?.abort();
    if (this.managedChild) {
      try {
        this.managedChild.kill('SIGTERM');
      } catch {}
      this.managedChild = null;
    }
  }

  async probe(): Promise<HarnessProbe> {
    const installed = await this.checkInstalled();
    let ready = await this.ensureEndpoint();
    if (!ready && this.baseUrl) ready = false;
    return {
      key: this.key,
      base: this.base,
      transport: this.transport,
      installed,
      ready,
      version: this.version || undefined,
      detail: ready ? `connected to ${this.baseUrl}${this.version ? ` (OpenCode ${this.version})` : ''}` : this.lastError || 'not connected',
      hint: ready ? undefined : 'Start OpenCode (`opencode serve`) or let the backend spawn a managed server (OPEN_SKYDIVE_OPENCODE_SPAWN=1).',
      loadsWorkspaceInstructions: true,
      capabilities: ['streaming', 'reasoning', 'tools', 'permissions', 'interrupt', 'sessions', 'models', 'skills', 'mcp', 'subagents'],
    };
  }

  // -------------------------------------------------------------------------
  // HTTP helpers
  // -------------------------------------------------------------------------

  private async request(method: string, path: string, body?: any, signal?: AbortSignal, timeoutMs = 15000): Promise<Response> {
    if (!this.baseUrl) {
      const ok = await this.ensureEndpoint(true);
      if (!ok) throw new HarnessError(this.lastError || 'OpenCode server not reachable', 'opencode_unreachable');
    }
    const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
    if (signal) signals.push(signal);
    let res: Response;
    try {
      res = await fetch(this.baseUrl + path, {
        method,
        headers: {
          authorization: this.authHeader,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.any(signals),
      });
    } catch (err: any) {
      // Connection failure: drop endpoint cache so the next attempt rediscovers.
      if (err?.name === 'TypeError' || err?.code === 'ECONNREFUSED') {
        this.baseUrl = '';
        this.authHeader = '';
        await this.ensureEndpoint(true);
        throw new HarnessError(`OpenCode request failed: ${errorMessage(err)}`, 'opencode_unreachable');
      }
      throw err;
    }
    if (!res.ok) {
      let text = '';
      try {
        text = await res.text();
      } catch {}
      throw new HarnessError(`OpenCode ${method} ${path} → ${res.status}: ${text.slice(0, 400)}`, `opencode_http_${res.status}`);
    }
    return res;
  }

  async listModels(): Promise<HarnessModel[]> {
    if (!(await this.ensureEndpoint())) return [];
    try {
      const res = await this.request('GET', '/api/model');
      const j: any = await res.json();
      this.modelsCache = { at: now(), models: j.data || [] };
      return this.mapModels(j.data || []);
    } catch {
      return [];
    }
  }

  private mapModels(rows: any[]): HarnessModel[] {
    const out: HarnessModel[] = [];
    for (const m of rows) {
      if (!m || !m.providerID || !m.id) continue;
      if (m.enabled === false) continue;
      const cost = Array.isArray(m.cost) ? m.cost[0] : m.cost;
      out.push({
        id: `${m.providerID}/${m.id}`,
        name: m.name || m.id,
        provider: m.providerID,
        contextWindow: m.limit?.context,
        cost: cost ? { input: cost.input, output: cost.output, cacheRead: cost.cache_read ?? cost.cacheRead } : undefined,
      });
    }
    return out;
  }

  private async resolveModelRef(model: string): Promise<{ providerID: string; id: string; variant?: string } | null> {
    const raw = (model || '').trim();
    if (!raw) return null;
    const [main, variant] = raw.split('#');
    const slash = main.indexOf('/');
    if (slash > 0) {
      const ref: any = { providerID: main.slice(0, slash), id: main.slice(slash + 1) };
      if (variant) ref.variant = variant;
      return ref;
    }
    // Bare model id: look it up in the cached catalog.
    try {
      if (!this.modelsCache || now() - this.modelsCache.at > 5 * 60_000) {
        const res = await this.request('GET', '/api/model');
        const j: any = await res.json();
        this.modelsCache = { at: now(), models: j.data || [] };
      }
      const hit = this.modelsCache.models.find((m) => m.id === main || m.modelID === main);
      if (hit) {
        const ref: any = { providerID: hit.providerID, id: hit.id };
        if (variant) ref.variant = variant;
        return ref;
      }
    } catch {}
    return null;
  }

  // -------------------------------------------------------------------------
  // SSE event stream (one multiplexed connection for every session/agent)
  // -------------------------------------------------------------------------

  private startSse(): void {
    if (this.sseLoopRunning) {
      this.wantSse = true;
      return;
    }
    this.wantSse = true;
    this.sseLoopRunning = true;
    void this.sseLoop().finally(() => {
      this.sseLoopRunning = false;
      this.sseConnected = false;
    });
  }

  private async sseLoop(): Promise<void> {
    while (this.wantSse) {
      if (!this.baseUrl) {
        const ok = await this.ensureEndpoint(true);
        if (!ok) {
          await sleep(Math.min(this.backoffMs, 3000));
          this.backoffMs = Math.min(this.backoffMs * 2, 5000);
          continue;
        }
      }
      const ac = new AbortController();
      this.sseAbort = ac;
      try {
        const res = await fetch(this.baseUrl + '/api/event', {
          headers: { authorization: this.authHeader, accept: 'text/event-stream' },
          signal: ac.signal,
        });
        if (!res.ok || !res.body) throw new Error(`event stream HTTP ${res.status}`);
        this.sseConnected = true;
        this.backoffMs = 250;
        if (this.runsBySession.size > 0) void this.reconcileActiveRuns();
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        while (this.wantSse) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const rawFrame = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            this.handleSseFrame(rawFrame);
          }
        }
      } catch (err) {
        if (this.wantSse) {
          // Server might have restarted on another endpoint.
          if (String((err as any)?.message || '').includes('HTTP 401')) {
            this.baseUrl = '';
            this.authHeader = '';
          }
        }
      } finally {
        this.sseConnected = false;
        this.sseAbort = null;
      }
      if (!this.wantSse) break;
      await sleep(this.backoffMs);
      this.backoffMs = Math.min(this.backoffMs * 2, 5000);
    }
  }

  private handleSseFrame(frame: string): void {
    let data = '';
    for (const line of frame.split('\n')) {
      if (line.startsWith('data:')) data += line.slice(5).trimStart();
      // ':' comment lines (heartbeats) are ignored
    }
    if (!data) return;
    let ev: any;
    try {
      ev = JSON.parse(data);
    } catch {
      return;
    }
    try {
      this.handleEvent(ev);
    } catch {}
  }

  private finishState(state: OpenCodeRunState, err?: Error): void {
    if (state.settled) return;
    state.settled = true;
    if (state.interruptTimer) clearTimeout(state.interruptTimer);
    if (err) state.reject(err);
    else state.resolve();
  }

  private finishBySession(sessionID: string, err?: Error): void {
    const st = this.runsBySession.get(sessionID);
    if (st) this.finishState(st, err);
  }

  private handleEvent(ev: any): void {
    const type = String(ev?.type || '');
    const d = ev?.data || {};
    const sessionID = d.sessionID;
    if (!sessionID) return;
    const state = this.runsBySession.get(sessionID);
    if (!state) return;
    const ctx = state.ctx;

    switch (type) {
      case 'session.execution.started':
        state.sawExecutionStart = true;
        ctx.ack();
        break;
      case 'session.step.started': {
        if (d.model && (d.model.providerID || d.model.id)) {
          const label = d.model ? `${d.model.providerID || ''}/${d.model.id || ''}`.replace(/^\//, '') : '';
          if (label) ctx.usage({}, label + (d.model.variant && d.model.variant !== 'default' ? `#${d.model.variant}` : '')) as any;
        }
        break;
      }
      case 'session.step.ended': {
        const tok = d.tokens || {};
        state.usage.input += Number(tok.input || 0);
        state.usage.output += Number(tok.output || 0);
        state.usage.reasoning += Number(tok.reasoning || 0);
        state.usage.cacheRead += Number(tok.cache?.read || 0);
        state.usage.cacheWrite += Number(tok.cache?.write || 0);
        state.usage.cost += Number(d.cost || 0);
        if (d.finish) ctx.finishReason = String(d.finish);
        ctx.usage({
          input: state.usage.input,
          output: state.usage.output,
          reasoning: state.usage.reasoning,
          cacheRead: state.usage.cacheRead,
          cacheWrite: state.usage.cacheWrite,
          cost: state.usage.cost,
        });
        break;
      }
      case 'session.text.delta':
      case 'session.text.started': {
        const block = `t${d.ordinal ?? 0}`;
        const delta = typeof d.delta === 'string' ? d.delta : '';
        if (delta) {
          state.textEmitted = true;
          state.textLens.set(block, (state.textLens.get(block) || 0) + delta.length);
          ctx.text(delta, block);
        }
        break;
      }
      case 'session.text.ended': {
        const block = `t${d.ordinal ?? 0}`;
        const full = typeof d.text === 'string' ? d.text : '';
        if (full && (state.textLens.get(block) || 0) === 0) {
          state.textEmitted = true;
          state.textLens.set(block, full.length);
          ctx.text(full, block);
        }
        ctx.endText(block);
        break;
      }
      case 'session.reasoning.delta':
      case 'session.reasoning.started': {
        const block = `r${d.ordinal ?? 0}`;
        const delta = typeof d.delta === 'string' ? d.delta : '';
        if (delta) {
          state.reasoningLens.set(block, (state.reasoningLens.get(block) || 0) + delta.length);
          ctx.reasoning(delta, block);
        }
        break;
      }
      case 'session.reasoning.ended': {
        const block = `r${d.ordinal ?? 0}`;
        const full = typeof d.text === 'string' ? d.text : '';
        if (full && (state.reasoningLens.get(block) || 0) === 0) {
          state.reasoningLens.set(block, full.length);
          ctx.reasoning(full, block);
        }
        ctx.endReasoning(block);
        break;
      }
      case 'session.tool.input.started': {
        if (d.id) {
          state.toolNames.set(String(d.id), String(d.name || 'tool'));
          ctx.toolStart(String(d.id), String(d.name || 'tool'));
        }
        break;
      }
      case 'session.tool.input.delta': {
        if (d.id && typeof d.delta === 'string') ctx.toolInput(String(d.id), d.delta);
        break;
      }
      case 'session.tool.input.ended': {
        if (d.id) ctx.toolInput(String(d.id), undefined, typeof d.text === 'string' ? d.text : '');
        break;
      }
      case 'session.tool.called': {
        if (d.id) {
          if (!state.toolNames.has(String(d.id))) {
            const name = String(d.name || d.tool || 'tool');
            state.toolNames.set(String(d.id), name);
            ctx.toolStart(String(d.id), name);
          }
          if (d.input !== undefined) ctx.toolInput(String(d.id), undefined, undefined, d.input);
        }
        break;
      }
      case 'session.tool.success': {
        if (!d.id) break;
        const id = String(d.id);
        if (!state.toolNames.has(id)) {
          ctx.toolStart(id, String(d.tool || 'tool'));
        }
        const out = sanitizeOutput(contentToText(d.content));
        ctx.toolEnd(id, { output: out || 'ok', isError: false });
        break;
      }
      case 'session.tool.failed': {
        if (!d.id) break;
        const id = String(d.id);
        if (!state.toolNames.has(id)) ctx.toolStart(id, String(d.tool || 'tool'));
        const errText = sanitizeOutput(structuredError(d.error));
        const out = sanitizeOutput(contentToText(d.content));
        ctx.toolEnd(id, { error: errText, output: out || undefined, isError: true });
        break;
      }
      case 'permission.asked': {
        if (!d.id) break;
        ctx.permission(String(d.id), {
          action: String(d.action || 'action'),
          resources: Array.isArray(d.resources) ? d.resources.map(String) : [],
          message: typeof d.message === 'string' ? d.message : undefined,
          metadata: d.metadata && typeof d.metadata === 'object' ? d.metadata : undefined,
        });
        break;
      }
      case 'session.execution.succeeded': {
        this.finishState(state);
        break;
      }
      case 'session.execution.failed': {
        this.finishState(state, new HarnessError(structuredError(d.error), 'opencode_execution_failed'));
        break;
      }
      case 'session.execution.interrupted': {
        this.finishState(state, new HarnessInterrupted());
        break;
      }
      case 'session.idle': {
        // Fallback terminal signal if execution.* was missed.
        if (state.sawExecutionStart) ctx.endText(undefined);
        this.finishState(state);
        break;
      }
      default:
        break;
    }
  }

  /** After an SSE reconnect, reconcile any runs that may have finished while disconnected. */
  private async reconcileActiveRuns(): Promise<void> {
    for (const [sessionID, state] of this.runsBySession) {
      if (state.settled) continue;
      try {
        const res = await this.request('GET', `/api/session/${encodeURIComponent(sessionID)}/message?order=desc&limit=8`);
        const j: any = await res.json();
        const msgs: any[] = Array.isArray(j.data) ? j.data : [];
        const idle = msgs.find((m) => m && m.type === 'idle' && Number(m?.time?.created || 0) >= state.startedAt - 50);
        if (!idle) continue;
        // Fill in the final assistant message if no text deltas made it through.
        if (!state.textEmitted) {
          const assistant = msgs.find((m) => m && m.type === 'assistant' && Array.isArray(m.content));
          if (assistant) {
            const text = contentToText((assistant.content || []).filter((c: any) => c && c.type === 'text'));
            if (text) {
              state.ctx.text(text, 't_reconcile');
              state.ctx.endText('t_reconcile');
              state.textEmitted = true;
            }
          }
        }
        const outcome = idle.outcome;
        if (outcome === 'failed') this.finishState(state, new HarnessError('OpenCode execution failed (reconciled)', 'opencode_execution_failed'));
        else if (outcome === 'interrupted') this.finishState(state, new HarnessInterrupted());
        else this.finishState(state);
      } catch {}
    }
  }

  // -------------------------------------------------------------------------
  // Send / interrupt / permissions
  // -------------------------------------------------------------------------

  private async createSession(ctx: RunContext): Promise<string> {
    const body: Record<string, any> = {
      location: { directory: ctx.workspace },
      title: (ctx.thread.title || `Chat ${ctx.thread.id}`).slice(0, 120),
    };
    if (ctx.harnessConfig.agent) body.agent = String(ctx.harnessConfig.agent);
    const ref = await this.resolveModelRef(ctx.model);
    if (ref) body.model = ref;
    const res = await this.request('POST', '/api/session', body, ctx.signal);
    const j: any = await res.json();
    const id = j?.data?.id;
    if (!id) throw new HarnessError('OpenCode did not return a session id', 'opencode_no_session');
    return String(id);
  }

  async send(ctx: RunContext, prompt: string): Promise<void> {
    const ok = await this.ensureEndpoint(false);
    if (!ok) throw new HarnessError(this.lastError || 'OpenCode server not reachable', 'opencode_unreachable');
    this.startSse();

    let sessionID = ctx.sessionId || '';
    const reusedSession = !!sessionID;
    if (!sessionID) {
      sessionID = await this.createSession(ctx);
      ctx.setSession(sessionID);
    }

    const state: OpenCodeRunState = {
      ctx,
      sessionId: sessionID,
      startedAt: now(),
      resolve: () => {},
      reject: () => {},
      settled: false,
      textLens: new Map(),
      reasoningLens: new Map(),
      toolNames: new Map(),
      usage: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      textEmitted: false,
      sawExecutionStart: false,
    };

    const done = new Promise<void>((resolve, reject) => {
      state.resolve = resolve;
      state.reject = reject;
    });

    const postPrompt = async (): Promise<boolean> => {
      try {
        await this.request('POST', `/api/session/${encodeURIComponent(sessionID)}/prompt`, { text: prompt }, ctx.signal);
        return true;
      } catch (err) {
        if (err instanceof HarnessError && /→ 404/.test(err.message)) return false;
        throw err;
      }
    };

    this.runsBySession.set(sessionID, state);
    try {
      let posted = await postPrompt();
      if (!posted) {
        // Stale session (deleted / server restarted): create a fresh one and retry once.
        if (!reusedSession) throw new HarnessError('OpenCode session could not be started', 'opencode_session_missing');
        this.runsBySession.delete(sessionID);
        const oldSessionId = sessionID;
        sessionID = await this.createSession(ctx);
        ctx.setSession(sessionID);
        state.sessionId = sessionID;
        this.runsBySession.set(sessionID, state);
        if (oldSessionId !== sessionID) this.runsBySession.delete(oldSessionId);
        posted = await postPrompt();
        if (!posted) throw new HarnessError('OpenCode session could not be resumed', 'opencode_session_missing');
      }
      ctx.ack();
      // If the run finished before we awaited (possible with very fast events), done is already settled.
      await done;
    } finally {
      state.settled = true;
      if (state.interruptTimer) clearTimeout(state.interruptTimer);
      if (this.runsBySession.get(sessionID) === state) this.runsBySession.delete(sessionID);
    }
  }

  async interrupt(info: InterruptInfo): Promise<boolean> {
    const sessionID = info.sessionId;
    if (!sessionID) return false;
    try {
      await this.request('POST', `/api/session/${encodeURIComponent(sessionID)}/interrupt?resume=false`, undefined, undefined, 5000);
    } catch {
      return false;
    }
    const state = this.runsBySession.get(sessionID);
    if (state && !state.settled) {
      // Safety net: finalize even if the interrupted event never arrives.
      state.interruptTimer = setTimeout(() => {
        this.finishState(state, new HarnessInterrupted());
      }, 5000);
      state.interruptTimer.unref?.();
    }
    return true;
  }

  async replyPermission(info: PermissionReplyInfo): Promise<boolean> {
    if (!info.sessionId) return false;
    const decision = info.decision === 'allow' ? (info.always ? 'always' : 'once') : 'reject';
    try {
      await this.request(
        'POST',
        `/api/session/${encodeURIComponent(info.sessionId)}/permission/${encodeURIComponent(info.harnessRequestId)}/reply`,
        { decision },
        undefined,
        8000,
      );
      return true;
    } catch {
      return false;
    }
  }
}
