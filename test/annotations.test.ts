import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, waitFor } from './helpers.ts';
import type { TestServer } from './helpers.ts';
import { clearAnnotations } from '../src/annotations.ts';

describe('Screen annotations API + SSE', () => {
  let s: TestServer;

  before(async () => {
    clearAnnotations();
    s = await startServer();
  });

  after(async () => {
    await s.stop();
    clearAnnotations();
  });

  it('draws, lists, streams updates and clears annotations', async () => {
    const sseRes = await fetch(`${s.url}/v1/events?types=annotations`, { headers: { accept: 'text/event-stream' } });
    const reader = sseRes.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const updates: any[] = [];
    let stopped = false;
    const pump = (async () => {
      try {
        while (!stopped) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const frame = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const line = frame.split('\n').find((l) => l.startsWith('data: '));
            if (line) {
              try {
                updates.push(JSON.parse(line.slice(6)));
              } catch {}
            }
          }
        }
      } catch {}
    })();

    const created = await s.api('POST', '/v1/annotations', {
      shapes: [
        { kind: 'arrow', from_x: 100, from_y: 150, to_x: 500, to_y: 300 },
        { kind: 'text', x: 520, y: 260, text: 'Clique ici' },
      ],
    });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.data.data.length, 2);
    const list = (await s.api('GET', '/v1/annotations')).data;
    assert.equal(list.count, 2);
    assert.equal(list.data[0].kind, 'arrow');
    assert.equal(list.data[1].text, 'Clique ici');

    await waitFor(async () => updates.some((e) => e.type === 'annotations.updated' && e.data.annotations.length === 2), 4000, 20);

    const bad = await s.api('POST', '/v1/annotations', { kind: 'arrow', from_x: 'nope', from_y: 0, to_x: 1, to_y: 1 });
    assert.equal(bad.status, 400);

    const oneId = list.data[0].id;
    const one = await s.api('DELETE', `/v1/annotations/${oneId}`);
    assert.equal(one.data.cleared, 1);
    assert.equal(one.data.annotations.length, 1);
    await waitFor(async () => updates.some((e) => e.type === 'annotations.updated' && e.data.annotations.length === 1), 4000, 20);

    const all = await s.api('DELETE', '/v1/annotations');
    assert.equal(all.data.cleared, 1);
    assert.equal(all.data.annotations.length, 0);
    await waitFor(async () => updates.some((e) => e.type === 'annotations.updated' && e.data.annotations.length === 0), 4000, 20);

    stopped = true;
    await reader.cancel().catch(() => {});
    await pump;
  });

  it('auto-erases temporary annotations after ttl_ms', async () => {
    const created = await s.api('POST', '/v1/annotations', { kind: 'text', x: 10, y: 20, text: 'temporary', ttl_ms: 80 });
    assert.equal(created.status, 201, created.text);
    assert.equal((await s.api('GET', '/v1/annotations')).data.count, 1);
    await waitFor(async () => {
      const out = (await s.api('GET', '/v1/annotations')).data;
      return out.count === 0 ? out : null;
    }, 3000, 30);
    assert.equal((await s.api('GET', '/v1/annotations')).data.count, 0);
  });
});
