/* Live feed of DaamKhoj agents, subagents and background workers.
   Reads `.claude/agents/*.md` so new or edited subagents appear automatically, keeps a small
   fixed ring buffer of activity events (~30 KB max), streams live updates over Server-Sent Events
   (`GET /api/agents/stream`), runs safe read-only probes (`POST /api/agents/probe`), and accepts
   local CLI agent events (`POST /api/agents/event`) from loopback or a bearer token.
   Never records visitor addresses, raw shopper queries or credentials. */

import { timingSafeEqual } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_EVENTS = 100;
const MAX_CLIENTS = 25;
const MAX_POST_BYTES = 16 * 1024;
const HEARTBEAT_MS = 25_000;
const VALID_STATUS = new Set(['running', 'ok', 'warn', 'error', 'idle']);

const COLOUR_HEX = {
  green: '#4cd08a',
  emerald: '#4cd08a',
  cyan: '#38bdf8',
  sky: '#60a5fa',
  blue: '#5b8def',
  purple: '#b388ff',
  violet: '#a78bfa',
  yellow: '#f5b942',
  amber: '#f0915a',
  orange: '#fb923c',
  pink: '#f472b6',
  teal: '#2dd4bf',
  lime: '#84cc16',
  red: '#f07a7a'
};

const COORDINATORS = [
  {
    id: 'antigravity',
    name: 'Antigravity',
    tier: 'coordinator',
    parent: null,
    model: 'gemini',
    color: 'emerald',
    hex: COLOUR_HEX.emerald,
    canWrite: 'src/, tests/, shared docs',
    tools: ['TypeScript UI', 'Browser subagent', 'Node test runner', 'GitHub PRs'],
    description: 'Owns src/ pages, styles, accessibility, visual design, and live browser verification on port 5173.'
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    tier: 'coordinator',
    parent: null,
    model: 'opus / sonnet',
    color: 'amber',
    hex: COLOUR_HEX.amber,
    canWrite: 'server/, tools/, workflows, data/',
    tools: ['Node server', 'Sitemap crawler', 'SQLite index', 'Render deploys'],
    description: 'Owns server/, crawler, product matching, price history, MCP endpoint, and Render deployments on port 5174.'
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    tier: 'coordinator',
    parent: null,
    model: 'multi-model',
    color: 'violet',
    hex: COLOUR_HEX.violet,
    canWrite: 'Bug reports & targeted PRs',
    tools: ['Static analysis', 'Matching probes', 'Regression reproduction'],
    description: 'Audits matching edge cases and UI sorting invariants from an isolated worktree on port 5175.'
  }
];

const ANTIGRAVITY_SUBAGENTS = [
  {
    id: 'browser',
    name: 'browser',
    tier: 'antigravity-subagent',
    parent: 'antigravity',
    model: 'flash',
    color: 'sky',
    hex: COLOUR_HEX.sky,
    canWrite: 'No (sandboxed webview)',
    tools: ['DOM inspection', 'Viewport testing', 'Screenshots'],
    description: 'Navigates and tests live DaamKhoj pages across desktop and mobile viewports, verifying interactive flows and themes.'
  },
  {
    id: 'research',
    name: 'research',
    tier: 'antigravity-subagent',
    parent: 'antigravity',
    model: 'inherit',
    color: 'teal',
    hex: COLOUR_HEX.teal,
    canWrite: 'No (read-only sandbox)',
    tools: ['Read', 'Grep', 'Glob'],
    description: 'Surveys repository modules, endpoints, and test coverage in an isolated read-only context.'
  },
  {
    id: 'flutter_a11y_agent',
    name: 'a11y-auditor',
    tier: 'antigravity-subagent',
    parent: 'antigravity',
    model: 'inherit',
    color: 'lime',
    hex: COLOUR_HEX.lime,
    canWrite: 'No (audit report)',
    tools: ['WCAG checks', 'Focus order', 'Contrast & ARIA'],
    description: 'Reviews landmarks, keyboard focus indicators, accessible names, and reduced-motion compliance.'
  },
  {
    id: 'image-generator',
    name: 'image-generator',
    tier: 'antigravity-subagent',
    parent: 'antigravity',
    model: 'inherit',
    color: 'pink',
    hex: COLOUR_HEX.pink,
    canWrite: 'Assets only',
    tools: ['SVG & raster asset generation'],
    description: 'Generates and refines icons, badges, and visual assets when UI work needs custom graphics.'
  }
];

const RUNTIME_WORKERS = [
  {
    id: 'index-puller',
    name: 'index-puller',
    tier: 'runtime-worker',
    parent: 'claude-code',
    model: 'server worker',
    color: 'blue',
    hex: COLOUR_HEX.blue,
    canWrite: 'SQLite search cache & disk list',
    tools: ['watchIndexFile', 'pullIndexFile', 'pullHistoryFile'],
    description: 'Loads the crawled price list into SQLite and checks hourly with ETag headers for newer crawls without restarting.'
  },
  {
    id: 'freshener',
    name: 'freshener',
    tier: 'runtime-worker',
    parent: 'claude-code',
    model: 'server worker',
    color: 'yellow',
    hex: COLOUR_HEX.yellow,
    canWrite: 'In-memory / SQLite offer prices',
    tools: ['freshenOrder', 'createFreshener'],
    description: 'Re-reads shop pages behind two home-page products each minute between twice-daily crawls.'
  },
  {
    id: 'rechecker',
    name: 'rechecker',
    tier: 'runtime-worker',
    parent: 'claude-code',
    model: 'server worker',
    color: 'green',
    hex: COLOUR_HEX.green,
    canWrite: 'Live offer price & stock status',
    tools: ['fetchPublic', 'robots.txt', 'readPage'],
    description: 'Re-checks stale product pages directly on Bangladeshi shop sites so prices and stock flags stay accurate.'
  },
  {
    id: 'advisor',
    name: 'advisor',
    tier: 'runtime-worker',
    parent: 'claude-code',
    model: 'server worker',
    color: 'purple',
    hex: COLOUR_HEX.purple,
    canWrite: 'No (read-only planner)',
    tools: ['adviseBuild', 'socket & DDR rules'],
    description: 'Plans compatible in-stock PC builds within a shopper budget for gaming, editing, or office workloads.'
  },
  {
    id: 'mcp-server',
    name: 'mcp-server',
    tier: 'runtime-worker',
    parent: 'claude-code',
    model: 'JSON-RPC 2.0',
    color: 'cyan',
    hex: COLOUR_HEX.cyan,
    canWrite: 'No (read-only /mcp)',
    tools: ['compare_prices', 'list_shops'],
    description: 'Answers external AI agents over Model Context Protocol at POST /mcp using the live Bangladeshi price list.'
  }
];

function cleanText(value, maxLen = 180) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function writeScopeForClaudeAgent(name, tools) {
  if (name === 'test-writer') return 'Only tests/ & package.json';
  if (name === 'docs-writer') return 'Only README.md & docs/';
  if (name === 'matching-auditor') return 'Scratchpad scripts only';
  if (!tools.some(tool => tool === 'Edit' || tool === 'Write')) return 'No (read-only)';
  return 'Scoped files';
}

/** Parses `.claude/agents/*.md` frontmatter without external YAML packages. */
export function parseAgentMarkdown(markdown, fallbackName = 'agent') {
  const match = String(markdown ?? '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const meta = {};
  if (match) {
    for (const line of match[1].split(/\r?\n/)) {
      const colon = line.indexOf(':');
      if (colon <= 0) continue;
      const key = line.slice(0, colon).trim();
      const val = line.slice(colon + 1).trim().replace(/^['"]|['"]$/g, '');
      if (key) meta[key] = val;
    }
  }
  const id = cleanText(meta.name || fallbackName, 48).toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  const tools = String(meta.tools ?? '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
  const color = cleanText(meta.color || 'green', 20).toLowerCase();
  return {
    id,
    name: id,
    tier: 'claude-subagent',
    parent: 'claude-code',
    sharedWith: 'antigravity',
    model: cleanText(meta.model || 'sonnet', 32),
    color,
    hex: COLOUR_HEX[color] || COLOUR_HEX.green,
    canWrite: writeScopeForClaudeAgent(id, tools),
    tools,
    description: cleanText(meta.description || 'Specialized DaamKhoj subagent.', 260),
    sourceFile: `.claude/agents/${fallbackName}.md`
  };
}

export async function loadClaudeSubagents(rootDir = DEFAULT_ROOT) {
  const folder = path.join(rootDir, '.claude', 'agents');
  let entries;
  try {
    entries = await readdir(folder, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = entries
    .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
    .map(entry => entry.name)
    .sort();
  const parsed = await Promise.all(files.map(async file => {
    const raw = await readFile(path.join(folder, file), 'utf8');
    return parseAgentMarkdown(raw, file.replace(/\.md$/, ''));
  }));
  return parsed;
}

export function isLoopbackAddress(address) {
  const clean = String(address ?? '').trim().toLowerCase();
  return clean === '127.0.0.1' || clean === '::1' || clean === '::ffff:127.0.0.1';
}

function validBearerToken(headerValue, expectedToken) {
  const expected = String(expectedToken ?? '').trim();
  if (!expected) return false;
  const match = String(headerValue ?? '').match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const actualBuf = Buffer.from(match[1].trim(), 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  res.end(JSON.stringify(body));
}

function readJsonBody(req, maxBytes = MAX_POST_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) reject(new Error('too large'));
      else chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', reject);
  });
}

export function createAgentFeed({
  rootDir = DEFAULT_ROOT,
  searchIndex = null,
  advise = null,
  token = '',
  clientHeader = '',
  allowSnapshot = () => true,
  allowStream = () => true,
  allowProbe = () => true,
  now = Date.now
} = {}) {
  let rosterPromise = null;
  let nextEventId = 1;
  const events = [];
  const statsByAgent = new Map();
  const clients = new Set();

  function getRoster() {
    if (!rosterPromise) {
      rosterPromise = loadClaudeSubagents(rootDir).then(claudeSubagents => [
        ...COORDINATORS,
        ...claudeSubagents,
        ...ANTIGRAVITY_SUBAGENTS,
        ...RUNTIME_WORKERS
      ]);
    }
    return rosterPromise;
  }

  function broadcast(eventName, payload, id = null) {
    if (!clients.size) return;
    const lines = [];
    if (id !== null) lines.push(`id: ${id}`);
    lines.push(`event: ${eventName}`);
    lines.push(`data: ${JSON.stringify(payload)}`);
    const frame = `${lines.join('\n')}\n\n`;
    for (const client of clients) {
      try {
        client.write(frame);
      } catch {
        clients.delete(client);
      }
    }
  }

  function emit({
    agent,
    status = 'ok',
    summary,
    detail = '',
    source = 'runtime',
    target = '',
    durationMs = null
  } = {}) {
    const agentId = cleanText(agent, 48).toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    const text = cleanText(summary, 180);
    if (!agentId || !text) return null;
    const safeStatus = VALID_STATUS.has(status) ? status : 'ok';
    const ts = new Date(now()).toISOString();
    const event = {
      id: nextEventId++,
      ts,
      agent: agentId,
      status: safeStatus,
      summary: text,
      ...(detail ? { detail: cleanText(detail, 240) } : {}),
      source: cleanText(source, 24) || 'runtime',
      ...(target ? { target: cleanText(target, 48).toLowerCase() } : {}),
      ...(Number.isFinite(durationMs) && durationMs >= 0 ? { durationMs: Math.round(durationMs) } : {})
    };

    if (events.length >= MAX_EVENTS) events.shift();
    events.push(event);

    const prev = statsByAgent.get(agentId) || { runs: 0, lastAt: null, lastStatus: 'idle', lastSummary: '' };
    statsByAgent.set(agentId, {
      runs: prev.runs + (safeStatus === 'running' ? 0 : 1),
      lastAt: ts,
      lastStatus: safeStatus,
      lastSummary: text
    });

    broadcast('activity', event, event.id);
    return event;
  }

  async function currentHealth() {
    try {
      const index = searchIndex?.index ? await searchIndex.index() : null;
      const prices = index?.size ?? 0;
      const updatedAt = index?.updatedAt ?? null;
      const ageHours = updatedAt ? Math.round((now() - Date.parse(updatedAt)) / 360_000) / 10 : null;
      return {
        ok: prices > 0,
        prices,
        shops: index?.shops ?? 0,
        listUpdatedAt: updatedAt,
        listAgeHours: ageHours,
        uptimeSeconds: Math.round(process.uptime()),
        heapMB: Math.round(process.memoryUsage().heapUsed / 1e6)
      };
    } catch {
      return {
        ok: false,
        prices: 0,
        shops: 0,
        listUpdatedAt: null,
        listAgeHours: null,
        uptimeSeconds: Math.round(process.uptime()),
        heapMB: Math.round(process.memoryUsage().heapUsed / 1e6)
      };
    }
  }

  async function snapshot() {
    const [roster, health] = await Promise.all([getRoster(), currentHealth()]);
    const agents = roster.map(agent => {
      const stat = statsByAgent.get(agent.id) || { runs: 0, lastAt: null, lastStatus: 'idle', lastSummary: '' };
      return { ...agent, stats: stat };
    });
    return {
      ok: true,
      serverTime: new Date(now()).toISOString(),
      streamClients: clients.size,
      health,
      agents,
      /* Newest first for immediate rendering. */
      events: [...events].reverse()
    };
  }

  /* Record initial index readiness once on boot so a fresh server has real context. */
  if (searchIndex?.index) {
    void searchIndex.index().then(index => {
      if (index?.size > 0 && events.length === 0) {
        emit({
          agent: 'index-puller',
          status: 'ok',
          summary: `Serving ${index.size.toLocaleString('en-IN')} prices across ${index.shops ?? 0} shops`,
          detail: index.updatedAt ? `Price list updated ${index.updatedAt}` : '',
          source: 'boot'
        });
      }
    }).catch(() => {});
  }

  async function runSiteCheckerProbe() {
    const started = now();
    emit({
      agent: 'site-checker',
      target: 'claude-code',
      status: 'running',
      summary: 'Running read-only health, sample search, and PC build checks…',
      source: 'probe'
    });

    const health = await currentHealth();
    if (!searchIndex) {
      emit({
        agent: 'site-checker',
        status: 'warn',
        summary: 'Price list is not attached on this server instance',
        durationMs: now() - started,
        source: 'probe'
      });
      return { ok: false, health, checks: [] };
    }

    const queries = ['iphone 16', 'ryzen 5 7600', 'rtx 4060'];
    const checks = [];
    for (const query of queries) {
      const qStart = now();
      const ans = await searchIndex(query, { closest: true });
      const offers = (ans.groups ?? []).flatMap(group => group.offers ?? []);
      const buyable = offers.filter(offer => offer.inStock !== false).sort((a, b) => a.price - b.price);
      const shops = new Set(offers.map(offer => offer.shop)).size;
      const best = buyable[0] ?? offers[0] ?? null;
      checks.push({
        query,
        offers: offers.length,
        shops,
        cheapest: best ? best.price : null,
        shop: best ? best.shop : null,
        durationMs: now() - qStart
      });
    }

    let buildSummary = '';
    if (advise) {
      try {
        const bStart = now();
        const plan = await advise({ budget: 80000, use: 'gaming' });
        const partsCount = plan?.parts?.length ?? 0;
        const total = plan?.total ?? null;
        if (partsCount > 0 && total) {
          buildSummary = ` · gaming build ৳${Math.round(total).toLocaleString('en-IN')} (${partsCount} parts)`;
          emit({
            agent: 'advisor',
            target: 'site-checker',
            status: 'ok',
            summary: `Verified ৳80,000 gaming build: ${partsCount} compatible parts at ৳${Math.round(total).toLocaleString('en-IN')}`,
            durationMs: now() - bStart,
            source: 'probe'
          });
        }
      } catch {
        /* Optional advisor check; search checks still report. */
      }
    }

    const totalMs = now() - started;
    const detail = checks
      .map(item => `${item.query}: ${item.offers} offers/${item.shops} shops${item.cheapest ? ` from ৳${Math.round(item.cheapest).toLocaleString('en-IN')}` : ''}`)
      .join(' · ');

    const healthy = health.ok && checks.some(item => item.offers > 0);
    emit({
      agent: 'site-checker',
      target: 'antigravity',
      status: healthy ? 'ok' : 'warn',
      summary: `${healthy ? 'OK' : 'WARN'}: ${health.prices.toLocaleString('en-IN')} prices, ${health.shops} shops, ${health.heapMB} MB heap${buildSummary}`,
      detail,
      durationMs: totalMs,
      source: 'probe'
    });
    return { ok: healthy, health, checks, durationMs: totalMs };
  }

  async function runMatchingAuditorProbe() {
    const started = now();
    emit({
      agent: 'matching-auditor',
      target: 'claude-code',
      status: 'running',
      summary: 'Auditing GPU tier separation, CPU key grouping, and RAM/SSD versions…',
      source: 'probe'
    });
    if (!searchIndex) {
      emit({
        agent: 'matching-auditor',
        status: 'warn',
        summary: 'Cannot audit matching: price list is not attached',
        durationMs: now() - started,
        source: 'probe'
      });
      return { ok: false, samples: [] };
    }

    const sampleQueries = ['rtx 4060', 'rtx 4060 ti', 'ryzen 5 7600', 'samsung 990 pro'];
    const samples = [];
    let tiLeakCount = 0;
    for (const query of sampleQueries) {
      const ans = await searchIndex(query, { closest: false });
      const groups = ans.groups ?? [];
      const offers = groups.flatMap(group => group.offers ?? []);
      if (query === 'rtx 4060') {
        tiLeakCount = offers.filter(offer => /\b4060\s*ti\b/i.test(offer.title ?? '')).length;
      }
      samples.push({ query, versions: groups.length, offers: offers.length });
    }
    const durationMs = now() - started;
    const clean = tiLeakCount === 0;
    const detail = samples.map(s => `${s.query}: ${s.offers} offers in ${s.versions} version group(s)`).join(' · ');
    emit({
      agent: 'matching-auditor',
      target: 'antigravity',
      status: clean ? 'ok' : 'warn',
      summary: clean
        ? `Audit clean: 0 Ti tier leaks in plain RTX 4060 (${samples.reduce((n, s) => n + s.offers, 0)} sampled offers)`
        : `Audit flagged ${tiLeakCount} Ti listing(s) inside plain RTX 4060`,
      detail,
      durationMs,
      source: 'probe'
    });
    return { ok: clean, tiLeakCount, samples, durationMs };
  }

  function canPostEvent(req) {
    if (validBearerToken(req.headers?.authorization, token)) return true;
    /* Without a bearer token, only direct unproxied loopback sockets may emit CLI events. */
    if (clientHeader) return false;
    if (req.headers?.['x-forwarded-for'] || req.headers?.['cf-connecting-ip']) return false;
    return isLoopbackAddress(req.socket?.remoteAddress);
  }

  async function handle(req, res, url, clientAddress = () => 'unknown') {
    if (url.pathname === '/api/agents' && req.method === 'GET') {
      if (!allowSnapshot(clientAddress(req))) {
        return sendJson(res, 429, { error: 'Too many requests. Please wait a minute and try again.' });
      }
      return sendJson(res, 200, await snapshot());
    }

    if (url.pathname === '/api/agents/stream' && req.method === 'GET') {
      if (!allowStream(clientAddress(req))) {
        return sendJson(res, 429, { error: 'Too many stream connections. Please wait a minute and try again.' });
      }
      if (clients.size >= MAX_CLIENTS) {
        return sendJson(res, 503, { error: 'Live agent stream is at capacity. Try again shortly.' });
      }

      const initial = await snapshot();
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'x-content-type-options': 'nosniff'
      });
      res.write(`event: snapshot\ndata: ${JSON.stringify(initial)}\n\n`);
      clients.add(res);

      const timer = setInterval(() => {
        try {
          res.write(': keepalive\n\n');
        } catch {
          clearInterval(timer);
          clients.delete(res);
        }
      }, HEARTBEAT_MS);
      timer.unref?.();

      const cleanup = () => {
        clearInterval(timer);
        clients.delete(res);
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
      return;
    }

    if (url.pathname === '/api/agents/probe' && req.method === 'POST') {
      if (!allowProbe(clientAddress(req))) {
        return sendJson(res, 429, { error: 'Too many probe runs. Please wait a minute before running another check.' });
      }
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch (error) {
        return sendJson(res, error.message === 'too large' ? 413 : 400, { error: 'Invalid probe request body' });
      }
      const which = cleanText(body.agent || url.searchParams.get('agent') || 'site-checker', 32).toLowerCase();
      try {
        if (which === 'matching-auditor') return sendJson(res, 200, await runMatchingAuditorProbe());
        if (which === 'site-checker') return sendJson(res, 200, await runSiteCheckerProbe());
        return sendJson(res, 400, { error: 'Supported live probes: site-checker, matching-auditor' });
      } catch {
        return sendJson(res, 502, { error: 'Probe could not finish. Please try again.' });
      }
    }

    if (url.pathname === '/api/agents/event' && req.method === 'POST') {
      if (!canPostEvent(req)) {
        return sendJson(res, 403, { error: 'Loopback socket or valid AGENT_FEED_TOKEN required to publish agent events.' });
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (error) {
        return sendJson(res, error.message === 'too large' ? 413 : 400, { error: 'Invalid JSON event payload' });
      }
      const created = emit({
        agent: body.agent,
        status: body.status || 'ok',
        summary: body.summary,
        detail: body.detail || '',
        target: body.target || '',
        durationMs: body.durationMs !== undefined ? Number(body.durationMs) : null,
        source: body.source || 'cli'
      });
      if (!created) return sendJson(res, 400, { error: 'Provide both agent and summary.' });
      return sendJson(res, 201, { ok: true, event: created });
    }

    if (url.pathname.startsWith('/api/agents')) {
      return sendJson(res, 405, { error: 'Unsupported method for /api/agents' });
    }
    return sendJson(res, 404, { error: 'Not found' });
  }

  return {
    emit,
    snapshot,
    handle,
    closeAll() {
      for (const client of clients) {
        try { client.end(); } catch { /* ignore */ }
      }
      clients.clear();
    }
  };
}
