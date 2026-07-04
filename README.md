# llm-memory

A personal, self-learning memory system for LLM agents. It learns your preferences, best practices, and lessons from every Claude Code session — automatically — and surfaces them in future sessions.

Markdown files in `~/.memory` are the database (Obsidian-compatible; macOS/Linux/Windows). No vector store, no graph, no server infrastructure. One LLM pass at write time, zero LLM calls at read time.

**Docs**: [Usage guide](docs/USAGE.md) · [Technical docs](docs/TECHNICAL.md) · [Product page](docs/site/index.html) · [Benchmarks](bench/README.md)

```
session ends ──SessionEnd hook──▶ extract memories + write session note (auto)
context compacts ──PreCompact hook──▶ same extraction (checkpoint; dedup makes it safe)
session starts ──SessionStart hook──▶ <memory-index> + "needs attention" nudge injected
mid-session ──MCP tools──▶ recall / save / feedback / dogfood / session / attention / sync
"sync my memory" ──memory_sync──▶ backfills all past sessions (watermarked)
```

## It runs itself — you only look at what needs you

Nothing here is manual. Every session automatically: extracts durable memories, reconciles them against what's known, writes an episodic session note (with a `claude --resume` id), regenerates the index / HTML viewer / project profiles, and injects your memory index at the next session's start.

The **only** thing asked of you is a single injected line when something needs a decision — surfaced by `llm-memory attention` (also the `memory_attention` tool):

| Runs automatically | Needs your attention (rare) |
|---|---|
| memory extraction + reconcile + promotion | contradicted memories — keep or drop? |
| session notes + resume board | stale open sessions (>21d) |
| project tagging + profiles + index + viewer | the system's own dogfood backlog |
| decay / dedup / provenance | recent errors |

## How it learns

1. **Capture** — when a session ends, a detached background process compresses the transcript and asks an LLM (`claude -p`, already authenticated) to extract at most 7 durable candidates: `preference | lesson | fact | procedure | personality | improvement` (plus a curated `reference` type for catalogs/style guides, which is recall-only — pulled when relevant, never pinned into the index), each marked `explicit` (you said it) or `inferred` (demonstrated), scoped `global` or `project`, with importance 1–10 and an optional `validUntil` expiry for time-bound facts. Development context is extracted deliberately: project paths, config locations, GitHub/GitLab repo URLs. `personality` collects personal notes about how you think and work (classified by tag areas); `improvement` collects respectful growth suggestions for *you* — both gated behind 2 confirmations so one odd session can't mislabel you. Past sessions can be backfilled any time with `memory_sync` (manual, watermarked — each sync resumes where the last stopped).
2. **Reconcile** — each candidate is matched against existing memories (keyword scoring) and a second LLM call decides per candidate: `ADD | CONFIRM | UPDATE | SUPERSEDE | CONTRADICT | NOOP`. Re-observations reinforce (`confirmations` counter) instead of duplicating; a lexical near-duplicate check (Jaccard + containment) converts stray ADDs to CONFIRMs even when the LLM misses the match. Contradicted facts are superseded — never deleted — keeping full history.
3. **Promote** — the always-injected `index.md` is budgeted (~200 lines) and gated: explicit memories index immediately; inferred facts/preferences after 1 observation; **inferred lessons/procedures only after 2 confirmations across different sessions**. One weird session can't pollute your guidelines.
4. **Forget** — expired (`validUntil`) and unconfirmed-for-90-days inferred memories drop out of the index; `llm-memory prune` archives them; `llm-memory consolidate` additionally merges near-duplicate pairs. Nothing is silently deleted.
5. **Improve itself** — the **dogfood loop**: when the extraction LLM, an agent (via `memory_dogfood`), or the error-capture layer notices the memory system misbehaving, it files an entry to `~/.llm-memory/dogfood.jsonl`. That file is this project's backlog: `llm-memory dogfood`.

## Projects

Every memory carries a **project key** (kebab, e.g. `stock-finder`) derived from the session's git root, or `null` for personal/universal memories. This is the real organizing dimension — decoupled from where a file is stored, so grouping works even when everything lives in the global store. The extractor decides per memory: repo-specific facts, conventions, commands, and bugs get the project key; universal habits (commit style, editor, how you like answers) stay unassigned. This is also what fixed the "everything is global" problem — "is this about the repo I'm in?" is answerable from one session, whereas "is this universal?" is not.

Two layers:
- **Auto-grouping** — `llm-memory project` lists your projects; `llm-memory project <key>` shows that project's standards (its preferences, procedures, facts, lessons); `memory_recall(..., project: "<key>")` filters recall; the HTML viewer has a **Projects** tab.
- **Editable profiles** — `llm-memory project --profiles` generates `~/.memory/projects/<key>.md`, a readable standards doc rolled up from the project's memories, with a `## Notes` block that's preserved across regenerations for your own hand-written standards.

Cross-project safety: a candidate never merges into a different project's memory (the old CONFIRM-into-global trap), enforced in code.

## Sessions (episodic layer)

Memory has two halves, and llm-memory now owns both. The **semantic** half is the durable, deduplicated, project-organized memory store above. The **episodic** half is per-conversation notes — a summary, learnings, current state, next steps, and a `claude --resume` id — so work can be picked up later. (This replaces a standalone `session` skill, consolidated in.)

- `llm-memory session save` / `memory_session_save` — capture or update this conversation's note (one note ⇄ one session_id).
- `llm-memory session resume [query]` / `memory_session_resume` — get the `claude --resume` command + context for past work.
- `llm-memory session list` / `board` — recent/open sessions, or a laptop-wide per-project resume board.
- `llm-memory session migrate` — import existing Obsidian session notes.

Records live in `~/.memory/sessions/*.md` (browsable as an Obsidian vault) and appear in the HTML viewer's **Sessions** tab. Durable preferences/lessons still flow to the semantic store via `memory_save` — episodic notes don't duplicate them.

## Guardrails

- **Secrets are never stored — by design.** Memory files are plaintext that gets injected into every future session's context; a `.secrets` store would be a credential honeypot readable via prompt injection. Instead, every write passes secret **detection & redaction** (AWS/GitHub/Anthropic/Slack/Google/npm keys, JWTs, PEM blocks, `password=`-style assignments, credentials in URLs → `[REDACTED:kind]`). A memory that is *mostly* secret is refused outright. Real credentials belong in the OS keychain or env vars.
- **Machine guesses never silence the user**: an inferred candidate can never SUPERSEDE an explicit memory (enforced in code, not just prompts); explicit memories are never auto-invalidated, only flagged for `review`.
- **Prompt-injection hardening**: transcripts and candidate texts are declared untrusted data in both prompts; the recursion guard (`LLM_MEMORY_NO_HOOK=1`) keeps our own `claude -p` calls from re-triggering hooks; a lock file serializes extractions.
- **Size limits**: summary ≤200 chars, body ≤4KB, ≤8 tags; >500 active memories files a store-health dogfood warning.
- **Never crash the host**: hooks swallow + audit their own failures; every MCP handler returns readable `isError` text instead of dying.

## Audit trail

Every mutation (ADD/CONFIRM/UPDATE/SUPERSEDE/CONTRADICT/DROP/PROMOTE/MERGE/ARCHIVE/REDACT), every error, and every dogfood filing is journaled to `~/.llm-memory/audit.jsonl` with timestamp + actor (`mcp | cli | extract | hook | system`). `llm-memory review` shows recent mutations, flagged contradictions, and recent errors; `llm-memory stats` aggregates 30-day activity.

## Storage (an Obsidian vault, if you want it)

Two tiers, both plain markdown — open `~/.memory/` as an Obsidian vault and the `[[wikilinks]]` (index entries, `related`, supersede footers) light up the graph view. Prefer a browser? `llm-memory html --open` renders everything (memories by type, personality, improvements, dogfood, stats) as a single beautiful tabbed page, generated by a built-in dependency-free md→html converter.

- **Global** `~/.memory/` — true of you everywhere (all logs live here too: `audit.jsonl`, `dogfood.jsonl`, `extract.log`, `sync.json`)
- **Project** `<repo>/.llm-memory/` — conventions of one codebase

```
<store>/
├── index.md            # generated, budgeted, injected at session start (compacted)
├── memories/{preference,lesson,fact,procedure,personality,improvement}/<slug>.md
├── audit.jsonl         # journal of every mutation/error (global only)
├── dogfood.jsonl       # the system's backlog about itself (global only)
├── sync.json           # past-session backfill watermark (global only)
├── extract.log         # background extraction/sync output (global only)
├── site/index.html     # generated HTML viewer (llm-memory html)
└── archive/            # pruned files
```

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
validUntil: null            # optional TTL for time-bound facts
tags: [tooling, package-manager]
related: [old-npm-preference]   # [[wikilinks]] in the body for the graph
sourceSessions: [b1ee34cb]  # provenance
---
Pratiyush prefers pnpm over npm for all TypeScript projects.

Evidence: corrected `npm install` → `pnpm add` twice.

Related: [[old-npm-preference]]
```

## Install / update / uninstall

```bash
pnpm install && pnpm build && pnpm test
node dist/index.js install       # wire hooks + MCP server (re-run = update)
node dist/index.js uninstall     # remove hooks + MCP; data kept (--purge deletes)
```

`install` migrates a pre-v0.6 `~/.llm-memory` store to `~/.memory`, merges hooks into `~/.claude/settings.json` (your other hooks untouched, `.bak` backup written), **replaces stale llm-memory entries** from older installs, and refreshes the MCP registration so a moved checkout keeps working.

## CLI

```
llm-memory serve                    # MCP server on stdio (what Claude Code launches)
llm-memory list [--all]             # list memories
llm-memory save <text> --type t     # explicit save from the shell
llm-memory index                    # print the tier-1 index
llm-memory extract <t.jsonl> [--dry-run]      # run extraction on a transcript
llm-memory sync [--limit n] [--dry-run]       # backfill from past sessions (watermarked)
llm-memory html [--open]            # generate the tabbed HTML viewer
llm-memory review [drop|promote <id>]         # audit decisions, resolve flags
llm-memory history <id>             # walk a memory's supersede chain (time travel)
llm-memory prune [--dry-run]        # archive superseded/expired/decayed
llm-memory consolidate [--dry-run]  # merge near-duplicates, then prune
llm-memory stats                    # store health at a glance
llm-memory dogfood [add|done|--all] # the self-improvement backlog
llm-memory project [<key>|--profiles|--retag]  # projects, standards, backfill tags
llm-memory session [save|resume|list|board|migrate]  # episodic notes + resume
llm-memory attention                # what needs your decision
llm-memory install / uninstall      # wire, update, or remove the integration
```

MCP tools: `memory_recall` (keyword + temporal `since`/`before` + `project` filter), `memory_save` (guardrailed, near-dup-aware, auto project-tag), `memory_feedback` (confirm/contradict/supersede), `memory_dogfood`, `memory_session_save`/`_resume`/`_list` (episodic notes + `claude --resume`), `memory_attention` (what needs you), `memory_sync` (backfill), `memory_index`.

Config (optional): `~/.memory/config.json` — `{ "model": "claude-opus-4-8", "llm": "cli" | "sdk", "indexBudgetLines": 200 }`. The `sdk` backend uses `@anthropic-ai/sdk` + `ANTHROPIC_API_KEY` instead of the `claude` CLI.

## Quality

- **86 tests** (`pnpm test`): unit tests with good/bad/malicious data (garbage frontmatter, malformed LLM output, secret-laden candidates, adversarial SUPERSEDE attempts) plus **true integration tests** that spawn the real CLI, the real MCP server over stdio JSON-RPC, and the real hooks as child processes. ~93% line coverage (`pnpm test:coverage`); the uncovered remainder is the live `claude -p` spawn path, verified manually.
- **Biome** lint + format (`pnpm check` = lint + typecheck + tests).
- No LLM call can crash a session: all extraction happens detached, all handlers are error-captured.

## Design notes & references

Built from a survey of [Awesome-AI-Memory](https://github.com/IAAR-Shanghai/Awesome-AI-Memory) (~508 papers), the GitHub [long-term-memory](https://github.com/topics/long-term-memory) / [memory-systems](https://github.com/topics/memory-systems) / [llm-memory](https://github.com/topics/llm-memory) topics, and a 78-system × 79-feature comparison matrix ([carsteneu/ai-memory-comparison](https://github.com/carsteneu/ai-memory-comparison)). This system has the four rarest lifecycle features in that matrix — supersede chains (38/78 systems), contradiction detection (22/78), decay (28/78), auto-extraction (54/78) — plus temporal recall, TTL, consolidation, and stats adopted from the gap analysis.

| Idea | Source |
|---|---|
| Tiny always-in-context index + lazy detail files | MemGPT/Letta ([2310.08560](https://arxiv.org/abs/2310.08560)) |
| ADD/UPDATE/SUPERSEDE/NOOP reconcile-on-write | Mem0 ([2504.19413](https://arxiv.org/abs/2504.19413)) |
| Temporal invalidation, never delete + TTL | Zep/Graphiti ([2501.13956](https://arxiv.org/abs/2501.13956)) |
| Typed memories with per-type policy | MIRIX ([2507.07957](https://arxiv.org/abs/2507.07957)) |
| Confirmation-gated rule promotion | ExpeL ([2308.10144](https://arxiv.org/abs/2308.10144)) |
| Importance × recency ranking | Generative Agents ([2304.03442](https://arxiv.org/abs/2304.03442)) |
| Lessons from failures as first-class memories | Reflexion ([2303.11366](https://arxiv.org/abs/2303.11366)) |
| Consolidation with dry-run | MIRIX auto-dream, EverOS reflection |
| Temporal recall (`since`/`before`) | claude-mem, Basic Memory, Zep |

Deliberate non-features (evaluated, rejected for a single user): embeddings/vector DBs (keyword recall hits ~98% R@5 on LongMemEval at personal scale — FTS5 can still slot in behind the `SearchIndex` interface), knowledge graphs/entity resolution, mid-session self-editing agents, approval queues, secret storage, working-memory tiers (the context window is the working memory), multi-agent sharing (MCP already exposes the store to any client), tag hierarchies, web dashboards (Obsidian + CLI is the dashboard). Deferred ideas live in the dogfood backlog (`llm-memory dogfood`).

## Benchmarks

Four suites in `bench/` — personal regression eval (free, run anytime), **LongMemEval** (verbatim + full-pipeline modes, `--stride` for mixed question types), an automated **PREFEVAL-style** preference-following harness (with a no-memory baseline control), and **LoCoMo** (very-long-term multi-session dialogues). All results in [`bench/RESULTS.md`](bench/RESULTS.md).
