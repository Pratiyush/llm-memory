# llm-memory — Technical Documentation

Architecture, data model, invariants, and the reasoning behind them. For daily use see [USAGE.md](USAGE.md); for research references see the [README](../README.md).

## System shape

```
                       ┌────────────────────────────────────────────┐
 Claude Code session   │                llm-memory                  │
┌────────────────┐     │                                            │
│ SessionStart ───┼──▶ hooks.ts ── compactIndex ──▶ <memory-index>  │ → injected into context
│                │     │                                            │
│ mid-session ────┼──▶ server.ts (MCP stdio)                        │
│  tools         │     │   recall / save / feedback / dogfood /     │
│                │     │   sync / index — all guarded()             │
│ SessionEnd ─────┼──▶ hooks.ts ── detached spawn ──▶ extract.ts    │
└────────────────┘     │   compress → LLM extract → match →         │
                       │   LLM reconcile → apply (guardrails)       │
                       │                     │                      │
                       │        ┌────────────┴───────────┐          │
                       │   store.ts (markdown files)  audit.ts     │
                       │   ~/.memory + <repo>/.llm-memory           │
                       └────────────────────────────────────────────┘
```

Module map (each file is one concern):

| Module | Responsibility |
|---|---|
| `memory.ts` | Memory type, zod frontmatter schema (junk-tolerant), lifecycle predicates (`isActive`, `isExpired`, `isDecayed`, `isIndexEligible`) |
| `store.ts` | Two-tier file store, id allocation, budgeted `index.md` generation |
| `recall.ts` | LLM-free read path: `KeywordIndex` (behind a `SearchIndex` interface), `findNearDuplicate` |
| `ops.ts` | Write operations: save/confirm/contradict/supersede — the only mutation semantics |
| `extract.ts` | Transcript compression, extract→reconcile pipeline, decision application, lock |
| `llm.ts` | LLM adapter: `claude -p` (default) or Anthropic SDK; JSON-array parsing |
| `guardrails.ts` | Secret redaction, size limits, refusal rules |
| `audit.ts` | Append-only journal + error capture (never throws) |
| `dogfood.ts` | The system's backlog about itself |
| `sync.ts` | Watermark-based backfill over past session transcripts |
| `hooks.ts` | SessionStart injection, SessionEnd detached extraction |
| `server.ts` | MCP tools (all handlers wrapped with error capture) |
| `html.ts` | Dependency-free md→HTML + single-file tabbed viewer |
| `review.ts` | review/prune/consolidate/stats/history CLIs |
| `projects.ts` | project grouping, per-project standards + editable profiles, `--retag` |
| `sessions.ts` | episodic session notes (save/resume/list/board), Obsidian migration |
| `attention.ts` | the "what needs a human decision" surface (CLI + SessionStart nudge + tool) |
| `install.ts` | install/update/uninstall, store migration |

## Two layers: semantic + episodic

llm-memory holds both halves of memory. **Semantic** = the durable, deduplicated, project-tagged memory store (`memories/`, the focus of this doc). **Episodic** = per-conversation session notes (`sessions/`) — summary, learnings, state, next steps, and a `claude --resume` id — written automatically at session end (LLM summary for real sessions, a cheap stub otherwise). The episodic layer replaced a standalone `session` skill; durable preferences/lessons still flow into the semantic store, so the two don't duplicate. Everything derived (index, HTML viewer, project profiles) regenerates on every mutation; the only human touchpoint is `attention.ts`.

## Data model

One memory = one markdown file at `<store>/memories/<type>/<id>.md`. The filename stem **is** the id; the directory **is** the type (directory wins over frontmatter on conflict).

```yaml
id: uses-pnpm-not-npm      # slug, word-boundary truncated, collision-suffixed (-2, -3…)
type: preference           # preference|lesson|fact|procedure|personality|improvement
source: explicit           # explicit|inferred
importance: 8              # 1–10, LLM-rated at write
confirmations: 3           # independent observations
contradictions: 0
created: 2026-07-03        # YYYY-MM-DD; YAML Date objects + ISO timestamps normalized
lastConfirmed: 2026-07-03
supersededBy: null         # id of the replacement (never hard-delete)
invalidatedAt: null
validUntil: null           # optional TTL
tags: [tooling]            # kebab-case, ≤8
related: [other-id]        # rendered as [[wikilinks]] in the body
sourceSessions: [b1ee34cb] # provenance, last 5
```

Body: line 1 is the summary sentence (what the index shows); the rest is evidence. Footers (`Related: [[x]]`, `Superseded by [[y]]`) make the store an Obsidian graph.

**Schema tolerance**: every frontmatter field except `id` has a `.catch()` fallback — a hand-edited or corrupted file parses to safe defaults instead of crashing tools.

### Lifecycle states

active → (superseded | invalidated | expired | decayed) → archived

- **superseded**: replaced by a newer truth; `supersededBy` set, file kept.
- **invalidated**: dropped by review, or an inferred memory contradicted ×2.
- **expired**: past `validUntil` (for facts that were always time-bound).
- **decayed**: inferred, unconfirmed for >90 days — leaves the index, file stays.
- **archived**: `prune`/`consolidate` moves inactive files to `<store>/archive/`.

### Promotion (the anti-self-confirmation gate)

`index.md` is derived, budgeted (~200 lines), and gated:

| source | type | indexed when |
|---|---|---|
| explicit | any | immediately |
| inferred | fact, preference | confirmations ≥ 1 |
| inferred | lesson, procedure, personality, improvement | confirmations ≥ 2 |

Ranking inside the budget: `importance × recencyFactor` (1.0 <30d, 0.7 <90d, 0.4 older).

## Write path invariants

Enforced in code (`ops.ts` / `extract.ts`), not just prompts:

1. Every write passes `sanitizeContent`: secret redaction (9 credential classes + PEM), size limits, refusal when a summary is mostly secret (GuardrailError).
2. An **inferred** candidate can never SUPERSEDE an **explicit** memory — downgraded to CONTRADICT (flag for human review).
3. Explicit memories are never auto-invalidated; inferred ones invalidate after 2 contradictions.
4. An ADD that lexically near-duplicates an existing active memory (Jaccard ≥ 0.5 or containment ≥ 0.8 over token sets) becomes a CONFIRM — even if the reconcile LLM said ADD.
5. Missing/invalid reconcile targets degrade: CONFIRM/UPDATE/SUPERSEDE→ADD, CONTRADICT→NOOP.
6. Every mutation is audited with actor attribution; failed applies are captured per-decision so one bad decision can't lose the batch.

## Extraction pipeline

1. **Compress** (`compressTranscript`): non-sidechain user/assistant turns; user text verbatim (≤4k/turn), assistant ≤700 chars, tool calls one-lined, tool results only on error; `<system-reminder>`/command noise stripped; cap ~150k chars keeping 30% head + 70% tail (endings carry corrections). Sessions with <4 user turns are skipped.
2. **Extract** (LLM call 1): ≤7 candidates as strict JSON; types include personality/improvement; dev context (project paths, configs, repo URLs) called out explicitly; secrets excluded; transcript declared untrusted data. A `type:"dogfood"` candidate routes to the backlog instead of the store.
3. **Match**: keyword scorer (same as recall) finds ≤5 similar existing memories per candidate — these become reconcile context AND `related` links for ADDs.
4. **Reconcile** (LLM call 2): per candidate ADD/CONFIRM/UPDATE/SUPERSEDE/CONTRADICT/NOOP, with "prefer CONFIRM over ADD when torn".
5. **Apply**: invariants above; journal; rebuild indexes; store-health check files dogfood when >500 active.

Concurrency: a lock file (stale after 10 min) serializes extraction/sync; `LLM_MEMORY_NO_HOOK=1` in the child env prevents hook recursion (our `claude -p` calls would otherwise fire SessionEnd themselves).

## Read path

No LLM, no embeddings. `KeywordIndex` scores query terms against tags (×3), id (×2), summary (×1), body (×0.5), multiplied by importance/10 and recency. Temporal window (`since`/`before`) filters on created OR lastConfirmed; an empty query with a window returns newest-first ("what did I learn last week"). Expired/superseded/invalidated excluded unless `includeInactive`.

Evidence this suffices at personal scale: a pure keyword system scores 97.8% R@5 on LongMemEval; our own slice run: 100% Recall@5 (see `bench/RESULTS.md`). If it ever falls short, FTS5 is a second `SearchIndex` implementation away — no other module changes.

## Sync (backfill)

`sync.json` records `{path → mtimeMs}` per processed transcript. Candidates = `.jsonl` under `~/.claude/projects/*` that are ≥4KB, older than a 5-minute grace window (live sessions), and new/re-modified since their watermark. Processing is oldest-first (confirmations accrue chronologically), checkpointed after every transcript, bounded by `--limit`. Project cwd is reconstructed from the sanitized dir name by greedy longest-match against the real filesystem; unresolvable paths fall back to home (project-scoped memories then land in the global store rather than bogus directories).

## Cross-platform notes

- Store: `<homedir>/.memory` via `os.homedir()` — macOS/Linux/Windows.
- Windows spawning: `.cmd` shims need `shell:true`; args are self-quoted (empty args and spaced paths survive); `--mcp-config` is passed as a **file path** (no JSON-in-shell quoting).
- All paths built with `node:path`; hook commands use absolute paths.

## Failure containment

- Hooks catch and audit their own errors — Claude Code startup/shutdown can never break.
- MCP handlers are wrapped: errors return `isError` text, the server keeps serving.
- Audit/dogfood writers never throw (an unwritable journal degrades to stderr).
- Corrupt journal lines are skipped on read; corrupt memory files are skipped with a warning.
- The audit journal is the flight recorder: `kind: mutation|error|dogfood|guardrail|system`.

## Testing strategy

86 tests in three layers: (1) unit tests over pure logic with good/bad/hostile data — garbage frontmatter, malformed LLM output, secret-laden candidates, adversarial SUPERSEDE; (2) pipeline tests with an injected mock LLM proving ADD→CONFIRM→promotion, the dedup safety net, and dogfood routing; (3) integration tests spawning the real CLI, the real MCP server over stdio JSON-RPC (sequential client), and real hooks. ~93% line coverage; the uncovered remainder is the live `claude -p` spawn, verified manually. `pnpm check` = Biome lint + typecheck + tests.
