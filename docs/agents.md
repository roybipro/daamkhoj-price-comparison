# Subagents

Claude Code can hand routine work on DaamKhoj to smaller, cheaper models. Each subagent is a file
in `.claude/agents/`, with its model, its tools and the project rules it must follow. Claude
(the main agent) chooses one when a task fits, or you can ask for one by name: "use the
site-checker to check the live site".

## Which agent does what

| Agent | Colour | Model | Can change files? | Use it for |
|---|---|---|---|---|
| [`site-checker`](../.claude/agents/site-checker.md) | 🟢 green | Haiku | No | After a deploy, or when the site looks wrong: health, searches, the history and advisor endpoints, the home page |
| [`crawl-monitor`](../.claude/agents/crawl-monitor.md) | 🔵 cyan | Haiku | No | Did the twice-daily price refresh run and commit? Which shops failed or dropped? Is one running now (so nothing under `data/` is committed)? |
| [`test-writer`](../.claude/agents/test-writer.md) | 🟡 yellow | Sonnet | Only `tests/` and the test list in `package.json` | Tests for a module or behaviour, in the repository's `node:test` style; reports failures as possible bugs instead of weakening tests |
| [`docs-writer`](../.claude/agents/docs-writer.md) | 🔷 blue | Sonnet | Only `README.md` and `docs/` | Bringing the docs up to date with a change, in the plain style the docs use |
| [`matching-auditor`](../.claude/agents/matching-auditor.md) | 🟣 purple | Sonnet | No (scripts go to a scratch folder) | Finding products split over several names, or different products merged under one, with examples and suggested rule changes |

Haiku does checks that only read and count. Sonnet does work that needs judgment within clear
limits: tests, docs, audits.

## What stays with the main agent

- Designing features and changing search, matching or crawler rules (`server/`), since the
  auditor only reports.
- Anything that changes how much the server holds in memory (the host's heap is about 252 MB).
- Commits, pull requests, merges and deploys, which happen only on the owner's OK.
- Work in `src/` that Antigravity owns (see the agent board).

## Rules every agent follows

These are written into each agent's file:

- **Work in the worktree** (`../daamkhoj-claude`), never switch branches in the main folder:
  Antigravity works there.
- **No merges, deploys or pushes**, and no commits unless the caller asks.
- **Never commit under `data/` while a price refresh runs**: its commit would conflict.
- **No invented data**: every price, shop and link comes from the price list or the live site;
  tests use made-up shops such as `a.bd`.
- **Be gentle with the live site**: about one request a second, never the paid web search.
- **Report with numbers and evidence**: status codes, counts, `file:line`, exact error text.

## Adding or changing an agent

An agent is a Markdown file with a header:

```markdown
---
name: my-agent
description: When to use it, in one or two sentences. Claude reads this to decide.
tools: Read, Grep, Bash
model: haiku
color: orange
---

What it does, what it must never do, the steps, and how to report.
```

- `model`: `haiku` for read-and-count checks, `sonnet` for writing within limits, `opus` (or
  leave it out to use the main model) for design work.
- `color`: the colour of the agent's name in the terminal, so you can tell at a glance which one
  is working. Each agent has its own; `red`, `orange` and `pink` are still free.
- `tools`: as few as the job needs. Leave out `Edit` and `Write` for agents that only report.
- Restart Claude Code, or run `/agents`, to pick up a new or changed file.

## Live visual feed

`/agents.html` (also `/agents`) shows the live topology and Server-Sent Events stream across the
three peer coordinators (`Antigravity`, `Claude Code`, `OpenCode`), every subagent in
`.claude/agents/*.md`, Antigravity's built-in subagents, and the server's background workers
(`index-puller`, `freshener`, `rechecker`, `advisor`, `mcp-server`).

- `GET /api/agents` returns the discovered roster, current health counts, and recent events
  (capped at 100 in memory).
- `GET /api/agents/stream` streams `snapshot` and `activity` events over SSE (at most 25 open
  connections, with a 25-second keepalive).
- `POST /api/agents/probe` (`{"agent":"site-checker"}` or `{"agent":"matching-auditor"}`) runs a
  read-only check against the loaded price list and broadcasts its steps to open viewers.
- `POST /api/agents/event` accepts live task steps from a direct local loopback socket (or with
  `Authorization: Bearer $AGENT_FEED_TOKEN` when set). From a terminal or subagent run:

```sh
node tools/agent-emit.mjs --agent=crawl-monitor --status=ok --summary="Checked refresh workflow: 0 drops"
```

The feed never stores or sends visitor IP addresses, raw shopper search queries, or secrets.
