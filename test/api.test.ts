import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.ts';
import type { TestServer } from './helpers.ts';

describe('REST API: agents, repo, memory, skills, versions', () => {
  let s: TestServer;
  let agentId: string;

  before(async () => {
    s = await startServer();
  });
  after(async () => {
    await s.stop();
  });

  it('exposes health, openapi and status', async () => {
    const health = await s.api('GET', '/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);

    const openapi = await s.api('GET', '/openapi.json');
    assert.equal(openapi.status, 200);
    assert.equal(openapi.data.openapi, '3.1.0');
    assert.ok(openapi.data.paths['/v1/agents']);
    assert.ok(openapi.data.paths['/v1/audio/transcriptions']);
    assert.ok(openapi.data.paths['/v1/threads/{id}/events']);

    const status = await s.api('GET', '/v1/status');
    assert.equal(status.status, 200);
    assert.ok(Array.isArray(status.data.harnesses));
    assert.ok(status.data.harnesses.some((h: any) => h.key === 'mistral'));
    assert.ok(status.data.voice && typeof status.data.voice.state === 'string');
    assert.ok(status.data.transcription);
  });

  it('creates an agent with a git-backed workspace', async () => {
    const r = await s.api('POST', '/v1/agents', {
      name: 'Support Triage',
      purpose: 'Watch the support inbox and draft replies.',
      harness: 'mock',
      model: 'mock/fast',
      avatar: '🛰️',
      soul: '# Role\nYou triage support tickets.\n',
    });
    assert.equal(r.status, 201, r.text);
    agentId = r.data.id;
    assert.match(agentId, /^agt_/);
    assert.equal(r.data.handle, 'support-triage');
    assert.equal(r.data.soul, '# Role\nYou triage support tickets.\n');
    assert.ok(r.data.repoTree.some((f: any) => f.path === 'soul.md'));
    assert.ok(r.data.repoTree.some((f: any) => f.path === 'AGENTS.md'));
    assert.ok(r.data.repoTree.some((f: any) => f.path === '.memory/index.md'));
    assert.ok(!r.data.repoTree.some((f: any) => f.path === 'opencode.json'));

    const dup = await s.api('POST', '/v1/agents', { name: 'Support Triage', harness: 'mock' });
    assert.equal(dup.status, 201);
    assert.equal(dup.data.handle, 'support-triage-2');

    const list = await s.api('GET', '/v1/agents');
    assert.equal(list.data.data.length, 2);
    assert.equal(list.data.data.find((a: any) => a.id === agentId).status, 'idle');
  });

  it('rejects invalid agent creation', async () => {
    const r = await s.api('POST', '/v1/agents', { purpose: 'no name' });
    assert.equal(r.status, 400);
    assert.equal(r.data.code, 'bad_request');
    const nf = await s.api('GET', '/v1/agents/agt_nope');
    assert.equal(nf.status, 404);
    assert.equal(nf.data.code, 'agent_not_found');
  });

  it('reads and updates persona, regenerating AGENTS.md and committing', async () => {
    const put = await s.api('PUT', `/v1/agents/${agentId}/soul`, { text: '# Role\nYou are a calm, precise support triage agent.\n' });
    assert.equal(put.status, 200, put.text);
    assert.match(put.data.text, /calm, precise/);
    const agentsMd = await s.api('GET', `/v1/agents/${agentId}/repo/file?path=AGENTS.md`);
    assert.match(agentsMd.data.content, /calm, precise support triage agent/);

    const versions = await s.api('GET', `/v1/agents/${agentId}/versions`);
    assert.ok(versions.data.data.length >= 2);
    assert.match(versions.data.data[0].message, /update Support Triage/);
    const first = versions.data.data[0];

    const show = await s.api('GET', `/v1/agents/${agentId}/versions/${first.sha}`);
    assert.equal(show.status, 200);
    assert.match(show.data.diff, /calm, precise/);
  });

  it('manages skills and mirrors them into AGENTS.md', async () => {
    const put = await s.api('PUT', `/v1/agents/${agentId}/skills/triage-bug`, {
      description: 'How to triage an inbound bug',
      content: '## Steps\n1. Reproduce.\n2. Tag severity.\n',
    });
    assert.equal(put.status, 200, put.text);
    assert.equal(put.data.name, 'triage-bug');
    assert.equal(put.data.description, 'How to triage an inbound bug');
    assert.match(put.data.version, /^[0-9a-f]{40}$/);

    const list = await s.api('GET', `/v1/agents/${agentId}/skills`);
    assert.equal(list.data.data.length, 1);
    const got = await s.api('GET', `/v1/agents/${agentId}/skills/triage-bug`);
    assert.match(got.data.content, /^---\nname: triage-bug\ndescription: How to triage an inbound bug\n---/);
    assert.match(got.data.content, /Reproduce/);
    assert.ok(got.data.files.includes('SKILL.md'));

    const agentsMd = await s.api('GET', `/v1/agents/${agentId}/repo/file?path=AGENTS.md`);
    assert.match(agentsMd.data.content, /triage-bug/);

    const del = await s.api('DELETE', `/v1/agents/${agentId}/skills/triage-bug`);
    assert.equal(del.status, 200);
    assert.equal(del.data.deleted, true);
    const missing = await s.api('GET', `/v1/agents/${agentId}/skills/triage-bug`);
    assert.equal(missing.status, 404);
  });

  it('writes memory files, indexes them in FTS5 and searches them', async () => {
    const w1 = await s.api('PUT', `/v1/agents/${agentId}/memory/file`, {
      path: 'users/alice.md',
      content: '# Alice\n- Prefers concise answers in French.\n- Works on the billing migration project.\n',
    });
    assert.equal(w1.status, 200, w1.text);
    assert.equal(w1.data.path, 'users/alice.md');

    const w2 = await s.api('PUT', `/v1/agents/${agentId}/memory/file`, {
      path: 'projects/billing.md',
      content: '# Billing migration\nDeadline is March 15. Owner: Alice. Uses Stripe invoices.\n',
    });
    assert.equal(w2.status, 200);

    const list = await s.api('GET', `/v1/agents/${agentId}/memory`);
    const paths = list.data.data.map((f: any) => f.path);
    assert.ok(paths.includes('users/alice.md'));
    assert.ok(paths.includes('projects/billing.md'));
    assert.ok(!paths.includes('index.md'));

    const index = await s.api('GET', `/v1/agents/${agentId}/memory/file?path=index.md`);
    assert.match(index.data.content, /users\/alice\.md/);
    assert.match(index.data.content, /projects\/billing\.md/);

    const search = await s.api('GET', `/v1/agents/${agentId}/memory/search?q=stripe`);
    assert.equal(search.status, 200);
    assert.equal(search.data.data[0].path, 'projects/billing.md');

    const search2 = await s.api('GET', `/v1/agents/${agentId}/memory/search?q=billing`);
    assert.ok(search2.data.data.length >= 2);

    const agentsMd = await s.api('GET', `/v1/agents/${agentId}/repo/file?path=AGENTS.md`);
    assert.match(agentsMd.data.content, /users\/alice\.md/);

    const rev = await s.api('PATCH', `/v1/agents/${agentId}`, { bio: 'Triage bot', model: 'mock/mock-model' });
    assert.equal(rev.status, 200);
    assert.equal(rev.data.model, 'mock/mock-model');
    assert.equal(rev.data.bio, 'Triage bot');

    const del = await s.api('DELETE', `/v1/agents/${agentId}/memory/file?path=users/alice.md`);
    assert.equal(del.status, 200);
    assert.equal(del.data.deleted, true);
    const searchAfter = await s.api('GET', `/v1/agents/${agentId}/memory/search?q=concise`);
    assert.equal(searchAfter.data.data.length, 0);
  });

  it('stores and validates MCP server configuration', async () => {
    const put = await s.api('PUT', `/v1/agents/${agentId}/mcp`, {
      servers: {
        fs: { transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'] },
        docs: { transport: 'http', url: 'https://example.com/mcp' },
      },
    });
    assert.equal(put.status, 200, put.text);
    const got = await s.api('GET', `/v1/agents/${agentId}/mcp`);
    assert.equal(got.status, 200);
    assert.equal(got.data.servers.fs.command, 'npx');
    assert.equal(got.data.servers.docs.url, 'https://example.com/mcp');
    const file = await s.api('GET', `/v1/agents/${agentId}/repo/file?path=mcp.config.json`);
    assert.equal(JSON.parse(file.data.content).servers.docs.url, 'https://example.com/mcp');

    const bad = await s.api('PUT', `/v1/agents/${agentId}/mcp`, { servers: [] });
    assert.equal(bad.status, 400);
  });

  it('restores a previous git version of the workspace', async () => {
    const versions = await s.api('GET', `/v1/agents/${agentId}/versions?limit=50`);
    const withAlice = versions.data.data.find((v: any) => /memory users\/alice\.md/.test(v.message));
    assert.ok(withAlice, 'expected a commit adding users/alice.md');
    const restore = await s.api('POST', `/v1/agents/${agentId}/versions/${withAlice.sha}/restore`);
    assert.equal(restore.status, 200, restore.text);
    assert.equal(restore.data.restored, true);
    const alice = await s.api('GET', `/v1/agents/${agentId}/memory/file?path=users/alice.md`);
    assert.equal(alice.status, 200);
    assert.match(alice.data.content, /concise answers/);
    // FTS must be updated after the restore as well.
    const search = await s.api('GET', `/v1/agents/${agentId}/memory/search?q=concise`);
    assert.equal(search.data.data.length, 1);

    const blob = await s.api('GET', `/v1/agents/${agentId}/repo/blob?sha=${withAlice.sha}&path=soul.md`);
    assert.equal(blob.status, 200);
    assert.match(blob.data.content, /support triage/);
  });

  it('stores secrets write-only', async () => {
    const put = await s.api('PUT', `/v1/agents/${agentId}/secrets/EXAMPLE_TOKEN`, { value: 'super-secret-value' });
    assert.equal(put.status, 200);
    assert.equal(put.data.name, 'EXAMPLE_TOKEN');
    assert.equal(JSON.stringify(put.data).includes('super-secret-value'), false);
    const list = await s.api('GET', `/v1/agents/${agentId}/secrets`);
    assert.deepEqual(list.data.data.map((x: any) => x.name), ['EXAMPLE_TOKEN']);
    assert.equal(JSON.stringify(list.data).includes('super-secret-value'), false);

    const bad = await s.api('PUT', `/v1/agents/${agentId}/secrets/not-a-name`, { value: 'x' });
    assert.equal(bad.status, 400);
    const del = await s.api('DELETE', `/v1/agents/${agentId}/secrets/EXAMPLE_TOKEN`);
    assert.equal(del.data.deleted, true);

    const g = await s.api('PUT', '/v1/secrets/GLOBAL_TEST_SECRET', { value: 'abc' });
    assert.equal(g.status, 200);
    const gl = await s.api('GET', '/v1/secrets');
    assert.ok(gl.data.data.some((x: any) => x.name === 'GLOBAL_TEST_SECRET'));
    await s.api('DELETE', '/v1/secrets/GLOBAL_TEST_SECRET');
  });

  it('returns usage, metrics, feed, search and models', async () => {
    const usage = await s.api('GET', '/v1/usage?days=7');
    assert.equal(usage.status, 200);
    assert.ok(usage.data.totals);
    const metrics = await s.api('GET', '/v1/metrics');
    assert.equal(metrics.status, 200);
    assert.ok(metrics.data.http.routes);
    assert.ok(metrics.data.runs);
    const feed = await s.api('GET', '/v1/feed');
    assert.ok(feed.data.data.length > 0);
    assert.ok(feed.data.data.some((f: any) => f.type === 'agent.created'));
    const search = await s.api('GET', `/v1/search?q=billing&agentId=${agentId}`);
    assert.ok(search.data.memory.length >= 1);
    const models = await s.api('GET', '/v1/models');
    assert.equal(models.status, 200);
    assert.equal(models.data.harness, 'mistral');
    assert.equal(models.data.defaultModel, 'mistral-large-4');
    assert.ok(Array.isArray(models.data.data));
    const tools = await s.api('GET', '/v1/tools');
    assert.equal(tools.status, 200);
    assert.ok(tools.data.data.some((t: any) => t.name === 'computer_snapshot'));
    assert.ok(tools.data.data.some((t: any) => t.name === 'shell'));
  });

  it('handles errors consistently', async () => {
    const notFound = await s.api('GET', '/v1/unknown');
    assert.equal(notFound.status, 404);
    assert.equal(notFound.data.code, 'not_found');
    const badJson = await fetch(s.url + '/v1/agents', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad' });
    assert.equal(badJson.status, 400);
    const body = await badJson.json();
    assert.equal(body.code, 'invalid_json');
    const methodNotAllowed = await s.api('DELETE', '/v1/status');
    assert.equal(methodNotAllowed.status, 405);
  });

  it('deletes agents and their data', async () => {
    const tmp = await s.api('POST', '/v1/agents', { name: 'Temp Agent', harness: 'mock' });
    const id = tmp.data.id;
    const thread = await s.api('POST', '/v1/threads', { agentId: id });
    assert.equal(thread.status, 201);
    const del = await s.api('DELETE', `/v1/agents/${id}`);
    assert.equal(del.status, 200);
    assert.equal((await s.api('GET', `/v1/agents/${id}`)).status, 404);
    assert.equal((await s.api('GET', `/v1/threads/${thread.data.id}`)).status, 404);
  });
});

describe('REST API: auth', () => {
  let s: TestServer;
  before(async () => {
    s = await startServer({ OPEN_SKYDIVE_API_KEY: 'test-key-123' });
  });
  after(async () => {
    await s.stop();
  });

  it('requires the bearer key when OPEN_SKYDIVE_API_KEY is set', async () => {
    assert.equal((await s.api('GET', '/health')).status, 200);
    assert.equal((await s.api('GET', '/v1/agents')).status, 401);
    const ok = await s.api('GET', '/v1/agents', undefined, { headers: { authorization: 'Bearer test-key-123' } });
    assert.equal(ok.status, 200);
    const ok2 = await s.api('GET', '/v1/agents', undefined, { headers: { 'x-api-key': 'test-key-123' } });
    assert.equal(ok2.status, 200);
  });
});
