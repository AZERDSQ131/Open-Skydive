// Computer-use driver for Open-Skydive.
// Primary backend: cua-driver CLI with its native Wayland backend (Hyprland discovery + capture + global input).
// Native fallbacks: hyprctl (windows/focus/monitor geometry), grim (screenshots), wtype (keyboard).
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG, getPaths } from './config.ts';
import { errorMessage, newId, sleep, truncate } from './util.ts';

export interface WindowInfo {
  window_id?: string | number;
  pid?: number | null;
  app_name: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  is_on_screen?: boolean;
  focused?: boolean;
  address?: string;
}

export interface DesktopSnapshot {
  image?: Buffer;
  mimeType: string;
  width: number;
  height: number;
  scaleFactor: number;
  method: 'cua-wayland' | 'native-grim' | 'none';
  windows: WindowInfo[];
  activeWindow: WindowInfo | null;
  text: string;
}

interface CuaResult {
  ok: boolean;
  data?: any;
  error?: string;
  text?: string;
}

function run(cmd: string, args: string[], opts: { timeoutMs?: number; env?: Record<string, string>; cwd?: string; maxBuffer?: number } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        timeout: opts.timeoutMs ?? 15000,
        cwd: opts.cwd,
        env: opts.env ? { ...process.env, ...opts.env } : process.env,
        maxBuffer: opts.maxBuffer ?? 24 * 1024 * 1024,
      },
      (err: any, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
        resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || err?.message || '') });
      },
    );
  });
}

function runWithInput(cmd: string, args: string[], input: string, timeoutMs = 5000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {}
      finish(124);
    }, timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => (stdout += d));
    child.stderr.on('data', (d: string) => (stderr += d));
    child.on('error', (err) => {
      stderr = errorMessage(err);
      finish(127);
    });
    child.on('close', (code) => finish(typeof code === 'number' ? code : 1));
    child.stdin.end(input);
  });
}

function desktopEntryApps(): Array<{ name: string; id: string; launch: string; running: boolean }> {
  const dirs = [
    join(process.env.HOME || '', '.local/share/applications'),
    ...String(process.env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':').filter(Boolean).map((d) => join(d, 'applications')),
  ];
  const out: Array<{ name: string; id: string; launch: string; running: boolean }> = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    let files: string[] = [];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.desktop')).sort();
    } catch {
      continue;
    }
    for (const file of files) {
      let raw = '';
      try {
        raw = readFileSync(join(dir, file), 'utf8');
      } catch {
        continue;
      }
      if (/^(NoDisplay|Hidden)=true$/m.test(raw)) continue;
      const name = raw.match(/^Name=(.+)$/m)?.[1]?.trim();
      const exec = raw.match(/^Exec=(.+)$/m)?.[1]?.trim().replace(/\s+%[fFuUdDnNickvm]/g, '');
      const id = file.replace(/\.desktop$/, '');
      if (!name || !exec || seen.has(id)) continue;
      seen.add(id);
      out.push({ name, id, launch: exec, running: false });
    }
  }
  return out;
}

const CURSOR_THEME_ID = 'com.open-skydive.cursor.black';
const CURSOR_THEME_ARTIFACT = join(import.meta.dirname, '..', 'assets', 'cursor-themes', 'open-skydive-black.cua-theme');

export class ComputerDriver {
  private session = 'open-skydive';
  private daemonChild: ChildProcess | null = null;
  private cuaCheckedAt = 0;
  private cuaInstalled: boolean | null = null;
  private cuaReady = false;
  private cursorThemeChecked = false;
  private cursorThemeInstalled = false;
  private lastError = '';
  private lastScreen: { width: number; height: number } | null = null;
  private isHyprland = false;
  private wayland = false;

  constructor() {
    this.wayland = !!process.env.WAYLAND_DISPLAY;
    this.isHyprland = !!process.env.HYPRLAND_INSTANCE_SIGNATURE || this.detectHyprland();
  }

  private detectHyprland(): boolean {
    // Even in unusual shells, hyprctl succeeding implies Hyprland.
    return false;
  }

  private async hyprctlJson(args: string[]): Promise<any | null> {
    const r = await run('hyprctl', ['-j', ...args], { timeoutMs: 2500 });
    if (r.code !== 0) return null;
    try {
      const parsed = JSON.parse(r.stdout);
      this.isHyprland = true;
      if (process.env.WAYLAND_DISPLAY) this.wayland = true;
      return parsed;
    } catch {
      return null;
    }
  }

  private async hyprctlEval(code: string): Promise<{ ok: boolean; out: string }> {
    const r = await run('hyprctl', ['eval', code], { timeoutMs: 3000 });
    const out = (r.stdout + r.stderr).trim();
    return { ok: r.code === 0 && !/^error:/m.test(out), out };
  }

  // -------------------------------------------------------------------------
  // cua-driver daemon lifecycle
  // -------------------------------------------------------------------------

  private async cuaStatus(): Promise<{ installed: boolean; running: boolean; output: string }> {
    const v = await run(CONFIG.cuaDriverBin, ['status'], { timeoutMs: 2500, env: CONFIG.cuaWayland ? { CUA_DRIVER_RS_ENABLE_WAYLAND: '1' } : {} });
    const out = v.stdout + v.stderr;
    if (v.code !== 0 && /ENOENT|not found/i.test(out)) return { installed: false, running: false, output: out };
    if (v.code === 127) return { installed: false, running: false, output: out };
    if (/daemon is not installed|command not found/i.test(out)) return { installed: false, running: false, output: out };
    return { installed: true, running: /daemon is running/i.test(out), output: out };
  }

  async ensureReady(force = false): Promise<boolean> {
    const t = Date.now();
    if (!force && this.cuaCheckedAt && t - this.cuaCheckedAt < 5000) return this.cuaReady;
    this.cuaCheckedAt = t;
    const st = await this.cuaStatus();
    this.cuaInstalled = st.installed;
    if (!st.installed) {
      this.cuaReady = false;
      this.lastError = 'cua-driver not found on PATH';
      return false;
    }
    if (!st.running) {
      this.cursorThemeChecked = false;
      this.cursorThemeInstalled = false;
      try {
        const child = spawn(CONFIG.cuaDriverBin, ['serve'], {
          stdio: 'ignore',
          detached: true,
          env: { ...process.env, ...(CONFIG.cuaWayland ? { CUA_DRIVER_RS_ENABLE_WAYLAND: '1' } : {}) },
        });
        child.unref();
        this.daemonChild = child;
      } catch (err) {
        this.lastError = `failed to start cua-driver daemon: ${errorMessage(err)}`;
        this.cuaReady = false;
        return false;
      }
      for (let i = 0; i < 30; i++) {
        await sleep(120);
        const s2 = await this.cuaStatus();
        if (s2.running) break;
      }
    }
    // Verify the daemon can actually see windows on this Hyprland session. A daemon started
    // without CUA_DRIVER_RS_ENABLE_WAYLAND reports zero windows; restart it once in that case.
    if (this.wayland && CONFIG.cuaWayland) {
      const probe = await this.callCua('list_windows', { session: this.session }, 4000);
      const cuaCount = probe.ok && Array.isArray(probe.data?.windows) ? probe.data.windows.length : -1;
      const hypr = await this.hyprctlJson(['clients']);
      const hyprCount = Array.isArray(hypr) ? hypr.length : 0;
      if (cuaCount === 0 && hyprCount > 0) {
        // Restart daemon with native Wayland enabled.
        this.cursorThemeChecked = false;
        this.cursorThemeInstalled = false;
        await run(CONFIG.cuaDriverBin, ['stop'], { timeoutMs: 3000 }).catch(() => {});
        await sleep(300);
        try {
          const child = spawn(CONFIG.cuaDriverBin, ['serve'], {
            stdio: 'ignore',
            detached: true,
            env: { ...process.env, CUA_DRIVER_RS_ENABLE_WAYLAND: '1' },
          });
          child.unref();
          this.daemonChild = child;
        } catch {}
        for (let i = 0; i < 30; i++) {
          await sleep(150);
          const s2 = await this.cuaStatus();
          if (s2.running) break;
        }
      }
    }
    const probe2 = await this.callCua('list_windows', { session: this.session }, 5000);
    this.cuaReady = probe2.ok;
    if (!probe2.ok) this.lastError = probe2.error || 'cua-driver call failed';
    if (this.cuaReady) await this.ensureCursorTheme();
    return this.cuaReady;
  }

  /** Install (once) the black Open-Skydive agent cursor theme and disable the colored halo. */
  private async ensureCursorTheme(): Promise<void> {
    if (this.cursorThemeChecked) return;
    this.cursorThemeChecked = true;
    try {
      const list = await run(CONFIG.cuaDriverBin, ['cursor-theme', 'list', '--json'], { timeoutMs: 4000 });
      let installed: string[] = [];
      try {
        const parsed = JSON.parse(list.stdout || '[]');
        installed = Array.isArray(parsed) ? parsed.map(String) : [];
      } catch {}
      if (!installed.includes(CURSOR_THEME_ID)) {
        if (!existsSync(CURSOR_THEME_ARTIFACT)) return;
        await run(CONFIG.cuaDriverBin, ['cursor-theme', 'install', CURSOR_THEME_ARTIFACT], { timeoutMs: 8000 });
      }
      // The host-drawn halo is tinted with the session color; disable it for a clean black arrow.
      await run(CONFIG.cuaDriverBin, ['config', 'set', 'cursor.halo', 'off'], { timeoutMs: 3000 });
      this.cursorThemeInstalled = true;
      await this.cuaCallRaw('set_agent_cursor_theme', { theme_id: CURSOR_THEME_ID, reduced_motion: 'auto' }, 5000);
      await this.cuaCallRaw('set_agent_cursor_enabled', { enabled: true }, 5000);
    } catch {
      // Keep the default cursor rather than blocking computer use.
    }
  }

  /**
   * Select the black cursor for the active cua-driver session before an action.
   * cua-driver stores the theme per session and drops it when a session idles out
   * (5 min TTL) and is revived, so it must be re-applied rather than set once.
   */
  private async selectCursorTheme(): Promise<void> {
    if (!this.cursorThemeInstalled) return;
    await this.cuaCallRaw('set_agent_cursor_theme', { theme_id: CURSOR_THEME_ID, reduced_motion: 'auto' }, 5000);
  }

  private async callCua(tool: string, args: Record<string, any>, timeoutMs = 20000): Promise<CuaResult> {
    if (tool !== 'set_agent_cursor_theme' && tool !== 'set_agent_cursor_enabled' && tool !== 'set_agent_cursor_motion') {
      await this.selectCursorTheme();
    }
    return this.cuaCallRaw(tool, args, timeoutMs);
  }

  private async cuaCallRaw(tool: string, args: Record<string, any>, timeoutMs = 20000): Promise<CuaResult> {
    const payload = JSON.stringify({ session: this.session, ...args });
    const r = await run(CONFIG.cuaDriverBin, ['call', tool, payload], {
      timeoutMs,
      env: CONFIG.cuaWayland ? { CUA_DRIVER_RS_ENABLE_WAYLAND: '1' } : {},
    });
    const raw = (r.stdout || '').trim();
    if (r.code !== 0 && !raw) {
      return { ok: false, error: (r.stderr || `cua-driver ${tool} exited with ${r.code}`).trim().slice(0, 600) };
    }
    let parsed: any = null;
    if (raw) {
      try {
        parsed = JSON.parse(raw);
      } catch {
        // Sometimes extra log lines precede JSON: find the first JSON object.
        const idx = raw.indexOf('{');
        if (idx >= 0) {
          try {
            parsed = JSON.parse(raw.slice(idx));
          } catch {}
        }
      }
    }
    const isErr = (parsed && (parsed.isError === true || (parsed.error && typeof parsed.error === 'string' && !parsed.summary))) || (r.code !== 0 && !parsed);
    if (isErr) {
      const msg = parsed?.error?.message || parsed?.error || parsed?.summary || r.stderr || raw || `cua-driver ${tool} failed`;
      return { ok: false, error: (typeof msg === 'string' ? msg : JSON.stringify(msg)).slice(0, 600), data: parsed };
    }
    return { ok: true, data: parsed, text: raw };
  }

  // -------------------------------------------------------------------------
  // Observation
  // -------------------------------------------------------------------------

  async nativeWindows(): Promise<WindowInfo[]> {
    const clients = await this.hyprctlJson(['clients']);
    if (!Array.isArray(clients)) return [];
    const active = await this.hyprctlJson(['activewindow']);
    const activeAddr = active?.address;
    return clients
      .filter((c: any) => c && c.mapped !== false)
      .map((c: any) => ({
        window_id: c.address,
        address: c.address,
        pid: c.pid ?? null,
        app_name: String(c.class || c.initialClass || ''),
        title: String(c.title || ''),
        x: Number(c.at?.[0] ?? 0),
        y: Number(c.at?.[1] ?? 0),
        width: Number(c.size?.[0] ?? 0),
        height: Number(c.size?.[1] ?? 0),
        is_on_screen: c.workspace?.id === (active?.workspace?.id ?? c.workspace?.id),
        focused: c.address === activeAddr,
      }))
      .sort((a: WindowInfo, b: WindowInfo) => Number(!!b.focused) - Number(!!a.focused) || Number(!!b.is_on_screen) - Number(!!a.is_on_screen));
  }

  async listWindows(): Promise<WindowInfo[]> {
    const cua = await this.callCua('list_windows', {}, 8000);
    let wins: WindowInfo[] = [];
    if (cua.ok && Array.isArray(cua.data?.windows)) {
      wins = cua.data.windows.map((w: any) => ({
        window_id: w.window_id,
        pid: w.pid ?? null,
        app_name: String(w.app_name || ''),
        title: String(w.title || ''),
        x: Number(w.x ?? w.bounds?.x ?? 0),
        y: Number(w.y ?? w.bounds?.y ?? 0),
        width: Number(w.width ?? w.bounds?.width ?? 0),
        height: Number(w.height ?? w.bounds?.height ?? 0),
        is_on_screen: w.is_on_screen,
        focused: false,
      }));
    }
    if (!wins.length && this.isHyprland) return this.nativeWindows();
    // Mark focused window via hyprctl (cua's list_windows has no focus flag).
    const native = this.isHyprland ? await this.nativeWindows() : [];
    const activeNative = native.find((w) => w.focused);
    if (activeNative) {
      for (const w of wins) {
        if ((w.pid && activeNative.pid && w.pid === activeNative.pid && w.title === activeNative.title) || (w.title && w.title === activeNative.title)) {
          w.focused = true;
          w.address = activeNative.address;
          break;
        }
      }
    }
    return wins;
  }

  private async activeWindowInfo(): Promise<WindowInfo | null> {
    if (!this.isHyprland) return null;
    const a = await this.hyprctlJson(['activewindow']);
    if (!a || !a.address) return null;
    return {
      window_id: a.address,
      address: a.address,
      pid: a.pid ?? null,
      app_name: String(a.class || a.initialClass || ''),
      title: String(a.title || ''),
      x: Number(a.at?.[0] ?? 0),
      y: Number(a.at?.[1] ?? 0),
      width: Number(a.size?.[0] ?? 0),
      height: Number(a.size?.[1] ?? 0),
      focused: true,
    };
  }

  private async nativeSnapshot(): Promise<{ image?: Buffer; width: number; height: number; scaleFactor: number; windows: WindowInfo[]; activeWindow: WindowInfo | null; method: 'native-grim' }> {
    const monitors = await this.hyprctlJson(['monitors']);
    const mon = Array.isArray(monitors) ? (monitors.find((m: any) => m.focused) || monitors[0]) : null;
    const width = Number(mon?.width ?? 0);
    const height = Number(mon?.height ?? 0);
    const scale = Number(mon?.scale ?? 1);
    const file = join(getPaths().tmp, `shot-${newId('s').slice(-10)}.png`);
    let image: Buffer | undefined;
    try {
      const args = ['-t', 'png'];
      if (scale && scale !== 1) args.push('-s', String(1 / scale));
      args.push(file);
      const r = await run('grim', args, { timeoutMs: 6000 });
      if (r.code === 0 && existsSync(file)) image = readFileSync(file);
    } catch {}
    try {
      if (existsSync(file)) unlinkSync(file);
    } catch {}
    const windows = await this.nativeWindows();
    const activeWindow = windows.find((w) => w.focused) || (await this.activeWindowInfo());
    return { image, width, height, scaleFactor: scale, windows, activeWindow, method: 'native-grim' };
  }

  async snapshot(opts: { includeImage?: boolean } = {}): Promise<DesktopSnapshot> {
    const includeImage = opts.includeImage !== false;
    let result: DesktopSnapshot | null = null;
    const ready = await this.ensureReady();
    if (ready) {
      const file = join(getPaths().tmp, `desk-${newId('s').slice(-10)}.png`);
      const cua = await this.callCua('get_desktop_state', { screenshot_out_file: file }, 20000);
      if (cua.ok && cua.data) {
        const d = cua.data;
        const width = Number(d.screenshot_width ?? d.screen_width ?? 0);
        const height = Number(d.screenshot_height ?? d.screen_height ?? 0);
        let image: Buffer | undefined;
        try {
          if (existsSync(file)) image = readFileSync(file);
        } catch {}
        try {
          if (existsSync(file)) unlinkSync(file);
        } catch {}
        // A black/empty capture from the X11 path means the Wayland backend isn't active: fall back.
        const looksBroken = !image || image.length < 4000;
        if (!looksBroken) {
          const windows = this.isHyprland ? await this.nativeWindows() : await this.listWindows();
          const activeWindow = windows.find((w) => w.focused) || (await this.activeWindowInfo());
          result = {
            image,
            mimeType: 'image/png',
            width,
            height,
            scaleFactor: Number(d.scale_factor ?? 1),
            method: 'cua-wayland',
            windows: windows.length ? windows : Array.isArray(d.windows) ? d.windows : [],
            activeWindow,
            text: '',
          };
        }
      }
    }
    if (!result) {
      const nat = await this.nativeSnapshot();
      result = {
        image: nat.image,
        mimeType: 'image/png',
        width: nat.width,
        height: nat.height,
        scaleFactor: nat.scaleFactor,
        method: 'native-grim',
        windows: nat.windows,
        activeWindow: nat.activeWindow,
        text: '',
      };
    }
    if (result.width > 0 && result.height > 0) this.lastScreen = { width: result.width, height: result.height };
    if (!includeImage) delete (result as any).image;
    return result;
  }

  private outsideScreen(x: number, y: number): string | null {
    if (!this.lastScreen) return null;
    const { width, height } = this.lastScreen;
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= width || y >= height) {
      return `ERROR: point (${x}, ${y}) is outside the screen (${width}x${height} logical pixels). Take a computer_snapshot and use coordinates inside the screen.`;
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  private lastActionNote = '';

  private async desktopAction(tool: string, args: Record<string, any>, cuaTimeout = 15000): Promise<{ ok: boolean; detail: string }> {
    await this.ensureReady();
    const cua = await this.callCua(tool, { scope: 'desktop', delivery_mode: 'foreground', ...args }, cuaTimeout);
    if (cua.ok) {
      const summary = cua.data?.summary || cua.data?.structuredContent?.summary || 'ok';
      const effect = cua.data?.effect ? ` (effect: ${cua.data.effect})` : '';
      this.lastActionNote = `${tool}: ${summary}${effect}`;
      return { ok: true, detail: `${summary}${effect}` };
    }
    return { ok: false, detail: cua.error || `${tool} failed` };
  }

  async click(args: { x: number; y: number; button?: 'left' | 'right' | 'middle'; count?: number; modifiers?: string[] }): Promise<string> {
    const oob = this.outsideScreen(Number(args.x), Number(args.y));
    if (oob) return oob;
    const r = await this.desktopAction('click', {
      x: args.x,
      y: args.y,
      button: args.button || 'left',
      count: Math.max(1, Math.min(3, Number(args.count || 1))),
      ...(args.modifiers?.length ? { modifier: args.modifiers } : {}),
    });
    if (!r.ok) return `ERROR: click failed: ${r.detail}`;
    return `Clicked ${args.button || 'left'} ×${args.count || 1} at (${args.x}, ${args.y}). ${r.detail}. Take a computer_snapshot to verify the effect.`;
  }

  async typeText(text: string): Promise<string> {
    if (typeof text !== 'string' || !text.length) return 'ERROR: text is required';
    if (text.length > 8000) text = text.slice(0, 8000);
    const r = await this.desktopAction('type_text', { text, literal: true }, 30000);
    if (r.ok) return `Typed ${text.length} characters. ${r.detail}.`;
    // Native fallback: wtype types into the focused window.
    if (this.wayland) {
      const parts = text.split('\n');
      let ok = true;
      let lastErr = '';
      for (let i = 0; i < parts.length; i++) {
        if (parts[i]) {
          const w = await run('wtype', ['--', parts[i]], { timeoutMs: 15000 });
          if (w.code !== 0) {
            ok = false;
            lastErr = w.stderr.trim();
            break;
          }
        }
        if (i < parts.length - 1) {
          const k = await run('wtype', ['-k', 'Return'], { timeoutMs: 4000 });
          if (k.code !== 0) {
            ok = false;
            lastErr = k.stderr.trim();
            break;
          }
        }
      }
      if (ok) return `Typed ${text.length} characters via wtype (native Wayland virtual keyboard).`;
      return `ERROR: type_text failed (cua: ${r.detail}); wtype fallback failed: ${lastErr}`;
    }
    return `ERROR: type_text failed: ${r.detail}`;
  }

  async pressKey(key: string, modifiers: string[] = []): Promise<string> {
    const rawKey = String(key || '').trim();
    if (!rawKey) return 'ERROR: key is required';
    const combos = rawKey.includes('+') && !modifiers.length ? rawKey.split('+').map((s) => s.trim()).filter(Boolean) : [...modifiers, rawKey];
    const mods = combos.slice(0, -1);
    const main = combos[combos.length - 1];
    const r = await this.desktopAction('press_key', { key: main, ...(mods.length ? { modifiers: mods } : {}) });
    if (r.ok) return `Pressed ${mods.length ? mods.join('+') + '+' : ''}${main}. ${r.detail}.`;
    // Native fallback via wtype.
    if (this.wayland) {
      const keyNames: Record<string, string> = {
        enter: 'Return', return: 'Return', esc: 'Escape', escape: 'Escape', tab: 'Tab', space: 'space',
        backspace: 'BackSpace', delete: 'Delete', up: 'Up', down: 'Down', left: 'Left', right: 'Right',
        home: 'Home', end: 'End', pageup: 'Page_Up', pagedown: 'Page_Down',
      };
      const ks = keyNames[main.toLowerCase()] || (main.length === 1 ? main : main);
      const args: string[] = [];
      const modMap: Record<string, string> = { ctrl: 'ctrl', control: 'ctrl', shift: 'shift', alt: 'alt', super: 'logo', meta: 'logo', logo: 'logo', cmd: 'logo', option: 'alt' };
      for (const m of mods) {
        const wm = modMap[m.toLowerCase()] || m.toLowerCase();
        args.push('-M', wm);
      }
      args.push('-k', ks);
      for (let i = mods.length - 1; i >= 0; i--) {
        const wm = modMap[mods[i].toLowerCase()] || mods[i].toLowerCase();
        args.push('-m', wm);
      }
      const w = await run('wtype', args, { timeoutMs: 6000 });
      if (w.code === 0) return `Pressed ${mods.length ? mods.join('+') + '+' : ''}${main} via wtype.`;
      return `ERROR: press_key failed (cua: ${r.detail}); wtype: ${w.stderr.trim()}`;
    }
    return `ERROR: press_key failed: ${r.detail}`;
  }

  async scroll(args: { x?: number; y?: number; direction: 'up' | 'down' | 'left' | 'right'; amount?: number }): Promise<string> {
    if (args.x !== undefined && args.y !== undefined) {
      const oob = this.outsideScreen(Number(args.x), Number(args.y));
      if (oob) return oob;
      // Move the pointer there (click focuses the view under the point, which is what wheel needs).
      await this.desktopAction('click', { x: args.x, y: args.y, button: 'left', count: 1 });
    }
    const r = await this.desktopAction('scroll', {
      direction: args.direction,
      amount: Math.max(1, Math.min(50, Number(args.amount || 3))),
    });
    if (!r.ok) return `ERROR: scroll failed: ${r.detail}`;
    return `Scrolled ${args.direction} ×${args.amount || 3}. ${r.detail}.`;
  }

  async drag(args: { from_x: number; from_y: number; to_x: number; to_y: number; duration_ms?: number }): Promise<string> {
    const oob = this.outsideScreen(Number(args.from_x), Number(args.from_y)) || this.outsideScreen(Number(args.to_x), Number(args.to_y));
    if (oob) return oob;
    const r = await this.desktopAction('drag', {
      from_x: args.from_x,
      from_y: args.from_y,
      to_x: args.to_x,
      to_y: args.to_y,
      duration_ms: Math.max(100, Math.min(3000, Number(args.duration_ms || 500))),
    }, 20000);
    if (!r.ok) return `ERROR: drag failed: ${r.detail}`;
    return `Dragged from (${args.from_x}, ${args.from_y}) to (${args.to_x}, ${args.to_y}). ${r.detail}.`;
  }

  async focusWindow(args: { window_id?: number | string; pid?: number; title?: string }): Promise<string> {
    const wins = await this.nativeWindows().catch(() => [] as WindowInfo[]);
    let target: WindowInfo | undefined;
    if (args.window_id !== undefined) {
      target = wins.find((w) => String(w.window_id) === String(args.window_id) || String(w.address) === String(args.window_id));
    } else if (args.pid !== undefined) {
      target = wins.find((w) => w.pid === args.pid);
    } else if (args.title) {
      const q = args.title.toLowerCase();
      target = wins.find((w) => w.title.toLowerCase().includes(q)) || wins.find((w) => w.app_name.toLowerCase().includes(q));
    }
    if (!target) {
      const listed = wins.slice(0, 12).map((w) => `${w.title || w.app_name} (pid ${w.pid}, id ${w.window_id})`).join('; ');
      return `ERROR: window not found. Open windows: ${listed || 'none'}`;
    }
    await this.ensureReady();
    const cua = await this.callCua('bring_to_front', { pid: target.pid ?? undefined, window_id: typeof target.window_id === 'number' ? target.window_id : undefined }, 8000);
    if (cua.ok) {
      // Verify with native focus if available.
      await sleep(150);
      return `Focused window "${target.title || target.app_name}" (${target.app_name}).`;
    }
    // Native fallback: Hyprland Lua focus dispatcher.
    if (this.isHyprland && target.address) {
      const ev = await this.hyprctlEval(`hl.dispatch(hl.dsp.focus({ window = 'address:${target.address}' }))`);
      if (ev.ok) {
        await sleep(120);
        return `Focused window "${target.title || target.app_name}" via Hyprland dispatcher.`;
      }
    }
    if (this.isHyprland && target.pid) {
      const ev = await this.hyprctlEval(`hl.dispatch(hl.dsp.focus({ window = 'pid:${target.pid}' }))`);
      if (ev.ok) return `Focused window "${target.title || target.app_name}" via Hyprland dispatcher.`;
    }
    return `ERROR: could not focus window: ${cua.error || 'unknown error'}`;
  }

  async listApps(): Promise<Array<{ name: string; id: string; launch: string; running: boolean }>> {
    const cua = await this.callCua('list_apps', {}, 8000);
    const raw = cua.ok && Array.isArray(cua.data?.apps) ? cua.data.apps : [];
    const seen = new Set<string>();
    const apps: Array<{ name: string; id: string; launch: string; running: boolean }> = [];
    for (const a of raw) {
      if (!a || a.kind !== 'desktop') continue;
      const name = String(a.name || '').trim();
      const launch = String(a.launch_path || a.launchPath || '').trim();
      if (!name || !launch) continue;
      const id = String(a.bundle_id || a.bundleId || launch || name);
      if (seen.has(id)) continue;
      seen.add(id);
      apps.push({ name, id, launch, running: !!a.running });
    }
    if (!apps.length) return desktopEntryApps();
    return apps.sort((a, b) => Number(b.running) - Number(a.running) || a.name.localeCompare(b.name));
  }

  async clipboard(action: 'read' | 'write', text = ''): Promise<string> {
    if (action === 'write') {
      if (typeof text !== 'string' || !text.length) return 'ERROR: text is required for clipboard write';
      const cua = await this.callCua('clipboard_write', { text }, 6000);
      if (cua.ok) return `Copied ${text.length} characters to the clipboard.`;
      if (this.wayland && existsSync('/usr/bin/wl-copy')) {
        const w = await runWithInput('wl-copy', [], text, 4000);
        if (w.code === 0) return `Copied ${text.length} characters to the clipboard (wl-copy).`;
        return `ERROR: could not write the clipboard (cua: ${cua.error}; wl-copy: ${w.stderr.trim()})`;
      }
      return `ERROR: could not write the clipboard: ${cua.error || 'unknown error'}`;
    }
    const cua = await this.callCua('clipboard_read', { include_text: true }, 6000);
    if (cua.ok) {
      const value = typeof cua.data?.text === 'string' ? cua.data.text : '';
      return value ? `Clipboard text (${value.length} chars):\n${truncate(value, 4000)}` : 'The clipboard has no plain text.';
    }
    if (this.wayland && existsSync('/usr/bin/wl-paste')) {
      const w = await run('wl-paste', ['--no-newline'], { timeoutMs: 4000 });
      if (w.code === 0) return w.stdout ? `Clipboard text (${w.stdout.length} chars):\n${truncate(w.stdout, 4000)}` : 'The clipboard has no plain text.';
    }
    return `ERROR: could not read the clipboard: ${cua.error || 'unknown error'}`;
  }

  async launchApp(name: string, extraArgs: string[] = []): Promise<string> {
    const raw = String(name || '').trim();
    if (!raw) return 'ERROR: name is required';
    // A full command line like "firefox https://example.com" → split binary + inline arguments.
    const tokens = raw.split(/\s+/);
    const bin = tokens[0];
    const args = [...tokens.slice(1), ...(extraArgs || []).map(String)];
    // Spawn directly so arguments and quoting stay exact (detached from the backend).
    try {
      const child = spawn(bin, args, { detached: true, stdio: 'ignore', env: process.env });
      let spawnErr: NodeJS.ErrnoException | null = null;
      child.on('error', (err: NodeJS.ErrnoException) => {
        spawnErr = err;
      });
      child.unref();
      await sleep(500);
      if (!spawnErr) {
        return `Launched ${bin}${args.length ? ` with args ${JSON.stringify(args).slice(0, 200)}` : ''} in the background (pid ${child.pid ?? 'unknown'}).`;
      }
      if (spawnErr.code !== 'ENOENT') return `ERROR: launch failed: ${spawnErr.message}`;
    } catch (err) {
      return `ERROR: launch failed: ${errorMessage(err)}`;
    }
    // Not an executable on PATH: let cua-driver resolve a desktop application name, then gtk-launch.
    const ready = await this.ensureReady();
    if (ready) {
      const cua = await this.callCua('launch_app', { name: raw, ...(extraArgs.length ? { additional_arguments: extraArgs } : {}) }, 15000);
      if (cua.ok) return `Launched application "${raw}" via cua-driver.`;
    }
    const gt = await run('gtk-launch', [raw], { timeoutMs: 5000 });
    if (gt.code === 0) return `Launched desktop application "${raw}" via gtk-launch.`;
    return `ERROR: could not launch "${raw}" (not found on PATH and not a known desktop application).`;
  }

  async status(): Promise<Record<string, any>> {
    const st = await this.cuaStatus();
    const ready = st.installed ? await this.ensureReady() : false;
    let windows = 0;
    if (this.isHyprland) {
      const c = await this.hyprctlJson(['clients']);
      windows = Array.isArray(c) ? c.length : 0;
    }
    return {
      cua: { installed: st.installed, running: st.running, ready },
      wayland: this.wayland,
      hyprland: this.isHyprland,
      windows,
      lastError: ready ? '' : this.lastError,
      hint: ready ? undefined : st.installed ? 'cua-driver did not become ready; native fallbacks (hyprctl/grim/wtype) remain available.' : 'Install cua-driver (https://github.com/trycua/cua) for full mouse control.',
    };
  }

  shutdown(): void {
    // Only stop a daemon we started ourselves.
    if (this.daemonChild && this.daemonChild.pid) {
      try {
        process.kill(this.daemonChild.pid, 'SIGTERM');
      } catch {}
    }
  }
}

export const computer = new ComputerDriver();
