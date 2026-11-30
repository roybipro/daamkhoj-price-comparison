/* Tests for the live visual agent feed: `.claude/agents/*.md` discovery, SSE streaming,
   read-only probes, loopback/token security on POST /api/agents/event, and shipped UI assets. */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createAgentFeed, isLoopbackAddress, loadClaudeSubagents, parseAgentMarkdown } from '../server/agent-feed.mjs';
import { createApi } from '../server/api.mjs';
import { createPriceIndex } from '../server/price-index.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = Date.parse('2026-11-29T12:00:00Z');

const entry = (shop, name, price) => ({
  shop,
  url: `https://${shop}/product/${name.toLowerCase().replace(/\W+/g, '-')}`,
  name,
  price,
  inStock: true,
  checkedAt: '2026-11-29T08:00:00.000Z'
});

test('every .claude/agents/*.md file is discovered with its model, colour and write scope', async () => {
  const agents = await loadClaudeSubagents(root);
  const byId = Object.fromEntries(agents.map(item => [item.id, item]));
  for (const name of ['site-checker', 'crawl-monitor', 'matching-auditor', 'test-writer', 'docs-writer']) {
    assert.ok(byId[name], `missing subagent ${name}`);
    assert.equal(byId[name].tier, 'claude-subagent');
    assert.match(byId[name].hex, /^#[0-9a-f]{6}$/i);
  }
  assert.equal(byId['site-checker'].model, 'haiku');
  assert.equal(byId['site-checker'].canWrite, 'No (read-only)');
  assert.equal(byId['test-writer'].canWrite, 'Only tests/ & package.json');
  assert.equal(byId['docs-writer'].canWrite, 'Only README.md & docs/');

  const custom = parseAgentMarkdown('---\nname: custom-bot\ndescription: Checks stock\ntools: Read, Bash\nmodel: haiku\ncolor: orange\n---\nBody', 'custom-bot');
  assert.equal(custom.id, 'custom-bot');
  assert.equal(custom.color, 'orange');
  assert.deepEqual(custom.tools, ['Read', 'Bash']);
});

test('the ring buffer caps memory at 100 events and strips control characters', async () => {
  const feed = createAgentFeed({ rootDir: root, now: () => NOW });
  for (let i = 1; i <= 115; i++) {
    feed.emit({ agent: 'crawl-monitor', status: 'ok', summary: `Run #${i}\u0000checked` });
  }
  const snap = await feed.snapshot();
  assert.equal(snap.events.length, 100);
  /* Newest event comes first; oldest 15 were dropped. */
  assert.equal(snap.events[0].summary, 'Run #115 checked');
  assert.equal(snap.events.at(-1).summary, 'Run #16 checked');
  const monitor = snap.agents.find(a => a.id === 'crawl-monitor');
  assert.equal(monitor.stats.runs, 115);
});

test('POST /api/agents/event accepts direct loopback or bearer token, and refuses proxied or remote callers', async () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('203.0.113.9'), false);

  const feed = createAgentFeed({ rootDir: root, token: 'secret-feed-token', now: () => NOW });
  const api = createApi({ liveSearch: null, agentFeed: feed });

  const postEvent = ({ remoteAddress = '127.0.0.1', headers = {}, body = { agent: 'site-checker', summary: 'Checked health' } } = {}) =>
    new Promise(resolve => {
      const payload = JSON.stringify(body);
      const listeners = {};
      const req = {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        socket: { remoteAddress },
        on(ev, fn) {
          listeners[ev] = fn;
          if (ev === 'end') {
            queueMicrotask(() => {
              listeners.data?.(Buffer.from(payload));
              listeners.end?.();
            });
          }
          return this;
        }
      };
      const res = {
        writeHead(status) { this.status = status; },
        end(text) { resolve({ status: this.status, body: JSON.parse(text) }); }
      };
      api(req, res, new URL('http://localhost/api/agents/event'));
    });

  /* Direct local CLI without proxy headers succeeds. */
  const localOk = await postEvent({ remoteAddress: '127.0.0.1' });
  assert.equal(localOk.status, 201);
  assert.equal(localOk.body.event.agent, 'site-checker');

  /* A request forwarded through a reverse proxy (X-Forwarded-For on loopback) is refused without token. */
  const proxiedRejected = await postEvent({
    remoteAddress: '127.0.0.1',
    headers: { 'x-forwarded-for': '198.51.100.42' }
  });
  assert.equal(proxiedRejected.status, 403);

  /* External socket without token is refused. */
  const remoteRejected = await postEvent({ remoteAddress: '198.51.100.42' });
  assert.equal(remoteRejected.status, 403);

  /* External socket with matching bearer token succeeds. */
  const tokenOk = await postEvent({
    remoteAddress: '198.51.100.42',
    headers: { authorization: 'Bearer secret-feed-token' },
    body: { agent: 'matching-auditor', status: 'ok', summary: '0 GPU tier leaks' }
  });
  assert.equal(tokenOk.status, 201);
  assert.equal(tokenOk.body.event.agent, 'matching-auditor');
});

test('GET /api/agents/stream pushes snapshot and live probe events over SSE', async () => {
  const rawIndex = createPriceIndex({
    version: 1,
    shops: {
      'a.bd': {
        crawledAt: '2026-11-29T08:00:00.000Z',
        entries: [
          entry('a.bd', 'Apple iPhone 16 128GB', 81000),
          entry('a.bd', 'AMD Ryzen 5 7600 Processor', 17500),
          entry('a.bd', 'ASUS Dual GeForce RTX 4060 8GB Graphics Card', 47500)
        ]
      },
      'b.bd': {
        crawledAt: '2026-11-29T08:00:00.000Z',
        entries: [
          entry('b.bd', 'Apple iPhone 16 128GB', 82500),
          entry('b.bd', 'MSI GeForce RTX 4060 Ti 8GB Graphics Card', 58000)
        ]
      }
    }
  }, { now: () => NOW });

  const searchFn = async (q, opts) => rawIndex.search(q, opts);
  searchFn.index = async () => rawIndex;

  const feed = createAgentFeed({
    rootDir: root,
    searchIndex: searchFn,
    advise: async () => ({ total: 73070, parts: new Array(7).fill({}) }),
    now: () => NOW
  });
  const api = createApi({ liveSearch: null, searchIndex: searchFn, agentFeed: feed });

  const server = createServer((req, res) => api(req, res, new URL(req.url, 'http://127.0.0.1')));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const controller = new AbortController();
  try {
    const streamRes = await fetch(`http://127.0.0.1:${port}/api/agents/stream`, { signal: controller.signal });
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get('content-type') ?? '', /^text\/event-stream/);

    const reader = streamRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const readUntil = async marker => {
      while (!buffer.includes(marker)) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }
    };

    await readUntil('event: snapshot');
    assert.match(buffer, /"id":"site-checker"/);

    /* Trigger both read-only probes and verify SSE broadcasts arrive in real time. */
    const probeSite = await fetch(`http://127.0.0.1:${port}/api/agents/probe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'site-checker' })
    });
    assert.equal(probeSite.status, 200);
    const probeBody = await probeSite.json();
    assert.equal(probeBody.ok, true);

    const probeAudit = await fetch(`http://127.0.0.1:${port}/api/agents/probe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'matching-auditor' })
    });
    assert.equal(probeAudit.status, 200);
    const auditBody = await probeAudit.json();
    assert.equal(auditBody.ok, true);
    assert.equal(auditBody.tiLeakCount, 0);

    await readUntil('Audit clean: 0 Ti tier leaks');
    assert.match(buffer, /event: activity/);
    assert.match(buffer, /gaming build ৳73,070/);
  } finally {
    controller.abort();
    feed.closeAll();
    rawIndex.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('dist/agents.html is marked noindex, links existing assets, and uses no banned phrases', async () => {
  const html = await readFile(path.join(root, 'dist', 'agents.html'), 'utf8');
  const js = await readFile(path.join(root, 'dist', 'js', 'agents-feed.js'), 'utf8');
  assert.match(html, /<meta name="robots" content="noindex">/);
  assert.match(html, /role="img"/);
  assert.match(html, /aria-live="polite"/);
  for (const banned of ['market average', 'Market average', 'over average', "Today's best deals", 'right now', 'Trade licence']) {
    assert.ok(!html.includes(banned), `agents.html contains "${banned}"`);
    assert.ok(!js.includes(banned), `agents-feed.js contains "${banned}"`);
  }
});
