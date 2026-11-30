/* Client controller for /agents.html:
   Connects to /api/agents/stream over SSE, renders the live SVG orchestration topology,
   animates incoming agent signals on the compositor (respecting prefers-reduced-motion),
   maintains the interactive Agent Inspector, and synchronizes theme overrides across tabs. */

import { setTheme, toggleTheme } from './core/theme.js';

interface AgentStats {
  runs: number;
  lastAt: string | null;
  lastStatus: string;
  lastSummary: string;
}

interface AgentInfo {
  id: string;
  name: string;
  tier: 'coordinator' | 'claude-subagent' | 'antigravity-subagent' | 'runtime-worker';
  parent: string | null;
  sharedWith?: string;
  model: string;
  color: string;
  hex: string;
  canWrite: string;
  tools: string[];
  description: string;
  sourceFile?: string;
  stats: AgentStats;
}

interface AgentEvent {
  id: number;
  ts: string;
  agent: string;
  status: 'running' | 'ok' | 'warn' | 'error' | 'idle';
  summary: string;
  detail?: string;
  source: string;
  target?: string;
  durationMs?: number;
}

interface HealthSnapshot {
  ok: boolean;
  prices: number;
  shops: number;
  listUpdatedAt: string | null;
  listAgeHours: number | null;
  uptimeSeconds: number;
  heapMB: number;
}

interface FeedSnapshot {
  ok: boolean;
  serverTime: string;
  streamClients: number;
  health: HealthSnapshot;
  agents: AgentInfo[];
  events: AgentEvent[];
}

interface NodePosition {
  x: number;
  y: number;
  w: number;
  h: number;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const MAX_UI_EVENTS = 100;

const TIER_LABELS: Record<AgentInfo['tier'], string> = {
  coordinator: 'Peer Coordinator',
  'claude-subagent': 'Claude Subagent',
  'antigravity-subagent': 'Antigravity Subagent',
  'runtime-worker': 'Runtime Worker'
};

const state = {
  agents: new Map<string, AgentInfo>(),
  events: [] as AgentEvent[],
  health: null as HealthSnapshot | null,
  streamClients: 1,
  selectedAgentId: 'site-checker',
  tierFilter: 'all',
  paused: false,
  queuedWhilePaused: [] as AgentEvent[],
  positions: new Map<string, NodePosition>()
};

const streamBadge = document.getElementById('stream-badge');
const streamLabel = document.getElementById('stream-label');
const telemetryStrip = document.getElementById('telemetry-strip');
const toggleStreamBtn = document.getElementById('toggle-stream') as HTMLButtonElement | null;
const svgLanes = document.getElementById('svg-lanes');
const svgEdges = document.getElementById('svg-edges');
const svgPackets = document.getElementById('svg-packets');
const svgNodes = document.getElementById('svg-nodes');
const inspectorTier = document.getElementById('insp-tier');
const inspectorBody = document.getElementById('inspector-body');
const rosterCount = document.getElementById('roster-count');
const rosterList = document.getElementById('roster-list');
const eventList = document.getElementById('event-list');
const srAnnouncer = document.getElementById('sr-announcer');

let announceTimer: number | null = null;
function announcePolite(message: string): void {
  if (!srAnnouncer) return;
  if (announceTimer !== null) window.clearTimeout(announceTimer);
  announceTimer = window.setTimeout(() => {
    srAnnouncer.textContent = message;
    announceTimer = null;
  }, 900);
}

function escapeHtml(text: string): string {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatAge(iso: string | null): string {
  if (!iso) return 'idle';
  const diffSec = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (diffSec < 5) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ago`;
}

function formatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

function setStreamState(mode: 'connected' | 'connecting' | 'paused' | 'error', detail?: string): void {
  if (!streamBadge || !streamLabel) return;
  streamBadge.dataset.state = mode;
  streamLabel.textContent = detail ?? (
    mode === 'connected' ? `Live SSE · ${state.streamClients} viewer${state.streamClients === 1 ? '' : 's'}`
      : mode === 'paused' ? `Stream paused (${state.queuedWhilePaused.length} buffered)`
      : mode === 'error' ? 'Stream disconnected — retrying…'
      : 'Connecting to SSE stream…'
  );
}

function renderTelemetry(): void {
  if (!telemetryStrip || !state.health) return;
  const h = state.health;
  const parts = [
    `${h.prices.toLocaleString('en-IN')} prices`,
    `${h.shops} shops`,
    `${h.heapMB} MB heap`,
    `up ${formatUptime(h.uptimeSeconds)}`
  ];
  if (h.listAgeHours !== null) parts.push(`list ${h.listAgeHours}h old`);
  telemetryStrip.textContent = parts.join(' · ');
}

function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function computeLayout(agents: AgentInfo[]): void {
  state.positions.clear();
  const coordinators = agents.filter(a => a.tier === 'coordinator');
  const subagents = agents.filter(a => a.tier === 'antigravity-subagent' || a.tier === 'claude-subagent');
  const workers = agents.filter(a => a.tier === 'runtime-worker');

  const placeRow = (items: AgentInfo[], y: number, w: number, h: number, padX = 36) => {
    if (!items.length) return;
    const stageW = 1080 - padX * 2;
    const gap = items.length > 1 ? (stageW - items.length * w) / (items.length - 1) : 0;
    items.forEach((item, idx) => {
      const x = items.length === 1 ? (1080 - w) / 2 : padX + idx * (w + gap);
      state.positions.set(item.id, { x: Math.round(x), y, w, h });
    });
  };

  placeRow(coordinators, 44, 210, 62, 130);
  /* Place Antigravity subagents on the left, Claude subagents on the right for clear visual ownership. */
  const orderedSubs = [
    ...subagents.filter(a => a.tier === 'antigravity-subagent'),
    ...subagents.filter(a => a.tier === 'claude-subagent')
  ];
  placeRow(orderedSubs, 200, 106, 62, 24);
  placeRow(workers, 358, 172, 58, 56);
}

function edgeId(fromId: string, toId: string): string {
  return `edge-${fromId}--${toId}`;
}

function curveBetween(a: NodePosition, b: NodePosition): string {
  const x1 = a.x + a.w / 2;
  const y1 = a.y + a.h;
  const x2 = b.x + b.w / 2;
  const y2 = b.y;
  if (Math.abs(a.y - b.y) < 10) {
    const left = a.x < b.x ? a : b;
    const right = a.x < b.x ? b : a;
    return `M ${left.x + left.w} ${left.y + left.h / 2} L ${right.x} ${right.y + right.h / 2}`;
  }
  const midY = Math.round((y1 + y2) / 2);
  return `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
}

function renderTopology(): void {
  if (!svgLanes || !svgEdges || !svgNodes) return;
  const agents = [...state.agents.values()];
  if (!agents.length) return;
  computeLayout(agents);

  svgLanes.replaceChildren();
  svgEdges.replaceChildren();
  svgNodes.replaceChildren();

  const bands = [
    { y: 16, h: 104, label: 'Peer Coordinators · AGENT-BOARD.md' },
    { y: 168, h: 112, label: 'Specialized Subagents · Antigravity & .claude/agents/*.md' },
    { y: 326, h: 108, label: 'Live Server Runtime Workers' }
  ];
  for (const band of bands) {
    svgLanes.appendChild(svgEl('rect', { x: 12, y: band.y, width: 1056, height: band.h, rx: 14, class: 'lane-band' }));
    const label = svgEl('text', { x: 26, y: band.y + 18, class: 'lane-label' });
    label.textContent = band.label;
    svgLanes.appendChild(label);
  }

  /* Peer links between coordinators */
  const antPos = state.positions.get('antigravity');
  const claudePos = state.positions.get('claude-code');
  const openPos = state.positions.get('opencode');
  if (antPos && claudePos) {
    svgEdges.appendChild(svgEl('path', { id: edgeId('antigravity', 'claude-code'), d: curveBetween(antPos, claudePos), class: 'topo-edge' }));
  }
  if (claudePos && openPos) {
    svgEdges.appendChild(svgEl('path', { id: edgeId('claude-code', 'opencode'), d: curveBetween(claudePos, openPos), class: 'topo-edge' }));
  }

  /* Parent → child orchestration links */
  for (const agent of agents) {
    const childPos = state.positions.get(agent.id);
    if (!childPos || !agent.parent) continue;
    const parentPos = state.positions.get(agent.parent);
    if (parentPos) {
      svgEdges.appendChild(svgEl('path', {
        id: edgeId(agent.parent, agent.id),
        d: curveBetween(parentPos, childPos),
        class: 'topo-edge'
      }));
    }
    if (agent.sharedWith) {
      const sharedPos = state.positions.get(agent.sharedWith);
      if (sharedPos) {
        svgEdges.appendChild(svgEl('path', {
          id: edgeId(agent.sharedWith, agent.id),
          d: curveBetween(sharedPos, childPos),
          class: 'topo-edge'
        }));
      }
    }
  }

  /* Agent nodes */
  for (const agent of agents) {
    const pos = state.positions.get(agent.id);
    if (!pos) continue;
    const g = svgEl('g', {
      id: `node-${agent.id}`,
      class: 'topo-node',
      'data-agent': agent.id,
      'data-selected': String(state.selectedAgentId === agent.id)
    });

    const ring = svgEl('rect', {
      x: pos.x - 3,
      y: pos.y - 3,
      width: pos.w + 6,
      height: pos.h + 6,
      rx: 15,
      class: 'topo-node-ring',
      stroke: agent.hex
    });
    const box = svgEl('rect', {
      x: pos.x,
      y: pos.y,
      width: pos.w,
      height: pos.h,
      rx: 12,
      class: 'topo-node-box'
    });
    if (state.selectedAgentId === agent.id) box.setAttribute('stroke', agent.hex);

    const dot = svgEl('circle', {
      cx: pos.x + 15,
      cy: pos.y + 22,
      r: 5,
      fill: agent.hex
    });
    const title = svgEl('text', {
      x: pos.x + 26,
      y: pos.y + 26,
      class: 'topo-node-title'
    });
    const maxChars = pos.w < 120 ? 12 : 20;
    title.textContent = agent.name.length > maxChars ? `${agent.name.slice(0, maxChars - 1)}…` : agent.name;

    const sub = svgEl('text', {
      x: pos.x + 12,
      y: pos.y + 45,
      class: 'topo-node-sub'
    });
    const runs = agent.stats?.runs ?? 0;
    sub.textContent = runs > 0 ? `${agent.model} · ${runs}` : agent.model;

    g.append(ring, box, dot, title, sub);
    g.addEventListener('click', () => selectAgent(agent.id));
    svgNodes.appendChild(g);
  }
}

function updateTopologySelectionAndCounts(): void {
  for (const agent of state.agents.values()) {
    const node = document.getElementById(`node-${agent.id}`);
    if (!node) continue;
    const selected = state.selectedAgentId === agent.id;
    node.setAttribute('data-selected', String(selected));
    const box = node.querySelector('.topo-node-box');
    if (box) {
      if (selected) box.setAttribute('stroke', agent.hex);
      else box.removeAttribute('stroke');
    }
    const sub = node.querySelector('.topo-node-sub');
    if (sub) {
      const runs = agent.stats?.runs ?? 0;
      sub.textContent = runs > 0 ? `${agent.model} · ${runs}` : agent.model;
    }
  }
}

function animateSignalOnGraph(event: AgentEvent): void {
  const agent = state.agents.get(event.agent);
  if (!agent) return;

  const node = document.getElementById(`node-${agent.id}`);
  if (node) {
    node.setAttribute('data-flash', 'true');
    window.setTimeout(() => node.removeAttribute('data-flash'), 900);
  }

  const peerId = event.target || agent.parent;
  if (!peerId) return;
  const edge = document.getElementById(edgeId(peerId, agent.id)) || document.getElementById(edgeId(agent.id, peerId));
  if (edge) {
    edge.setAttribute('data-active', 'true');
    edge.setAttribute('stroke', agent.hex);
    window.setTimeout(() => {
      edge.removeAttribute('data-active');
      edge.removeAttribute('stroke');
    }, 950);
  }

  if (!svgPackets || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const fromPos = state.positions.get(agent.id);
  const toPos = state.positions.get(peerId);
  if (!fromPos || !toPos) return;

  const startX = fromPos.x + fromPos.w / 2;
  const startY = fromPos.y + fromPos.h / 2;
  const endX = toPos.x + toPos.w / 2;
  const endY = toPos.y + toPos.h / 2;

  const packet = svgEl('circle', { cx: 0, cy: 0, r: 5.5, fill: agent.hex });
  svgPackets.appendChild(packet);

  const anim = packet.animate(
    [
      { transform: `translate(${startX}px, ${startY}px) scale(0.85)`, opacity: 0.95 },
      { transform: `translate(${endX}px, ${endY}px) scale(1.15)`, opacity: 1 },
      { transform: `translate(${endX}px, ${endY}px) scale(0.4)`, opacity: 0 }
    ],
    { duration: 680, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
  );
  if (packet.getAnimations().length === 0) {
    packet.remove();
    return;
  }
  anim.finished.then(() => packet.remove(), () => packet.remove());
}

function renderInspector(): void {
  if (!inspectorBody || !inspectorTier) return;
  const agent = state.agents.get(state.selectedAgentId) || [...state.agents.values()][0];
  if (!agent) return;

  inspectorTier.textContent = TIER_LABELS[agent.tier] || agent.tier;
  const lastSummary = agent.stats?.lastSummary
    ? `${escapeHtml(agent.stats.lastSummary)} (${formatAge(agent.stats.lastAt)})`
    : 'No events recorded in this session yet.';

  const toolsHtml = agent.tools.map(t => `<li>${escapeHtml(t)}</li>`).join('');
  const sourceRow = agent.sourceFile
    ? `<div><dt>Definition</dt><dd>${escapeHtml(agent.sourceFile)}</dd></div>`
    : `<div><dt>Coordinator</dt><dd>${escapeHtml(agent.parent ?? 'Top-level peer')}</dd></div>`;

  inspectorBody.innerHTML = `
    <div class="insp-title-row">
      <span class="insp-dot" style="background:${escapeHtml(agent.hex)}" aria-hidden="true"></span>
      <span class="insp-name">${escapeHtml(agent.name)}</span>
    </div>
    <p class="insp-desc">${escapeHtml(agent.description)}</p>
    <dl class="insp-dl">
      <div><dt>Model / Engine</dt><dd>${escapeHtml(agent.model)}</dd></div>
      <div><dt>Write Boundary</dt><dd>${escapeHtml(agent.canWrite)}</dd></div>
      ${sourceRow}
      <div><dt>Session Runs</dt><dd class="num">${agent.stats?.runs ?? 0} (${escapeHtml(agent.stats?.lastStatus || 'idle')})</dd></div>
    </dl>
    <div>
      <p class="stage-caption">Allowed tools &amp; capabilities:</p>
      <ul class="tool-tags" role="list">${toolsHtml}</ul>
    </div>
    <p class="stage-caption"><b>Latest activity:</b> ${lastSummary}</p>
    <div class="cli-box">
      <strong>Emit live step from terminal</strong>
      <code>node tools/agent-emit.mjs --agent=${escapeHtml(agent.id)} --summary="Completed check"</code>
    </div>
  `;
}

function renderRoster(): void {
  if (!rosterList || !rosterCount) return;
  const agents = [...state.agents.values()];
  rosterCount.textContent = `${agents.length} agents & workers`;

  rosterList.innerHTML = agents.map(agent => {
    const selected = state.selectedAgentId === agent.id;
    const status = agent.stats?.lastStatus || 'idle';
    const badgeText = status === 'running' ? 'running' : (agent.stats?.runs ? `${agent.stats.runs} runs` : 'idle');
    return `
      <li>
        <button type="button" class="roster-btn" data-select-agent="${escapeHtml(agent.id)}"
                style="--agent-c:${escapeHtml(agent.hex)}" ${selected ? 'aria-current="true"' : ''}>
          <span class="roster-id">
            <span class="dot-inline" style="--agent-c:${escapeHtml(agent.hex)}" aria-hidden="true"></span>
            <span>
              <span class="roster-name">${escapeHtml(agent.name)}</span>
              <span class="roster-model">${escapeHtml(TIER_LABELS[agent.tier])} · ${escapeHtml(agent.model)}</span>
            </span>
          </span>
          <span class="roster-stat num" data-status="${escapeHtml(status)}">${escapeHtml(badgeText)}</span>
        </button>
      </li>
    `;
  }).join('');
}

function filteredEvents(): AgentEvent[] {
  return state.events.filter(ev => {
    if (state.tierFilter === 'all') return true;
    if (state.tierFilter === 'selected') return ev.agent === state.selectedAgentId || ev.target === state.selectedAgentId;
    const info = state.agents.get(ev.agent);
    return info?.tier === state.tierFilter;
  });
}

function renderEvents(): void {
  if (!eventList) return;
  const items = filteredEvents();
  if (!items.length) {
    eventList.innerHTML = `<li class="feed-empty">No events match this filter yet. Run a live subagent probe above or emit an event via <code>tools/agent-emit.mjs</code>.</li>`;
    return;
  }

  eventList.innerHTML = items.map(ev => {
    const info = state.agents.get(ev.agent);
    const hex = info?.hex || '#4cd08a';
    const targetText = ev.target ? ` → ${ev.target}` : '';
    const durText = ev.durationMs !== undefined ? ` · ${ev.durationMs} ms` : '';
    return `
      <li class="event-item">
        <span class="event-badge">
          <span class="dot-inline" style="--agent-c:${escapeHtml(hex)}" aria-hidden="true"></span>
          ${escapeHtml(ev.agent)}${escapeHtml(targetText)}
        </span>
        <div class="event-main">
          <p class="event-summary">${escapeHtml(ev.summary)}</p>
          ${ev.detail ? `<p class="event-detail">${escapeHtml(ev.detail)}</p>` : ''}
        </div>
        <div class="event-meta num">
          <span class="status-tag" data-status="${escapeHtml(ev.status)}">${escapeHtml(ev.status)}</span>
          <span>${escapeHtml(ev.source)}${escapeHtml(durText)}</span>
          <time datetime="${escapeHtml(ev.ts)}">${escapeHtml(formatClock(ev.ts))} (${escapeHtml(formatAge(ev.ts))})</time>
        </div>
      </li>
    `;
  }).join('');
}

function selectAgent(agentId: string): void {
  if (!state.agents.has(agentId)) return;
  state.selectedAgentId = agentId;
  updateTopologySelectionAndCounts();
  renderRoster();
  renderInspector();
  if (state.tierFilter === 'selected') renderEvents();
}

function applySnapshot(snap: FeedSnapshot): void {
  state.agents.clear();
  for (const agent of snap.agents ?? []) state.agents.set(agent.id, agent);
  if (!state.agents.has(state.selectedAgentId) && snap.agents?.length) {
    state.selectedAgentId = snap.agents[0].id;
  }
  state.events = (snap.events ?? []).slice(0, MAX_UI_EVENTS);
  state.health = snap.health ?? null;
  state.streamClients = Math.max(1, snap.streamClients ?? 1);

  renderTelemetry();
  renderTopology();
  renderRoster();
  renderInspector();
  renderEvents();
  if (!state.paused) setStreamState('connected');
}

function ingestEvent(ev: AgentEvent): void {
  if (state.paused) {
    state.queuedWhilePaused.unshift(ev);
    if (state.queuedWhilePaused.length > MAX_UI_EVENTS) state.queuedWhilePaused.length = MAX_UI_EVENTS;
    setStreamState('paused');
    return;
  }

  /* Avoid duplicate event IDs on reconnect. */
  if (state.events.some(existing => existing.id === ev.id)) return;
  state.events.unshift(ev);
  if (state.events.length > MAX_UI_EVENTS) state.events.length = MAX_UI_EVENTS;

  const known = state.agents.get(ev.agent);
  if (known) {
    known.stats = {
      runs: (known.stats?.runs ?? 0) + (ev.status === 'running' ? 0 : 1),
      lastAt: ev.ts,
      lastStatus: ev.status,
      lastSummary: ev.summary
    };
  }

  animateSignalOnGraph(ev);
  updateTopologySelectionAndCounts();
  renderRoster();
  if (state.selectedAgentId === ev.agent) renderInspector();
  renderEvents();

  /* Skip interstitial 'running' states in live-region speech to prevent screen-reader spam. */
  if (ev.status !== 'running') {
    announcePolite(`${ev.agent}: ${ev.summary}`);
  }
}

async function triggerProbe(button: HTMLButtonElement, agentName: string): Promise<void> {
  if (button.getAttribute('aria-disabled') === 'true') return;
  button.setAttribute('aria-disabled', 'true');
  try {
    const res = await fetch('api/agents/probe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: agentName })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Probe request failed' }));
      announcePolite(err.error || 'Probe request failed');
    } else {
      selectAgent(agentName);
    }
  } catch {
    announcePolite('Could not reach /api/agents/probe');
  } finally {
    button.removeAttribute('aria-disabled');
  }
}

function connectStream(): void {
  setStreamState('connecting');
  /* Fetch snapshot immediately so the topology renders even if an intermediary buffers SSE briefly. */
  void fetch('api/agents')
    .then(res => (res.ok ? res.json() : null))
    .then(data => { if (data?.ok) applySnapshot(data as FeedSnapshot); })
    .catch(() => {});

  const source = new EventSource('api/agents/stream');
  source.addEventListener('snapshot', event => {
    try {
      const snap = JSON.parse((event as MessageEvent).data) as FeedSnapshot;
      applySnapshot(snap);
    } catch { /* ignore malformed frame */ }
  });
  source.addEventListener('activity', event => {
    try {
      const item = JSON.parse((event as MessageEvent).data) as AgentEvent;
      ingestEvent(item);
    } catch { /* ignore malformed frame */ }
  });
  source.onopen = () => {
    if (!state.paused) setStreamState('connected');
  };
  source.onerror = () => {
    if (!state.paused) setStreamState('error');
  };
}

/* Wire UI controls */
document.getElementById('theme-btn')?.addEventListener('click', () => {
  toggleTheme();
});

/* Sync theme across open DaamKhoj tabs (e.g. index.html ↔ agents.html). */
window.addEventListener('storage', event => {
  if (event.key === 'daamkhoj:theme') {
    setTheme(event.newValue === 'light' ? 'light' : 'dark');
  }
});

rosterList?.addEventListener('click', event => {
  const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-select-agent]');
  if (btn?.dataset.selectAgent) selectAgent(btn.dataset.selectAgent);
});

document.querySelectorAll<HTMLButtonElement>('[data-probe]').forEach(btn => {
  btn.addEventListener('click', () => {
    const which = btn.dataset.probe;
    if (which) void triggerProbe(btn, which);
  });
});

/* Pause/Resume button changes its visible text without aria-pressed so screen readers
   never announce a contradictory "pressed Resume" button. */
toggleStreamBtn?.addEventListener('click', () => {
  state.paused = !state.paused;
  if (toggleStreamBtn) {
    toggleStreamBtn.textContent = state.paused ? 'Resume stream' : 'Pause stream';
  }
  if (!state.paused) {
    const buffered = [...state.queuedWhilePaused].reverse();
    state.queuedWhilePaused = [];
    for (const ev of buffered) ingestEvent(ev);
    setStreamState('connected');
  } else {
    setStreamState('paused');
  }
});

document.querySelectorAll<HTMLButtonElement>('.filter-chip').forEach(chip => {
  chip.addEventListener('click', () => {
    state.tierFilter = chip.dataset.tier || 'all';
    document.querySelectorAll<HTMLButtonElement>('.filter-chip').forEach(other => {
      other.setAttribute('aria-pressed', String(other === chip));
    });
    renderEvents();
  });
});

/* Refresh relative ages every 15s while open. */
window.setInterval(() => {
  if (!state.paused && state.events.length) renderEvents();
}, 15_000);

connectStream();
