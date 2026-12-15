// Agent tools exposed to Mistral Large 4: computer-use (cua-driver), shell commands, workspace files.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { computer } from '../computer.ts';
import { clearAnnotations, drawAnnotations, listAnnotations } from '../annotations.ts';
import { errorMessage, safeJoin, truncate } from '../util.ts';

export interface ToolResult {
  text: string;
  /** Data URLs (data:image/...;base64,...) attached to the tool result for vision models. */
  images?: string[];
  isError?: boolean;
}

export interface ToolContext {
  workspace: string;
  agentId: string;
  env: Record<string, string>;
  sessionId?: string;
  signal?: AbortSignal;
}

type JsonSchema = Record<string, any>;

function fn(name: string, description: string, parameters: JsonSchema): Record<string, any> {
  return { type: 'function', function: { name, description, parameters } };
}

export const AGENT_TOOLS: Array<Record<string, any>> = [
  fn(
    'computer_snapshot',
    'Capture the current screen and inspect the desktop. Returns the active window, the list of open windows (with bounds in screen pixels) and, unless include_image=false, a screenshot image of the screen. ALWAYS call this before acting so you know what is on screen and where to click. Coordinates used by all computer_* tools are pixels in this snapshot (origin top-left, screen size given in the result).',
    {
      type: 'object',
      properties: {
        include_image: { type: 'boolean', description: 'Include the screenshot image (default true). Set false for a text-only check of the windows list.' },
      },
      additionalProperties: false,
    },
  ),
  fn(
    'computer_click',
    'Click at screen coordinates (x, y) in the snapshot coordinate space. Prefer calling computer_snapshot first to locate the target.',
    {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'X pixel from the left of the screen.' },
        y: { type: 'number', description: 'Y pixel from the top of the screen.' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button (default left).' },
        count: { type: 'integer', minimum: 1, maximum: 3, description: '1 = single click, 2 = double click, 3 = triple click.' },
        modifiers: { type: 'array', items: { type: 'string' }, description: 'Modifier keys held during the click, e.g. ["ctrl"] or ["shift"].' },
      },
      required: ['x', 'y'],
      additionalProperties: false,
    },
  ),
  fn(
    'computer_type',
    'Type text into the currently focused window / input field (as if using the keyboard). Use computer_click first to focus the right field.',
    {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to type. Newlines are supported.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  ),
  fn(
    'computer_key',
    'Press a keyboard key or key combination, e.g. key "enter", "tab", "escape", "up", "down", "backspace", or key "c" with modifiers ["ctrl"].',
    {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Key name: enter, tab, escape, backspace, delete, up, down, left, right, home, end, pageup, pagedown, space, f1-f12, or a single character. You may also pass a combo like "ctrl+c".' },
        modifiers: { type: 'array', items: { type: 'string' }, description: 'Optional modifiers: ctrl, shift, alt, super.' },
      },
      required: ['key'],
      additionalProperties: false,
    },
  ),
  fn(
    'computer_scroll',
    'Scroll the page or view at the given screen position (or the current view if x/y are omitted).',
    {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: { type: 'integer', minimum: 1, maximum: 30, description: 'Number of wheel steps (default 3).' },
        x: { type: 'number', description: 'Optional X position to place the pointer before scrolling.' },
        y: { type: 'number', description: 'Optional Y position to place the pointer before scrolling.' },
      },
      required: ['direction'],
      additionalProperties: false,
    },
  ),
  fn(
    'computer_drag',
    'Drag the mouse from (from_x, from_y) to (to_x, to_y), e.g. to select text, move a slider or drop a window.',
    {
      type: 'object',
      properties: {
        from_x: { type: 'number' },
        from_y: { type: 'number' },
        to_x: { type: 'number' },
        to_y: { type: 'number' },
        duration_ms: { type: 'integer', minimum: 100, maximum: 3000, description: 'Drag duration in ms (default 500).' },
      },
      required: ['from_x', 'from_y', 'to_x', 'to_y'],
      additionalProperties: false,
    },
  ),
  fn(
    'computer_list_windows',
    'List the open windows with their title, application, process id, bounds and focused flag. Cheap (no screenshot).',
    { type: 'object', properties: {}, additionalProperties: false },
  ),
  fn(
    'computer_focus_window',
    'Bring a window to the foreground so keyboard input reaches it. Select it by title substring, pid, or window address/id from computer_list_windows.',
    {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Substring of the window title or app name.' },
        pid: { type: 'integer', description: 'Process id of the window.' },
        window_id: { type: 'string', description: 'Window id/address returned by computer_list_windows.' },
      },
      additionalProperties: false,
    },
  ),
  fn(
    'computer_launch_app',
    'Launch an application or command on the computer (e.g. "firefox", "foot", "nautilus", "firefox https://example.com").',
    {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Application name or command line to start.' },
        args: { type: 'array', items: { type: 'string' }, description: 'Optional extra arguments.' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  ),
  fn(
    'computer_wait',
    'Wait for the screen to update (ms, 100-10000). Useful after launching an app or submitting a form.',
    {
      type: 'object',
      properties: { ms: { type: 'integer', minimum: 100, maximum: 10000 } },
      required: ['ms'],
      additionalProperties: false,
    },
  ),
  fn(
    'computer_list_apps',
    'List installed desktop applications and running apps with their name, id, launch command and running state. Use this before launching an app when you are not sure of its exact command (e.g. "Files", "Terminal", "X").',
    { type: 'object', properties: {}, additionalProperties: false },
  ),
  fn(
    'computer_clipboard',
    'Read or write plain text on the system clipboard reliably without keyboard shortcuts. Use action "read" to get a copied URL/link/text, or action "write" to put text on the clipboard before pasting with computer_key (e.g. key "v" + modifiers ["ctrl"]).',
    {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['read', 'write'] },
        text: { type: 'string', description: 'Text to copy when action="write".' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  ),
  fn(
    'computer_annotate',
    'Draw arrows and write text on top of the user\'s screen (a transparent click-through overlay visible on every monitor), or erase them. Coordinates are global logical desktop pixels, the same space as computer_snapshot (origin top-left across the whole multi-monitor desktop). Use action "draw" with a shapes array (1-20 items) to draw one or more marks in a single call: {"kind":"arrow","from_x":x1,"from_y":y1,"to_x":x2,"to_y":y2} or {"kind":"text","x":x,"y":y,"text":"label"} (optional "color":"#rrggbb" default #ff5a36, "width" for arrows, "size" for text, "ttl_ms" for temporary marks). Use action "clear" to erase all annotations (or only id if provided) when done or when the user asks. Annotations persist until cleared, so always erase them when they are no longer needed.',
    {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['draw', 'clear'], description: '"draw" adds shapes; "clear" erases annotations.' },
        shapes: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          description: 'Shapes to draw when action="draw".',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['arrow', 'text'] },
              from_x: { type: 'number', description: 'Arrow start X (global logical pixels).' },
              from_y: { type: 'number', description: 'Arrow start Y (global logical pixels).' },
              to_x: { type: 'number', description: 'Arrow tip X (global logical pixels).' },
              to_y: { type: 'number', description: 'Arrow tip Y (global logical pixels).' },
              x: { type: 'number', description: 'Text anchor X, top-left (global logical pixels).' },
              y: { type: 'number', description: 'Text anchor Y, top-left (global logical pixels).' },
              text: { type: 'string', description: 'Text to write (newlines supported).' },
              color: { type: 'string', description: 'Optional hex color #rrggbb (default #ff5a36).' },
              width: { type: 'number', description: 'Optional arrow stroke width in logical pixels (default 6).' },
              size: { type: 'number', description: 'Optional text font size in logical pixels (default 30).' },
              ttl_ms: { type: 'integer', description: 'Optional auto-erase delay in ms (default 0 = stay until cleared).' },
            },
            required: ['kind'],
            additionalProperties: false,
          },
        },
        id: { type: 'string', description: 'When action="clear": erase only this annotation id (omit to erase all).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  ),
  fn(
    'omarchy',
    'Run an Omarchy system command on the user\'s PC (volume, brightness, Wi-Fi, Bluetooth, theme, wallpaper, screenshots/OCR, windows, notifications, reminders, power, packages, launchers, shell/bar/dock settings…). Pass only the arguments after "omarchy", e.g. "audio output volume raise", "brightness display 70%", "network wifi toggle", "theme set tokyo-night", "capture screenshot region copy", "notification send \\"Title\\" \\"Body\\"". Run "commands" (or "commands --json") to list every command, and "<group> --help" for exact syntax. Prefer this over clicking through system settings for OS-level actions. Returns exit code, stdout and stderr.',
    {
      type: 'object',
      properties: {
        args: { type: 'string', description: 'Arguments after the omarchy binary, e.g. "audio output volume +10" or "system lock".' },
        timeout_ms: { type: 'integer', minimum: 1000, maximum: 120000, description: 'Timeout in ms (default 20000).' },
      },
      required: ['args'],
      additionalProperties: false,
    },
  ),
  fn(
    'shell',
    'Run a shell command with bash on the user\'s computer (files, scripts, package/tool CLIs, network, system info). Use this when a command or script is more reliable than clicking, or to inspect files. Returns exit code, stdout and stderr. Prefer the agent workspace as working directory unless another path is needed.',
    {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Bash command to run.' },
        cwd: { type: 'string', description: 'Optional working directory (absolute, or relative to the workspace).' },
        timeout_ms: { type: 'integer', minimum: 1000, maximum: 120000, description: 'Timeout in ms (default 30000).' },
      },
      required: ['command'],
      additionalProperties: false,
    },
  ),
  fn(
    'read_file',
    'Read a UTF-8 text file from the agent workspace (relative path).',
    {
      type: 'object',
      properties: { path: { type: 'string', description: 'Path relative to the agent workspace (e.g. ".memory/index.md", "soul.md").' } },
      required: ['path'],
      additionalProperties: false,
    },
  ),
  fn(
    'write_file',
    'Create or overwrite a UTF-8 text file in the agent workspace (relative path). Use it to update .memory/ notes, soul.md, skills, etc.',
    {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the agent workspace.' },
        content: { type: 'string', description: 'Full file content to write.' },
        append: { type: 'boolean', description: 'Append instead of overwrite.' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  ),
];

export const TOOL_NAMES = new Set(AGENT_TOOLS.map((t) => t.function.name));

function formatWindows(windows: any[], active: any | null): string {
  if (!windows.length) return 'No windows detected.';
  const lines = windows.slice(0, 25).map((w, i) => {
    const flags = [w.focused ? 'focused' : '', w.is_on_screen ? 'on-screen' : 'hidden'].filter(Boolean).join(',');
    return `${i + 1}. ${w.focused ? '★ ' : ''}${w.app_name || '?'} — "${truncate(w.title || '', 60)}" — bounds x=${w.x} y=${w.y} w=${w.width} h=${w.height} — pid=${w.pid ?? '?'} id=${w.window_id ?? w.address ?? '?'}${flags ? ` [${flags}]` : ''}`;
  });
  if (windows.length > 25) lines.push(`… +${windows.length - 25} more windows`);
  return lines.join('\n');
}

function killProcessGroup(child: ReturnType<typeof spawn>): void {
  try {
    if (child.pid) process.kill(-child.pid, 'SIGTERM');
    else child.kill('SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {}
  }
  setTimeout(() => {
    try {
      if (child.pid) process.kill(-child.pid, 'SIGKILL');
    } catch {}
  }, 1000).unref?.();
}

async function runShell(
  command: string,
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean; aborted: boolean }> {
  if (signal?.aborted) return { code: 130, stdout: '', stderr: 'Command cancelled.', timedOut: false, aborted: true };
  return new Promise((resolve) => {
    const child = spawn('/bin/bash', ['-lc', command], {
      cwd,
      env: { ...process.env, ...env },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    const limit = 20000;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      if (stdout.length < limit * 2) stdout += d;
    });
    child.stderr.on('data', (d: string) => {
      if (stderr.length < limit) stderr += d;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child);
    }, timeoutMs);
    timer.unref?.();
    const onAbort = () => {
      aborted = true;
      killProcessGroup(child);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    child.on('error', (err) => {
      cleanup();
      resolve({ code: 127, stdout: '', stderr: errorMessage(err), timedOut, aborted });
    });
    child.on('close', (code) => {
      cleanup();
      resolve({ code, stdout, stderr, timedOut, aborted });
    });
  });
}

export async function executeTool(name: string, rawArgs: any, ctx: ToolContext): Promise<ToolResult> {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  try {
    switch (name) {
      case 'computer_snapshot': {
        const snap = await computer.snapshot({ includeImage: args.include_image !== false });
        const lines: string[] = [];
        lines.push(`Screen: ${snap.width}x${snap.height} logical pixels (capture: ${snap.method}, scale ${snap.scaleFactor}). All computer_* coordinates use this pixel space (origin top-left).`);
        if (snap.activeWindow) {
          const a = snap.activeWindow;
          lines.push(`Active window: ${a.app_name} — "${a.title}" (pid ${a.pid ?? '?'}, id ${a.window_id ?? a.address ?? '?'}, bounds x=${a.x} y=${a.y} w=${a.width} h=${a.height})`);
        } else {
          lines.push('Active window: unknown');
        }
        lines.push(`Open windows (${snap.windows.length}):`);
        lines.push(formatWindows(snap.windows, snap.activeWindow));
        const images: string[] = [];
        if (snap.image && args.include_image !== false) {
          images.push(`data:${snap.mimeType || 'image/png'};base64,${snap.image.toString('base64')}`);
          lines.push(`Screenshot attached (${snap.width}x${snap.height}). Read it carefully to locate targets before clicking.`);
        } else if (!snap.image) {
          lines.push('WARNING: no screenshot could be captured; rely on the window list or try again.');
        }
        return { text: lines.join('\n'), images };
      }
      case 'computer_click':
        return { text: await computer.click({ x: Number(args.x), y: Number(args.y), button: args.button, count: args.count, modifiers: args.modifiers }) };
      case 'computer_type':
        return { text: await computer.typeText(String(args.text ?? '')) };
      case 'computer_key':
        return { text: await computer.pressKey(String(args.key ?? ''), Array.isArray(args.modifiers) ? args.modifiers.map(String) : []) };
      case 'computer_scroll':
        return { text: await computer.scroll({ x: args.x !== undefined ? Number(args.x) : undefined, y: args.y !== undefined ? Number(args.y) : undefined, direction: args.direction || 'down', amount: args.amount }) };
      case 'computer_drag':
        return { text: await computer.drag({ from_x: Number(args.from_x), from_y: Number(args.from_y), to_x: Number(args.to_x), to_y: Number(args.to_y), duration_ms: args.duration_ms }) };
      case 'computer_list_windows': {
        const wins = await computer.listWindows();
        const active = wins.find((w) => w.focused) || null;
        return { text: `Open windows (${wins.length})${active ? ` — active: ${active.app_name}: "${active.title}"` : ''}:\n${formatWindows(wins, active)}` };
      }
      case 'computer_focus_window': {
        if (!args.title && args.pid === undefined && args.window_id === undefined) return { text: 'ERROR: provide title, pid or window_id', isError: true };
        return { text: await computer.focusWindow({ title: args.title, pid: args.pid !== undefined ? Number(args.pid) : undefined, window_id: args.window_id }) };
      }
      case 'computer_launch_app':
        return { text: await computer.launchApp(String(args.name ?? ''), Array.isArray(args.args) ? args.args.map(String) : []) };
      case 'computer_wait': {
        const ms = Math.max(100, Math.min(10000, Number(args.ms) || 500));
        await new Promise<void>((resolve) => {
          if (ctx.signal?.aborted) return resolve();
          const done = () => {
            clearTimeout(t);
            ctx.signal?.removeEventListener('abort', done);
            resolve();
          };
          const t = setTimeout(done, ms);
          ctx.signal?.addEventListener('abort', done, { once: true });
        });
        return { text: ctx.signal?.aborted ? 'Wait cancelled.' : `Waited ${ms} ms.` };
      }
      case 'computer_list_apps': {
        const apps = await computer.listApps();
        if (!apps.length) return { text: 'No installed desktop apps found.' };
        const lines = apps.slice(0, 120).map((a) => `- ${a.name}${a.running ? ' [running]' : ''} — id=${a.id} — launch: ${a.launch}`);
        if (apps.length > lines.length) lines.push(`… +${apps.length - lines.length} more apps`);
        return { text: `Desktop apps (${apps.length}):\n${lines.join('\n')}` };
      }
      case 'computer_clipboard': {
        const action = String(args.action || '').trim().toLowerCase();
        if (action !== 'read' && action !== 'write') return { text: 'ERROR: action must be "read" or "write"', isError: true };
        const out = await computer.clipboard(action, typeof args.text === 'string' ? args.text : '');
        return { text: out, ...(out.startsWith('ERROR:') ? { isError: true } : {}) };
      }
      case 'computer_annotate': {
        const action = String(args.action || '').trim().toLowerCase();
        if (action === 'clear') {
          const cleared = clearAnnotations(args.id ? String(args.id) : undefined);
          return {
            text: cleared > 0
              ? `Cleared ${cleared} annotation(s). ${listAnnotations().length} remaining.`
              : 'No matching annotation to clear.',
          };
        }
        if (action === 'draw') {
          const created = drawAnnotations(Array.isArray(args.shapes) ? args.shapes : []);
          const summary = created
            .map((a) => (a.kind === 'arrow' ? `arrow ${a.id} (${a.from_x},${a.from_y} → ${a.to_x},${a.to_y})` : `text ${a.id} "${a.text.replace(/\s+/g, ' ').slice(0, 40)}" at (${a.x},${a.y})`))
            .join('; ');
          return { text: `Drew ${created.length} annotation(s): ${summary}. Use computer_annotate {action:"clear"} to erase them.` };
        }
        return { text: 'ERROR: action must be "draw" or "clear"', isError: true };
      }
      case 'omarchy': {
        const omarchyArgs = String(args.args ?? args.command ?? '').trim();
        if (!omarchyArgs) return { text: 'ERROR: args is required (run `omarchy commands` to see available commands)', isError: true };
        const timeoutMs = Math.max(1000, Math.min(120000, Number(args.timeout_ms) || 20000));
        const r = await runShell(`omarchy ${omarchyArgs}`, ctx.workspace, ctx.env, timeoutMs, ctx.signal);
        const out = truncate(r.stdout || '', 12000);
        const err = truncate(r.stderr || '', 6000);
        const parts = [`exit_code: ${r.code ?? 'null'}${r.timedOut ? ` (timed out after ${timeoutMs} ms)` : ''}${r.aborted ? ' (cancelled)' : ''}`];
        if (out) parts.push(`stdout:\n${out}`);
        if (err) parts.push(`stderr:\n${err}`);
        if (!out && !err) parts.push('(no output)');
        const isError = r.code !== 0 || r.timedOut || r.aborted;
        return { text: parts.join('\n'), isError };
      }
      case 'shell': {
        const command = String(args.command ?? '').trim();
        if (!command) return { text: 'ERROR: command is required', isError: true };
        let cwd = ctx.workspace;
        if (typeof args.cwd === 'string' && args.cwd.trim()) {
          cwd = isAbsolute(args.cwd) ? args.cwd : join(ctx.workspace, args.cwd);
          if (!existsSync(cwd)) return { text: `ERROR: cwd does not exist: ${cwd}`, isError: true };
        }
        const timeoutMs = Math.max(1000, Math.min(120000, Number(args.timeout_ms) || 30000));
        const r = await runShell(command, cwd, ctx.env, timeoutMs, ctx.signal);
        const out = truncate(r.stdout || '', 12000);
        const err = truncate(r.stderr || '', 6000);
        const parts = [`exit_code: ${r.code ?? 'null'}${r.timedOut ? ` (timed out after ${timeoutMs} ms)` : ''}${r.aborted ? ' (cancelled)' : ''}`];
        if (out) parts.push(`stdout:\n${out}`);
        if (err) parts.push(`stderr:\n${err}`);
        if (!out && !err) parts.push('(no output)');
        const isError = r.code !== 0 || r.timedOut || r.aborted;
        return { text: parts.join('\n'), isError };
      }
      case 'read_file': {
        const p = String(args.path ?? '');
        const abs = safeJoin(ctx.workspace, p);
        if (!abs) return { text: 'ERROR: path must be inside the agent workspace', isError: true };
        if (!existsSync(abs) || !statSync(abs).isFile()) return { text: `ERROR: file not found: ${p}`, isError: true };
        const st = statSync(abs);
        if (st.size > 512 * 1024) return { text: `ERROR: file too large (${st.size} bytes); use shell tools to inspect it`, isError: true };
        return { text: readFileSync(abs, 'utf8') };
      }
      case 'write_file': {
        const p = String(args.path ?? '').replace(/^\.\//, '');
        const abs = safeJoin(ctx.workspace, p);
        if (!abs || abs === ctx.workspace) return { text: 'ERROR: path must be inside the agent workspace', isError: true };
        const content = String(args.content ?? '');
        mkdirSync(dirname(abs), { recursive: true });
        if (args.append === true) {
          const prev = existsSync(abs) ? readFileSync(abs, 'utf8') : '';
          writeFileSync(abs, prev + content, 'utf8');
        } else {
          writeFileSync(abs, content, 'utf8');
        }
        return { text: `Wrote ${Buffer.byteLength(content)} bytes to ${relative(ctx.workspace, abs) || p}.` };
      }
      default:
        return { text: `ERROR: unknown tool "${name}"`, isError: true };
    }
  } catch (err) {
    return { text: `ERROR: tool ${name} failed: ${errorMessage(err)}`, isError: true };
  }
}
