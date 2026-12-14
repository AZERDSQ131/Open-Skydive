import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { openSse, readNdjson, sleep, startServer, waitFor } from './helpers.ts';
import type { TestServer } from './helpers.ts';

async function createMockAgent(s: TestServer, name: string, harnessConfig: Record<string, any> = {}, settings: Record<string, any> = {}) {
  const r = await s.api('POST', '/v1/agents', { name, harness: 'mock', model: 'mock/fast', harnessConfig, settings });
  assert.equal(r.status, 201, r.text);
  return r.data;
}

async function postStream(s: TestServer, threadId: string, body: any): Promise<any[]> {
  const res = await fetch(`${s.url}/v1/threads/${threadId}/messages?stream=1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /application\/x-ndjson/);
  return readNdjson(res);
}

describe('Turns: mock harness streaming, persistence, queue, interrupts, permissions', () => {
  let s: TestServer;
  before(async () => {
    s = await startServer();
  });
  after(async () => {
    await s.stop();
  });

  it('streams a full run as NDJSON and persists messages', async () => {
    const agent = await createMockAgent(s, 'Streamer', { reply: 'Hello from the mock harness, streaming fast!', chunkDelayMs: 0, chunkSize: 8, tool: true, reasoning: 'thinking…' });
    const thread = (await s.api('POST', '/v1/threads', { agentId: agent.id })).data;
    const lines = await postStream(s, thread.id, { text: 'Say hello' });
    assert.equal(lines[0].type, 'accepted');
    assert.equal(lines[0].data, undefined);
    assert.ok(lines[0].runId);
    const types = lines.map((l) => l.type);
    for (const t of ['message.created', 'run.started', 'message.started', 'reasoning.started', 'reasoning.delta', 'reasoning.ended', 'tool.started', 'tool.completed', 'text.started', 'text.delta', 'text.ended', 'usage', 'run.completed']) {
      assert.ok(types.includes(t), `missing event ${t} in ${types.join(',')}`);
    }
    // seq must be strictly increasing after accepted
    const seqs = lines.slice(1).map((l) => l.seq);
    for (let i = 1; i < seqs.length; i++) assert.ok(seqs[i] > seqs[i - 1], 'seq must be monotonic');
    // terminal event is last
    assert.equal(types[types.length - 1], 'run.completed');
    const done = lines[lines.length - 1];
    assert.equal(done.data.status, 'succeeded');
    assert.equal(done.data.message.text, 'Hello from the mock harness, streaming fast!');
    assert.equal(done.data.message.parts.filter((p: any) => p.type === 'tool').length, 1);
    assert.equal(done.data.message.parts.filter((p: any) => p.type === 'reasoning').length, 1);
    assert.equal(typeof done.data.ttftMs, 'number');
    assert.equal(typeof done.data.dispatchMs, 'number');
    assert.ok(done.data.durationMs >= 0);
    assert.ok(done.data.usage.output > 0);

    const msgs = (await s.api('GET', `/v1/threads/${thread.id}/messages`)).data;
    assert.equal(msgs.data.length, 2);
    assert.equal(msgs.data[0].role, 'user');
    assert.equal(msgs.data[0].text, 'Say hello');
    assert.equal(msgs.data[1].role, 'assistant');
    assert.equal(msgs.data[1].status, 'complete');
    assert.equal(msgs.data[1].text, 'Hello from the mock harness, streaming fast!');
    const tool = msgs.data[1].parts.find((p: any) => p.type === 'tool');
    assert.equal(tool.status, 'completed');
    assert.equal(tool.name, 'read');

    // Thread auto-title and idle state
    const t = (await s.api('GET', `/v1/threads/${thread.id}`)).data;
    assert.equal(t.title, 'Say hello');
    assert.equal(t.busy, false);
    assert.equal(t.activeRunId, null);
    assert.equal(t.lastMessage.id, msgs.data[1].id);

    // Run record persisted with timings & session
    const runs = (await s.api('GET', `/v1/threads/${thread.id}/runs`)).data.data;
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, 'succeeded');
    assert.equal(runs[0].harness, 'mock');
    assert.equal(runs[0].model, 'mock/fast');
    assert.ok(runs[0].ttftMs !== null);
    const run = await s.api('GET', `/v1/runs/${runs[0].id}`);
    assert.equal(run.data.id, runs[0].id);
  });

  it('streams thread events over SSE with replay + Last-Event-ID and live updates', async () => {
    const agent = await createMockAgent(s, 'SSE Agent', { reply: 'SSE works', chunkDelayMs: 0 });
    const thread = (await s.api('POST', '/v1/threads', { agentId: agent.id })).data;

    // Live listener opened before posting.
    const sse = await openSse(`${s.url}/v1/threads/${thread.id}/events`, { count: 100, timeoutMs: 2500 });
    await sleep(80);
    const res = await s.api('POST', `/v1/threads/${thread.id}/messages`, { text: 'Hello SSE' });
    assert.equal(res.status, 202, res.text);
    assert.equal(res.data.queued, false);
    const events = await waitFor(async () => {
      const done = sse.events.find((e) => e.type === 'run.completed');
      return done ? sse.events : null;
    }, 4000, 30);
    assert.equal(events.find((e) => e.type === 'run.completed').data.runId, res.data.runId);
    const types = events.map((e) => e.type);
    assert.ok(types.includes('message.created'));
    assert.ok(types.includes('text.delta'));
    sse.close();

    // Replay with since=0
    const replay = await openSse(`${s.url}/v1/threads/${thread.id}/events?since=0&follow=0`, { timeoutMs: 3000 });
    const replayed = await replay.done;
    assert.ok(replayed.length >= 6);
    assert.equal(replayed[0].seq, 1);
    for (let i = 1; i < replayed.length; i++) assert.ok(replayed[i].seq > replayed[i - 1].seq);
    assert.equal(replayed.find((e) => e.type === 'run.completed').data.message.text, 'SSE works');

    // Replay with Last-Event-ID skips already-seen events.
    const lastSeq = replayed[replayed.length - 2].seq;
    const res2 = await fetch(`${s.url}/v1/threads/${thread.id}/events?follow=0`, { headers: { 'Last-Event-ID': String(lastSeq) } });
    const text2 = await res2.text();
    const dataLines = text2.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
    assert.equal(dataLines.length, 1);
    assert.equal(dataLines[0].type, 'run.completed');
    assert.ok(dataLines[0].seq > lastSeq);

    // Messages list pagination
    const page1 = await s.api('GET', `/v1/threads/${thread.id}/messages?limit=1`);
    assert.equal(page1.data.data.length, 1);
    assert.equal(page1.data.hasMore, true);
    assert.equal(page1.data.data[0].role, 'assistant');
    const page2 = await s.api('GET', `/v1/threads/${thread.id}/messages?limit=5&before=${page1.data.data[0].seq}`);
    assert.equal(page2.data.data.length, 1);
    assert.equal(page2.data.data[0].role, 'user');
  });

  it('queues messages while a run is active and drains them in order', async () => {
    const agent = await createMockAgent(s, 'Queue Agent', { reply: 'x'.repeat(160), chunkDelayMs: 25, chunkSize: 10 });
    const thread = (await s.api('POST', '/v1/threads', { agentId: agent.id })).data;
    const r1 = await s.api('POST', `/v1/threads/${thread.id}/messages`, { text: 'first' });
    assert.equal(r1.status, 202);
    assert.equal(r1.data.queued, false);
    const r2 = await s.api('POST', `/v1/threads/${thread.id}/messages`, { text: 'second' });
    assert.equal(r2.data.queued, true);
    const r3 = await s.api('POST', `/v1/threads/${thread.id}/messages`, { text: 'third' });
    assert.equal(r3.data.queued, true);
    const busyThread = (await s.api('GET', `/v1/threads/${thread.id}`)).data;
    assert.equal(busyThread.busy, true);

    const outcome = await waitFor(async () => {
      const runs = (await s.api('GET', `/v1/threads/${thread.id}/runs`)).data.data;
      const all = runs.find((r: any) => r.id === r1.data.runId) && runs.find((r: any) => r.id === r2.data.runId) && runs.find((r: any) => r.id === r3.data.runId);
      const done = runs.every((r: any) => r.status === 'succeeded');
      return all && done ? runs : null;
    }, 8000, 60);
    assert.equal(outcome.length, 3);
    const msgs = (await s.api('GET', `/v1/threads/${thread.id}/messages`)).data.data;
    assert.deepEqual(msgs.map((m: any) => `${m.role}:${m.text}`), [
      'user:first',
      `assistant:${'x'.repeat(160)}`,
      'user:second',
      `assistant:${'x'.repeat(160)}`,
      'user:third',
      `assistant:${'x'.repeat(160)}`,
    ]);
    const idle = (await s.api('GET', `/v1/threads/${thread.id}`)).data;
    assert.equal(idle.busy, false);
    const seqs = msgs.map((m: any) => m.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  });

  it('interrupts an active run, persists interrupted state and continues with queued work', async () => {
    const agent = await createMockAgent(s, 'Interrupt Agent', { reply: 'y'.repeat(120), chunkDelayMs: 20, chunkSize: 4 });
    const thread = (await s.api('POST', '/v1/threads', { agentId: agent.id })).data;
    const r1 = await s.api('POST', `/v1/threads/${thread.id}/messages`, { text: 'long task' });
    assert.equal(r1.data.queued, false);
    await sleep(150);
    const r2 = await s.api('POST', `/v1/threads/${thread.id}/messages`, { text: 'queued after' });
    assert.equal(r2.data.queued, true);
    const interrupt = await s.api('POST', `/v1/threads/${thread.id}/interrupt`);
    assert.equal(interrupt.status, 200);
    assert.equal(interrupt.data.interrupted, true);
    assert.equal(interrupt.data.runId, r1.data.runId);

    const outcome = await waitFor(async () => {
      const runs = (await s.api('GET', `/v1/threads/${thread.id}/runs`)).data.data;
      const a = runs.find((r: any) => r.id === r1.data.runId);
      const b = runs.find((r: any) => r.id === r2.data.runId);
      return a && b && a.status !== 'running' && b.status === 'succeeded' ? { a, b } : null;
    }, 8000, 50);
    assert.equal(outcome.a.status, 'interrupted');
    const msgs = (await s.api('GET', `/v1/threads/${thread.id}/messages`)).data.data;
    const firstAssistant = msgs.find((m: any) => m.runId === r1.data.runId && m.role === 'assistant');
    assert.equal(firstAssistant.status, 'interrupted');
    assert.ok(firstAssistant.text.length < 120);
    const secondAssistant = msgs.find((m: any) => m.runId === r2.data.runId && m.role === 'assistant');
    assert.equal(secondAssistant.status, 'complete');
    assert.equal(secondAssistant.text.length, 120);
    const noop = await s.api('POST', `/v1/threads/${thread.id}/interrupt`);
    assert.equal(noop.data.interrupted, false);
  });

  it('surfaces permission requests over NDJSON and accepts a manual decision', async () => {
    const agent = await createMockAgent(
      s,
      'Permission Agent 2',
      { reply: 'Executed after approval', chunkDelayMs: 0, permission: { action: 'shell', resources: ['echo hi'] } },
      { autoApprove: false },
    );
    const thread = (await s.api('POST', '/v1/threads', { agentId: agent.id })).data;
    const res = fetch(`${s.url}/v1/threads/${thread.id}/messages?stream=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Run shell' }),
    });
    // Poll thread events via SSE replay since=0 until permission.requested shows up.
    const permEvent = await waitFor(async () => {
      const r = await fetch(`${s.url}/v1/threads/${thread.id}/events?since=0&follow=0`);
      const lines = (await r.text()).split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
      return lines.find((e) => e.type === 'permission.requested') || null;
    }, 4000, 30);
    assert.equal(permEvent.data.action, 'shell');
    assert.deepEqual(permEvent.data.resources, ['echo hi']);
    // Wrong id → 404
    const bad = await s.api('POST', `/v1/threads/${thread.id}/permissions/perm_nope`, { decision: 'allow' });
    assert.equal(bad.status, 404);
    const reply = await s.api('POST', `/v1/threads/${thread.id}/permissions/${permEvent.data.requestId}`, { decision: 'allow' });
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.data.ok, true);
    const lines = await readNdjson(await res);
    const done = lines.find((l) => l.type === 'run.completed');
    assert.ok(done, 'run should complete after permission');
    assert.equal(done.data.message.text, 'Executed after approval');
    const resolved = lines.find((l) => l.type === 'permission.resolved');
    assert.equal(resolved.data.decision, 'allow');
    assert.equal(resolved.data.auto, false);
  });

  it('auto-approves permission requests by default', async () => {
    const agent = await createMockAgent(s, 'Auto Approve Agent', { reply: 'Auto approved', chunkDelayMs: 0, permission: true });
    const thread = (await s.api('POST', '/v1/threads', { agentId: agent.id })).data;
    const lines = await postStream(s, thread.id, { text: 'go' });
    const requested = lines.find((l) => l.type === 'permission.requested');
    const resolved = lines.find((l) => l.type === 'permission.resolved');
    assert.ok(requested && resolved);
    assert.equal(resolved.data.auto, true);
    assert.equal(resolved.data.decision, 'allow');
    assert.equal(lines[lines.length - 1].data.message.text, 'Auto approved');
  });

  it('reports harness failures as run.failed', async () => {
    const agent = await createMockAgent(s, 'Failing Agent', { fail: 'boom from harness' });
    const thread = (await s.api('POST', '/v1/threads', { agentId: agent.id })).data;
    const lines = await postStream(s, thread.id, { text: 'fail please' });
    const last = lines[lines.length - 1];
    assert.equal(last.type, 'run.failed');
    assert.match(last.data.error, /boom from harness/);
    assert.equal(last.data.message.status, 'failed');
    const msgs = (await s.api('GET', `/v1/threads/${thread.id}/messages`)).data.data;
    assert.equal(msgs[1].status, 'failed');
    assert.match(msgs[1].error, /boom from harness/);
    const t = (await s.api('GET', `/v1/threads/${thread.id}`)).data;
    assert.equal(t.busy, false);
    const usage = await s.api('GET', `/v1/usage?days=7&agentId=${agent.id}`);
    assert.equal(usage.data.totals.runs, 1);
    assert.equal(usage.data.totals.failed, 1);
  });

  it('wait=1 returns the final assistant message', async () => {
    const agent = await createMockAgent(s, 'Wait Agent', { reply: 'Final answer', chunkDelayMs: 0 });
    const thread = (await s.api('POST', '/v1/threads', { agentId: agent.id })).data;
    const res = await s.api('POST', `/v1/threads/${thread.id}/messages?wait=1`, { text: 'answer me' });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.data.status, 'succeeded');
    assert.equal(res.data.message.text, 'Final answer');
    assert.equal(res.data.assistantMessageId, res.data.message.id);
    assert.equal(res.data.userMessage.text, 'answer me');
  });

  it('validates message payloads', async () => {
    const agent = await createMockAgent(s, 'Validation Agent', { reply: 'ok' });
    const thread = (await s.api('POST', '/v1/threads', { agentId: agent.id })).data;
    const empty = await s.api('POST', `/v1/threads/${thread.id}/messages`, { text: '   ' });
    assert.equal(empty.status, 400);
    const missingThread = await s.api('POST', '/v1/threads/thr_nope/messages', { text: 'hi' });
    assert.equal(missingThread.status, 404);
  });

  it('delegates work to a subagent and posts the result back to the parent thread', async () => {
    const parent = await createMockAgent(s, 'Lead Agent', { reply: 'Parent ack', chunkDelayMs: 0 });
    const helper = await createMockAgent(s, 'Helper Agent', { reply: 'Helper result: 42', chunkDelayMs: 0 });
    const thread = (await s.api('POST', '/v1/threads', { agentId: parent.id })).data;
    const res = await s.api('POST', `/v1/threads/${thread.id}/delegate`, { agentId: helper.id, text: 'Compute the answer', wait: true });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.data.status, 'succeeded');
    assert.equal(res.data.result.text, 'Helper result: 42');
    assert.equal(res.data.thread.kind, 'subagent');
    assert.equal(res.data.thread.parentThreadId, thread.id);

    const parentMsgs = (await s.api('GET', `/v1/threads/${thread.id}/messages`)).data.data;
    assert.equal(parentMsgs.length, 1);
    assert.equal(parentMsgs[0].role, 'assistant');
    assert.equal(parentMsgs[0].agentId, helper.id);
    assert.equal(parentMsgs[0].text, 'Helper result: 42');
    assert.equal(parentMsgs[0].metadata.subagent.threadId, res.data.thread.id);
    assert.equal(parentMsgs[0].metadata.subagent.status, 'succeeded');
  });

  it('starts a dreaming run', async () => {
    const agent = await createMockAgent(s, 'Dreamer', { reply: 'No changes.' });
    const res = await s.api('POST', `/v1/agents/${agent.id}/memory/dream`);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.data.thread.kind, 'dream');
    const outcome = await waitFor(async () => {
      const msgs = (await s.api('GET', `/v1/threads/${res.data.thread.id}/messages`)).data.data;
      return msgs.length === 2 && msgs[1].status === 'complete' ? msgs : null;
    }, 4000, 40);
    assert.match(outcome[0].text, /Dreaming/);
    assert.equal(outcome[1].text, 'No changes.');
  });

  it('accepts inbound webhook channel messages', async () => {
    const agent = await createMockAgent(s, 'Webhook Agent', { reply: 'Webhook received', chunkDelayMs: 0 });
    const res = await s.api('POST', `/v1/channels/webhook/${agent.handle}`, { text: 'Ticket #12 created', userId: 'u1', channel: 'email' });
    assert.equal(res.status, 202, res.text);
    assert.equal(res.data.agentId, agent.id);
    const msgs = await waitFor(async () => {
      const m = (await s.api('GET', `/v1/threads/${res.data.threadId}/messages`)).data.data;
      return m.length === 2 && m[1].status === 'complete' ? m : null;
    }, 4000, 40);
    assert.equal(msgs[1].text, 'Webhook received');
    const t = (await s.api('GET', `/v1/threads/${res.data.threadId}`)).data;
    assert.equal(t.kind, 'webhook');
    assert.equal(t.channel, 'email');
  });

  it('lists threads with previews and search finds messages', async () => {
    const list = await s.api('GET', '/v1/threads?limit=5');
    assert.ok(list.data.data.length > 0);
    assert.ok(list.data.data[0].lastMessage);
    const search = await s.api('GET', '/v1/search?q=Webhook');
    assert.ok(search.data.messages.length >= 1);
    assert.ok(search.data.messages[0].messageId);
    const sys = await s.api('GET', '/v1/events?types=feed&follow=0');
    assert.equal(sys.status, 200);
  });
});
