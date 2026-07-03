# llm-memory

A personal, self-learning memory system for LLM agents. It learns your preferences, best practices, and lessons from every Claude Code session — automatically — and surfaces them in future sessions.

Markdown files are the database. No vector store, no graph, no server infrastructure. One LLM pass at write time, zero LLM calls at read time.

```
session ends ──SessionEnd hook──▶ extract (2 LLM calls) ──▶ memories/*.md + index.md
session starts ──SessionStart hook──▶ <memory-index> injected into context
mid-session ──MCP tools──▶ memory_recall / memory_save / memory_feedback / memory_index
```

## How it learns

1. **Capture** — when a session ends, a detached background process compresses the transcript and asks an LLM (`claude -p`, already authenticated) to extract at most 7 durable candidates: `preference | lesson | fact | procedure`, each marked `explicit` (you said it) or `inferred` (demonstrated), scoped `global` or `project`, with importance 1–10.
2. **Reconcile** — each candidate is matched against existing memories (keyword scoring) and a second LLM call decides per candidate: `ADD | CONFIRM | UPDATE | SUPERSEDE | CONTRADICT | NOOP`. Re-observations reinforce (`confirmations` counter) instead of duplicating. Contradicted facts are superseded — never deleted — keeping full history (`supersededBy`, `invalidatedAt`).
3. **Promote** — the always-injected `index.md` is budgeted (~200 lines) and gated: explicit memories index immediately; inferred facts/preferences after 1 observation; **inferred lessons/procedures only after 2 confirmations across different sessions**. One weird session can't pollute your guidelines.
4. **Forget** — inferred memories unconfirmed for 90 days decay out of the index (files stay); `llm-memory prune` archives superseded/decayed files. Nothing is silently deleted. Machine guesses can never supersede something you explicitly said — enforced in code, not just prompts.

## Storage

Two tiers, both plain markdown you can read, edit, and git-version:

- **Global** `~/.llm-memory/` — true of you everywhere (preferences, universal lessons)
- **Project** `<repo>/.llm-memory/` — conventions and lessons of one codebase

```
<store>/
├── index.md                 # generated, budgeted, always injected at session start
├── memories/
│   ├── preference/uses-pnpm-not-npm.md
│   ├── lesson/…  fact/…  procedure/…
├── log.jsonl                # journal of every extraction decision (global only)
└── archive/                 # pruned files
```

Each memory is one file:

```markdown
---
id: uses-pnpm-not-npm
type: preference            # preference | lesson | fact | procedure
source: explicit            # explicit | inferred — explicit wins conflicts
importance: 8               # LLM-rated 1-10 at write time
confirmations: 3            # reinforcement counter across sessions
contradictions: 0
created: 2026-07-03
lastConfirmed: 2026-07-03
supersededBy: null          # supersede-don't-delete
invalidatedAt: null
tags: [tooling, package-manager]
sourceSessions: [b1ee34cb]  # provenance
---
Pratiyush prefers pnpm over npm for all TypeScript projects.

Evidence: corrected `npm install` → `pnpm add` twice.
```

## Install

```bash
pnpm install && pnpm build && pnpm test
node dist/index.js install     # wires Claude Code hooks + registers the MCP server
```

`install` is idempotent: it merges (never replaces) hooks in `~/.claude/settings.json`, backs the file up first, and registers the `llm-memory` MCP server at user scope.

## CLI

```
llm-memory serve                    # MCP server on stdio (what Claude Code launches)
llm-memory list [--all]             # list memories
llm-memory save <text> --type t     # explicit save from the shell
llm-memory index                    # print the tier-1 index
llm-memory extract <t.jsonl> [--dry-run]   # run extraction on a transcript
llm-memory review [drop|promote <id>]      # audit recent decisions, resolve flags
llm-memory prune [--dry-run]        # archive superseded/decayed memories
llm-memory install                  # wire hooks + MCP registration
```

Config (optional): `~/.llm-memory/config.json` — `{ "model": "claude-opus-4-8", "llm": "cli" | "sdk", "indexBudgetLines": 200 }`. The `sdk` backend uses `@anthropic-ai/sdk` + `ANTHROPIC_API_KEY` instead of the `claude` CLI.

## Design notes & references

Built from a survey of [Awesome-AI-Memory](https://github.com/IAAR-Shanghai/Awesome-AI-Memory) (~508 papers) and open-source systems. Key ideas borrowed:

| Idea | Source |
|---|---|
| Tiny always-in-context index + lazy detail files | MemGPT/Letta ([2310.08560](https://arxiv.org/abs/2310.08560)) |
| ADD/UPDATE/SUPERSEDE/NOOP reconcile-on-write | Mem0 ([2504.19413](https://arxiv.org/abs/2504.19413)) |
| Temporal invalidation, never delete | Zep/Graphiti ([2501.13956](https://arxiv.org/abs/2501.13956)) |
| Typed memories with per-type policy | MIRIX ([2507.07957](https://arxiv.org/abs/2507.07957)) |
| Confirmation-gated rule promotion | ExpeL ([2308.10144](https://arxiv.org/abs/2308.10144)) |
| Importance × recency ranking | Generative Agents ([2304.03442](https://arxiv.org/abs/2304.03442)) |
| Lessons from failures as first-class memories | Reflexion ([2303.11366](https://arxiv.org/abs/2303.11366)) |

Deliberate non-features: no embeddings/vector DB (keyword recall hits ~98% R@5 on LongMemEval at personal scale), no knowledge graph, no mid-session self-editing agent, no approval queue. The read path (`recall.ts`) hides behind a `SearchIndex` interface so SQLite FTS5 can slot in later if keyword recall ever falls short.

## Benchmarks

See `bench/` — LongMemEval harness, PREFEVAL notes, and a personal regression eval. Results in `bench/RESULTS.md`.
