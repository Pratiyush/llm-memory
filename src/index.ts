#!/usr/bin/env node
import { parseArgs } from "node:util";

const USAGE = `llm-memory — personal self-learning memory for LLM agents

Usage:
  llm-memory serve                     Run the MCP server on stdio
  llm-memory list [--scope s] [--all]  List memories (default: active only)
  llm-memory save <text> --type t [--scope s] [--tags a,b] [--importance n]
  llm-memory index [--rebuild]         Print the tier-1 index
  llm-memory extract <transcript.jsonl> [--cwd dir] [--session id] [--dry-run]
  llm-memory hook <session-end|session-start>   (reads hook JSON on stdin)
  llm-memory review [drop|promote <id>]         Review recent decisions + flags
  llm-memory history <id>              Walk a memory's supersede chain
  llm-memory prune [--dry-run]         Archive superseded/expired/decayed memories
  llm-memory consolidate [--dry-run]   Merge near-duplicates, then prune
  llm-memory stats                     Store health at a glance
  llm-memory project [<key>|--profiles|--retag]  Projects / standards / backfill tags
  llm-memory session [save|resume|list|board|index-all|migrate]  Episodic notes + resume
  llm-memory attention                 What needs your attention (contradictions, backlog, stale)
  llm-memory analytics [--empty]       Tool-usage log (queries + results; --empty = recalls that missed)
  llm-memory dogfood [add <t>|done <n>|--all]   Self-improvement backlog
  llm-memory sync [--limit n] [--dry-run]       Backfill memories from past sessions
  llm-memory html [--open]             Generate the HTML memory viewer
  llm-memory install                   Wire (or update) Claude Code hooks + MCP server
  llm-memory uninstall [--purge]       Remove hooks + MCP registration (data kept unless --purge)
`;

async function main(): Promise<void> {
  const cmd = process.argv[2];
  const rest = process.argv.slice(3);

  switch (cmd) {
    case "serve": {
      const { serve } = await import("./server.js");
      await serve();
      return; // keep process alive on the stdio transport
    }

    case "list": {
      const { values } = parseArgs({
        args: rest,
        options: { scope: { type: "string" }, all: { type: "boolean", default: false } },
      });
      const { loadAll } = await import("./store.js");
      const { isActive, summaryOf } = await import("./memory.js");
      const entries = loadAll(process.cwd())
        .filter((e) => (values.all ? true : isActive(e.memory)))
        .filter((e) => (values.scope ? e.scope === values.scope : true))
        .sort((a, b) => b.memory.importance - a.memory.importance);
      for (const { memory, scope } of entries) {
        const flag = isActive(memory) ? " " : "✗";
        console.log(
          `${flag} [${memory.id}] (${scope} ${memory.type} ${memory.source} i${memory.importance} ×${memory.confirmations}) ${summaryOf(memory)}`,
        );
      }
      if (entries.length === 0) console.log("No memories yet.");
      return;
    }

    case "save": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          type: { type: "string", default: "fact" },
          scope: { type: "string", default: "global" },
          tags: { type: "string", default: "" },
          importance: { type: "string", default: "7" },
          id: { type: "string" },
          related: { type: "string", default: "" },
          project: { type: "string" },
        },
      });
      const content = positionals.join(" ").trim();
      if (!content) throw new Error("save requires the memory text as an argument");
      const { saveExplicit } = await import("./ops.js");
      const { MEMORY_TYPES } = await import("./memory.js");
      const type = values.type as (typeof MEMORY_TYPES)[number];
      if (!MEMORY_TYPES.includes(type)) throw new Error(`--type must be one of ${MEMORY_TYPES.join("|")}`);
      const [summary, ...detail] = content.split("\n");
      const result = saveExplicit(
        {
          type,
          scope: values.scope === "project" ? "project" : "global",
          summary: (summary ?? "").trim(),
          detail: detail.join("\n").trim(),
          tags: values.tags ? values.tags.split(",") : [],
          importance: Number(values.importance) || 7,
          id: values.id,
          related: values.related
            ? values.related
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : [],
          project: values.project !== undefined ? values.project.trim() || null : undefined,
          source: "explicit",
        },
        process.cwd(),
      );
      console.log(
        result.action === "added"
          ? `Saved [${result.entry.memory.id}] (${result.entry.scope} ${result.entry.memory.type})`
          : `Reinforced existing [${result.entry.memory.id}] (now ×${result.entry.memory.confirmations})`,
      );
      return;
    }

    case "index": {
      const { globalStoreDir, projectStoreDir, readIndex, rebuildAllIndexes } = await import("./store.js");
      rebuildAllIndexes(process.cwd());
      const parts = [readIndex(globalStoreDir()), readIndex(projectStoreDir(process.cwd()))].filter(
        (s): s is string => Boolean(s),
      );
      console.log(parts.length ? parts.join("\n\n") : "No memories yet.");
      return;
    }

    case "extract": {
      const { runExtractCli } = await import("./extract.js");
      await runExtractCli(rest);
      return;
    }

    case "hook": {
      const { runHook } = await import("./hooks.js");
      await runHook(rest[0]);
      return;
    }

    case "review": {
      const { runReviewCli } = await import("./review.js");
      await runReviewCli(rest);
      return;
    }

    case "history": {
      const { runHistoryCli } = await import("./review.js");
      await runHistoryCli(rest);
      return;
    }

    case "prune": {
      const { runPruneCli } = await import("./review.js");
      await runPruneCli(rest);
      return;
    }

    case "consolidate": {
      const { runConsolidateCli } = await import("./review.js");
      await runConsolidateCli(rest);
      return;
    }

    case "stats": {
      const { runStatsCli } = await import("./review.js");
      await runStatsCli(rest);
      return;
    }

    case "project":
    case "projects": {
      const { runProjectCli } = await import("./projects.js");
      await runProjectCli(rest);
      return;
    }

    case "session":
    case "sessions": {
      const { runSessionCli } = await import("./sessions.js");
      await runSessionCli(rest);
      return;
    }

    case "attention": {
      const { runAttentionCli } = await import("./attention.js");
      await runAttentionCli(rest);
      return;
    }

    case "analytics": {
      const { runAnalyticsCli } = await import("./analytics.js");
      await runAnalyticsCli(rest);
      return;
    }

    case "dogfood": {
      const { runDogfoodCli } = await import("./dogfood.js");
      await runDogfoodCli(rest);
      return;
    }

    case "sync": {
      const { runSyncCli } = await import("./sync.js");
      await runSyncCli(rest);
      return;
    }

    case "html": {
      const { runHtmlCli } = await import("./html.js");
      await runHtmlCli(rest);
      return;
    }

    case "uninstall": {
      const { runUninstall } = await import("./install.js");
      await runUninstall(rest);
      return;
    }

    case "install": {
      const { runInstall } = await import("./install.js");
      await runInstall();
      return;
    }

    default:
      console.log(USAGE);
      process.exitCode = cmd && cmd !== "help" && cmd !== "--help" ? 1 : 0;
  }
}

main().catch((err) => {
  console.error(`llm-memory: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
