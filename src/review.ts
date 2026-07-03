import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { isActive, isDecayed, summaryOf, today } from "./memory.js";
import { confirmEntry } from "./ops.js";
import {
  getMemory,
  globalStoreDir,
  loadAll,
  projectStoreDir,
  readLog,
  rebuildAllIndexes,
  saveEntry,
} from "./store.js";

/**
 * `llm-memory review`            — show recent extraction decisions + flagged memories
 * `llm-memory review drop <id>`  — invalidate a memory (it was wrong)
 * `llm-memory review promote <id>` — confirm a memory (promotes lessons toward the index)
 */
export async function runReviewCli(args: string[]): Promise<void> {
  const [action, id] = args;
  const cwd = process.cwd();

  if (action === "drop" || action === "promote") {
    if (!id) throw new Error(`usage: llm-memory review ${action} <id>`);
    const entry = getMemory(cwd, id);
    if (!entry) throw new Error(`no memory with id [${id}]`);
    if (action === "drop") {
      entry.memory.invalidatedAt = today();
      saveEntry(entry);
      console.log(`Dropped [${id}] (invalidated, file kept).`);
    } else {
      confirmEntry(entry, cwd);
      console.log(`Promoted [${id}] (now ×${entry.memory.confirmations}).`);
    }
    rebuildAllIndexes(cwd);
    return;
  }

  const log = readLog(20);
  if (log.length === 0) {
    console.log("No extraction decisions logged yet.");
  } else {
    console.log("Recent extraction decisions (newest last):");
    for (const e of log) {
      console.log(`  ${e.ts.slice(0, 16)} ${e.action.padEnd(10)} [${e.id}] ${e.summary}`);
    }
  }

  const flagged = loadAll(cwd).filter(
    (e) => isActive(e.memory) && e.memory.contradictions > 0
  );
  if (flagged.length > 0) {
    console.log("\nFlagged (contradicted but still active — decide with review drop/promote):");
    for (const e of flagged) {
      console.log(
        `  [${e.memory.id}] ${e.memory.contradictions} contradiction(s), ${e.memory.source}: ${summaryOf(e.memory)}`
      );
    }
  }
  console.log("\nCommands: llm-memory review drop <id> | promote <id>");
}

/** Move superseded/invalidated/decayed memories into <store>/archive/. */
export async function runPruneCli(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { "dry-run": { type: "boolean", default: false } } });
  const cwd = process.cwd();
  const prunable = loadAll(cwd).filter((e) => !isActive(e.memory) || isDecayed(e.memory));

  if (prunable.length === 0) {
    console.log("Nothing to prune.");
    return;
  }
  for (const entry of prunable) {
    const reason = entry.memory.supersededBy
      ? `superseded by ${entry.memory.supersededBy}`
      : entry.memory.invalidatedAt
        ? "invalidated"
        : "decayed (unconfirmed >90d)";
    if (values["dry-run"]) {
      console.log(`would archive [${entry.memory.id}] — ${reason}`);
      continue;
    }
    const storeDir = entry.scope === "global" ? globalStoreDir() : projectStoreDir(cwd);
    if (!storeDir) continue;
    const archiveDir = path.join(storeDir, "archive");
    fs.mkdirSync(archiveDir, { recursive: true });
    fs.renameSync(entry.filePath, path.join(archiveDir, path.basename(entry.filePath)));
    console.log(`archived [${entry.memory.id}] — ${reason}`);
  }
  if (!values["dry-run"]) rebuildAllIndexes(cwd);
}
