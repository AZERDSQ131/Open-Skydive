import { HarnessInterrupted } from './types.ts';
import type { HarnessAdapter, HarnessModel, HarnessProbe, RunContext } from './types.ts';
import { sleep } from '../util.ts';

/**
 * Deterministic in-process harness. Zero I/O, configurable delays — used by tests, benchmarks,
 * and frontend development without burning tokens.
 *
 * harnessConfig options:
 *   reply?: string            fixed reply (default: echoes the prompt briefly)
 *   chunkDelayMs?: number     delay between streamed chunks (default 4)
 *   chunkSize?: number        characters per chunk (default 24)
 *   reasoning?: string        emit a reasoning block first
 *   tool?: boolean            emit a fake tool call before the reply
 *   toolName?: string
 *   fail?: boolean | string   throw at the start of the run
 *   permission?: boolean      request a permission and wait for a reply
 *   ackDelayMs?: number       delay before ack (default 0)
 */
export class MockAdapter implements HarnessAdapter {
  key = 'mock';
  base = 'mock';
  transport = 'inprocess';
  private pendingPerms = new Map<string, (decision: 'allow' | 'deny') => void>();

  async replyPermission(info: { harnessRequestId: string; decision: 'allow' | 'deny' }): Promise<boolean> {
    const resolve = this.pendingPerms.get(info.harnessRequestId);
    if (!resolve) return false;
    this.pendingPerms.delete(info.harnessRequestId);
    resolve(info.decision);
    return true;
  }

  async probe(): Promise<HarnessProbe> {
    return {
      key: this.key,
      base: this.base,
      transport: this.transport,
      installed: true,
      ready: true,
      detail: 'built-in mock harness (no external process)',
      version: '1.0.0',
      loadsWorkspaceInstructions: true,
      capabilities: ['streaming', 'reasoning', 'tools', 'permissions', 'interrupt', 'sessions'],
    };
  }

  async listModels(): Promise<HarnessModel[]> {
    return [
      { id: 'mock/fast', name: 'Mock Fast', provider: 'mock' },
      { id: 'mock/thinker', name: 'Mock Thinker', provider: 'mock' },
    ];
  }

  async send(ctx: RunContext, prompt: string): Promise<void> {
    const cfg = ctx.harnessConfig || {};
    if (cfg.ackDelayMs) await this.wait(ctx, cfg.ackDelayMs);
    ctx.ack();
    ctx.setSession(ctx.sessionId || `mock-ses-${ctx.thread.id}`);
    if (cfg.fail) {
      throw new Error(typeof cfg.fail === 'string' ? cfg.fail : 'mock harness failure');
    }

    if (cfg.reasoning) {
      await this.streamText(ctx, String(cfg.reasoning), 12, 2, 'reasoning', 'r0');
      ctx.endReasoning('r0');
    }

    const permissionMode = cfg.permission === true || (cfg.permission && typeof cfg.permission === 'object');
    if (permissionMode) {
      const reqId = `mockperm_${ctx.runId.slice(-6)}`;
      const permCfg = typeof cfg.permission === 'object' ? cfg.permission : {};
      // Register the pending permission *before* notifying the orchestrator so that
      // synchronous auto-approval can resolve it immediately.
      const decisionPromise = new Promise<'allow' | 'deny'>((resolve) => {
        const done = (d: 'allow' | 'deny') => {
          this.pendingPerms.delete(reqId);
          ctx.signal.removeEventListener('abort', onAbort);
          resolve(d);
        };
        const onAbort = () => done('deny');
        this.pendingPerms.set(reqId, done);
        ctx.signal.addEventListener('abort', onAbort, { once: true });
      });
      ctx.permission(reqId, {
        action: permCfg.action || 'shell',
        resources: permCfg.resources || ['echo hello'],
        message: permCfg.message || 'Mock permission request',
      });
      const decision = await decisionPromise;
      if (decision === 'deny') {
        ctx.finishReason = 'permission_denied';
      }
    }

    if (cfg.tool) {
      const callId = `call_${ctx.runId.slice(-6)}`;
      const name = cfg.toolName || 'read';
      ctx.toolStart(callId, name, { path: 'soul.md' });
      await this.wait(ctx, Math.min(Number(cfg.chunkDelayMs ?? 4) * 2, 50));
      ctx.toolEnd(callId, { output: 'Loaded soul.md (mock output)', durationMs: 2 });
    }

    const reply =
      typeof cfg.reply === 'string'
        ? cfg.reply
        : `Mock response to: ${prompt.length > 120 ? prompt.slice(0, 120) + '…' : prompt}`;
    const delay = Math.max(0, Number(cfg.chunkDelayMs ?? 4));
    const size = Math.max(1, Number(cfg.chunkSize ?? 24));
    await this.streamText(ctx, reply, size, delay, 'text', 't0');
    ctx.endText('t0');
    ctx.usage({ input: Math.max(1, Math.ceil(prompt.length / 4)), output: Math.max(1, Math.ceil(reply.length / 4)), cost: 0 });
  }

  private async streamText(
    ctx: RunContext,
    text: string,
    size: number,
    delay: number,
    kind: 'text' | 'reasoning',
    block: string,
  ): Promise<void> {
    if (!text) return;
    // Fast path: zero delay streams chunks synchronously in one tick (coalesced downstream).
    if (delay === 0) {
      for (let i = 0; i < text.length; i += size) {
        const chunk = text.slice(i, i + size);
        if (kind === 'text') ctx.text(chunk, block);
        else ctx.reasoning(chunk, block);
      }
      return;
    }
    let first = true;
    for (let i = 0; i < text.length; i += size) {
      if (ctx.signal.aborted) throw new HarnessInterrupted();
      if (!first) await sleep(delay);
      first = false;
      const chunk = text.slice(i, i + size);
      if (kind === 'text') ctx.text(chunk, block);
      else ctx.reasoning(chunk, block);
    }
  }

  private wait(ctx: RunContext, ms: number): Promise<void> {
    return new Promise((resolve, reject) => {
      if (ctx.signal.aborted) return reject(new HarnessInterrupted());
      const t = setTimeout(() => {
        ctx.signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(t);
        reject(new HarnessInterrupted());
      };
      ctx.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async interrupt(): Promise<boolean> {
    return true;
  }
}
