# llm-memory — Usage Guide

Everything you do day-to-day with your memory system.

## Setup (once)

```bash
cd ~/Desktop/AI/llm-memory
pnpm install && pnpm build && pnpm test
node dist/index.js install
```

`install` migrates any pre-v0.6 store from `~/.llm-memory` to `~/.memory`, wires the SessionStart/SessionEnd hooks into `~/.claude/settings.json` (merging — your other hooks are untouched; a `.bak` backup is written), and registers the `llm-memory` MCP server at user scope. Running it again later **updates** an existing install (stale hook paths are replaced, the MCP registration is refreshed).

To remove: `node dist/index.js uninstall` — hooks and MCP registration are removed, your memories are kept. Add `--purge` to delete the data too.

Works on macOS, Linux, and Windows (the store is `<your home>/.memory` everywhere).

## Daily use — you do nothing

It's fully automatic. Every session, with no action from you:

- **Session start**: your memory index is injected (`<memory-index>`), plus a one-line **needs-attention** nudge if anything wants a decision. The agent knows your preferences without being told.
- **During a session**: say "remember that I …" → `memory_save`; "what do you know about X?" → `memory_recall`; "what did I learn last week?" → temporal recall; "save/resume session" → the session tools.
- **Session end** (and on context compaction): a background pass (~1 min) extracts durable memories *and* writes this conversation's session note with a `claude --resume` id. Everything derived — index, HTML viewer, project profiles — regenerates.

**The one thing to check occasionally:** `llm-memory attention` (or just react to the injected nudge). It lists the few things needing you: contradicted memories to keep/drop, stale open sessions, the system's dogfood backlog, recent errors. If it says "running clean," there's nothing to do.

## Backfill old sessions (sync)

Sync is **manual by design** — ask for it in any Claude Code session:

> "Sync my memory from past sessions"

The agent calls `memory_sync`, which processes unprocessed transcripts in the background (watermarked — each sync continues where the last stopped). Or from the shell:

```bash
llm-memory sync --dry-run      # see what would be processed
llm-memory sync --limit 20     # process up to 20 transcripts (~2 LLM calls each)
```

## Reviewing what it learned

```bash
llm-memory attention           # what needs a decision (start here)
llm-memory list                # every active memory
llm-memory stats               # store health, promotion pipeline, 30-day activity
llm-memory project [<key>]     # projects, or one project's standards
llm-memory session [list|board|resume <q>]  # resume board / continue past work
llm-memory review drop|promote <id>          # a memory is wrong / confirm it
llm-memory history <id>        # how a belief evolved (supersede chain)
llm-memory html --open         # browse everything in the HTML viewer (light/dark)
```

Sessions & resume: every conversation auto-lands a note (`~/.memory/sessions/`). `llm-memory session board` is your laptop-wide resume board; `session resume <topic>` prints the `claude --resume` command + context to pick up past work. (This replaced the standalone `session` skill.)

Or open `~/.memory` as an **Obsidian vault** — index and memories are wikilinked.

## Maintenance (occasionally)

```bash
llm-memory consolidate --dry-run   # preview near-duplicate merges
llm-memory consolidate             # merge, then archive superseded/expired/decayed
llm-memory prune                   # archive-only pass
llm-memory dogfood                 # what the system thinks should be improved about itself
```

## Fixing a memory

Memories are markdown files — edit them directly (`~/.memory/memories/<type>/<id>.md`), or tell the agent ("actually I prefer X now") and it will supersede the old one. Nothing is ever hard-deleted: superseded/invalidated files stay, linked, and `prune` archives them.

## Escape hatches

- `LLM_MEMORY_NO_HOOK=1` — disable hooks for a shell/session.
- `LLM_MEMORY_HOME=/path` — use a different store (tests use this).
- `~/.memory/config.json` — `{ "model": "claude-opus-4-8", "llm": "cli" | "sdk", "indexBudgetLines": 200 }`.
- Everything the system does is journaled: `~/.memory/audit.jsonl`, background output in `~/.memory/extract.log`.
