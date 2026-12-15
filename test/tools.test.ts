import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_TOOLS, TOOL_NAMES, executeTool } from '../src/harness/tools.ts';
import { clearAnnotations, listAnnotations } from '../src/annotations.ts';

describe('Agent tools', () => {
  it('exposes the computer-use, Omarchy, shell and workspace tools', () => {
    const names = AGENT_TOOLS.map((t) => t.function.name);
    for (const expected of ['computer_snapshot', 'computer_click', 'computer_type', 'computer_key', 'computer_scroll', 'computer_drag', 'computer_list_windows', 'computer_focus_window', 'computer_launch_app', 'computer_wait', 'computer_list_apps', 'computer_clipboard', 'computer_annotate', 'omarchy', 'shell', 'read_file', 'write_file']) {
      assert.ok(names.includes(expected), `missing ${expected}`);
      assert.ok(TOOL_NAMES.has(expected));
    }
    const omarchy = AGENT_TOOLS.find((t) => t.function.name === 'omarchy')!;
    assert.match(omarchy.function.description, /Omarchy/);
    assert.deepEqual(omarchy.function.parameters.required, ['args']);
    const annotate = AGENT_TOOLS.find((t) => t.function.name === 'computer_annotate')!;
    assert.match(annotate.function.description, /arrow/i);
    assert.deepEqual(annotate.function.parameters.required, ['action']);
    const clipboard = AGENT_TOOLS.find((t) => t.function.name === 'computer_clipboard')!;
    assert.deepEqual(clipboard.function.parameters.properties.action.enum, ['read', 'write']);
    assert.deepEqual(clipboard.function.parameters.required, ['action']);
  });

  it('lists installed desktop apps and validates clipboard actions', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'open-skydive-tools-'));
    const ctx = { workspace, agentId: 'agt_test', env: {} };
    try {
      const apps = await executeTool('computer_list_apps', {}, ctx);
      assert.ok(!apps.isError, apps.text);
      assert.match(apps.text, /Desktop apps|No installed desktop apps/);
      const bad = await executeTool('computer_clipboard', { action: 'bad' }, ctx);
      assert.equal(bad.isError, true);
      assert.match(bad.text, /action must be/);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('draws arrows/text annotations and clears them', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'open-skydive-tools-'));
    const ctx = { workspace, agentId: 'agt_test', env: {} };
    try {
      clearAnnotations();
      const draw = await executeTool(
        'computer_annotate',
        {
          action: 'draw',
          shapes: [
            { kind: 'arrow', from_x: 120, from_y: 80, to_x: 520, to_y: 300 },
            { kind: 'text', x: 540, y: 260, text: 'Clique ici', color: '#112233', size: 34 },
          ],
        },
        ctx,
      );
      assert.ok(!draw.isError, draw.text);
      assert.match(draw.text, /Drew 2 annotation/);
      assert.match(draw.text, /Clique ici/);
      const list = listAnnotations();
      assert.equal(list.length, 2);
      assert.equal(list[0].kind, 'arrow');
      assert.equal(list[1].kind, 'text');
      assert.equal(list[1].color, '#112233');

      const bad = await executeTool('computer_annotate', { action: 'draw', shapes: [{ kind: 'arrow', from_x: 1 }] }, ctx);
      assert.equal(bad.isError, true);
      const clear = await executeTool('computer_annotate', { action: 'clear' }, ctx);
      assert.ok(!clear.isError, clear.text);
      assert.match(clear.text, /Cleared 2 annotation/);
      assert.equal(listAnnotations().length, 0);
    } finally {
      clearAnnotations();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('cancels a long shell command promptly when the run is aborted', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'open-skydive-tools-'));
    const controller = new AbortController();
    const started = Date.now();
    const pending = executeTool('shell', { command: 'sleep 15' }, { workspace, agentId: 'agt_test', env: {}, signal: controller.signal });
    setTimeout(() => controller.abort(), 120);
    try {
      const result = await pending;
      assert.equal(result.isError, true);
      assert.match(result.text, /cancelled/);
      assert.ok(Date.now() - started < 3000, `shell cancellation took ${Date.now() - started} ms`);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('runs shell commands, reads and writes workspace files', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'open-skydive-tools-'));
    try {
      const shell = await executeTool('shell', { command: 'printf "tool-ok"' }, { workspace, agentId: 'agt_test', env: {} });
      assert.equal(shell.text, 'exit_code: 0\nstdout:\ntool-ok');
      assert.equal(shell.isError, false);

      const write = await executeTool('write_file', { path: 'notes/hello.md', content: '# Hello\n' }, { workspace, agentId: 'agt_test', env: {} });
      assert.match(write.text, /Wrote/);
      assert.equal(readFileSync(join(workspace, 'notes/hello.md'), 'utf8'), '# Hello\n');

      const read = await executeTool('read_file', { path: 'notes/hello.md' }, { workspace, agentId: 'agt_test', env: {} });
      assert.equal(read.text, '# Hello\n');

      const outside = await executeTool('read_file', { path: '../escape.txt' }, { workspace, agentId: 'agt_test', env: {} });
      assert.equal(outside.isError, true);
      assert.match(outside.text, /inside the agent workspace/);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('runs the Omarchy CLI through the omarchy tool', async (t) => {
    let available = false;
    try {
      execFileSync('omarchy', ['version'], { timeout: 5000, stdio: 'ignore' });
      available = true;
    } catch {}
    if (!available) {
      t.skip('omarchy is not installed on this machine');
      return;
    }
    const workspace = mkdtempSync(join(tmpdir(), 'open-skydive-omarchy-'));
    try {
      const out = await executeTool('omarchy', { args: 'version' }, { workspace, agentId: 'agt_test', env: {} });
      assert.equal(out.isError, false, out.text);
      assert.match(out.text, /exit_code: 0/);
      assert.match(out.text, /\d+\.\d+/); // omarchy version prints the package version
      const bad = await executeTool('omarchy', { args: '' }, { workspace, agentId: 'agt_test', env: {} });
      assert.equal(bad.isError, true);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
