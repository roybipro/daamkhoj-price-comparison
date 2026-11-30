#!/usr/bin/env node
/* Publish a live subagent or coordinator step to the local DaamKhoj visual agent feed.
   Example:
     node tools/agent-emit.mjs --agent=crawl-monitor --status=ok --summary="Checked refresh workflow: 0 drops"
     node tools/agent-emit.mjs --agent=site-checker --target=claude-code --status=running --summary="Probing /api/health" */

const args = Object.fromEntries(
  process.argv.slice(2)
    .filter(arg => arg.startsWith('--'))
    .map(arg => {
      const eq = arg.indexOf('=');
      return eq === -1 ? [arg.slice(2), 'true'] : [arg.slice(2, eq), arg.slice(eq + 1)];
    })
);

const agent = (args.agent || '').trim();
const summary = (args.summary || '').trim();
if (!agent || !summary) {
  console.error('Usage: node tools/agent-emit.mjs --agent=<id> --summary="<message>" [--status=running|ok|warn|error] [--detail="..."] [--target=<id>] [--duration=120]');
  process.exit(1);
}

const baseUrl = (args.url || process.env.AGENT_FEED_URL || `http://127.0.0.1:${process.env.PORT || 5173}`).replace(/\/+$/, '');
const token = args.token || process.env.AGENT_FEED_TOKEN || '';

const payload = {
  agent,
  status: args.status || 'ok',
  summary,
  ...(args.detail ? { detail: args.detail } : {}),
  ...(args.target ? { target: args.target } : {}),
  ...(args.duration !== undefined ? { durationMs: Number(args.duration) } : {}),
  source: args.source || 'cli'
};

const headers = {
  'content-type': 'application/json',
  ...(token ? { authorization: `Bearer ${token}` } : {})
};

try {
  const res = await fetch(`${baseUrl}/api/agents/event`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload)
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`agent-emit failed (${res.status}): ${body.error || res.statusText}`);
    process.exit(1);
  }
  console.log(`emitted #${body.event?.id ?? '?'} [${body.event?.agent}] ${body.event?.status}: ${body.event?.summary}`);
} catch (error) {
  console.error(`agent-emit could not reach ${baseUrl}/api/agents/event: ${error.message}`);
  process.exit(1);
}
