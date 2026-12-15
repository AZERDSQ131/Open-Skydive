import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_TOOLS, TOOL_NAMES, executeTool } from '../src/harness/tools.ts';

describe('Agent tools', () => {
  it('exposes the computer-use, Omarchy, shell and workspace tools', () => {
    const names = AGENT_TOOLS.map((t) => t.function.name);
    for (const expected of ['computer_snapshot', 'computer_click', 'computer_type', 'computer_key', 'computer_scroll', 'computer_drag', 'computer_list_windows', 'computer_focus_window', 'computer_launch_app', 'computer_wait', 'omarchy', 'shell', 'read_file', 'write_file']) {
      assert.ok(names.includes(expected), `missing ${expected}`);
      assert.ok(TOOL_NAMES.has(expected));
    }
    const omarchy = AGENT_TOOLS.find((t) => t.function.name === 'omarchy')!;
    assert.match(omarchy.function.description, /Omarchy/);
    assert.deepEqual(omarchy.function.parameters.required, ['args']);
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
