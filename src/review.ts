import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { audit, readAudit } from "./audit.js";
import { readDogfood } from "./dogfood.js";
import { LIMITS } from "./guardrails.js";
import { isActive, isDecayed, isExpired, isIndexEligible, MEMORY_TYPES, summaryOf, today } from "./memory.js";
import { confirmEntry, logAndReindex } from "./ops.js";
import { findNearDuplicate } from "./recall.js";
import {
  getMemory,
  globalStoreDir,
  loadAll,
  loadConfig,
  projectStoreDir,
  rebuildAllIndexes,
  type StoreEntry,
  saveEntry,
} from "./store.js";

/**
 * `llm-memory review`               — recent extraction decisions + flagged memories
 * `llm-memory review drop <id>`     — invalidate a memory (it was wrong)
 * `llm-memory review promote <id>`  — confirm a memory (promotes lessons toward the index)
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
      logAndReindex("DROP", entry, cwd, undefined, "cli");
      console.log(`Dropped [${id}] (invalidated, file kept).`);
    } else {
      confirmEntry(entry, cwd);
      logAndReindex("PROMOTE", entry, cwd, undefined, "cli");
      console.log(`Promoted [${id}] (now ×${entry.memory.confirmations}).`);
    }
    return;
  }

  const log = readAudit(20, "mutation");
  if (log.length === 0) {
    console.log("No memory mutations in the audit journal yet.");
  } else {
    console.log("Recent memory mutations (newest last):");
    for (const e of log) {
      console.log(
        `  ${e.ts.slice(0, 16)} ${e.actor.padEnd(7)} ${(e.action ?? "?").padEnd(10)} [${e.id ?? "-"}] ${e.summary ?? ""}`,
      );
    }
  }

  const flagged = loadAll(cwd).filter((e) => isActive(e.memory) && e.memory.contradictions > 0);
  if (flagged.length > 0) {
    console.log("\nFlagged (contradicted but still active — decide with review drop/promote):");
    for (const e of flagged) {
      console.log(
        `  [${e.memory.id}] ${e.memory.contradictions} contradiction(s), ${e.memory.source}: ${summaryOf(e.memory)}`,
      );
    }
  }

  const errors = readAudit(5, "error");
  if (errors.length > 0) {
    console.log("\nRecent errors (see audit.jsonl):");
    for (const e of errors) console.log(`  ${e.ts.slice(0, 16)} [${e.actor}] ${e.action}: ${e.detail}`);
  }
  console.log("\nCommands: llm-memory review drop <id> | promote <id>");
}

function pruneReason(entry: StoreEntry): string | null {
  const m = entry.memory;
  if (m.supersededBy) return `superseded by ${m.supersededBy}`;
  if (m.invalidatedAt) return "invalidated";
  if (isExpired(m)) return `expired (validUntil ${m.validUntil})`;
  if (isDecayed(m)) return "decayed (unconfirmed >90d)";
  return null;
}

/** Move superseded/invalidated/expired/decayed memories into <store>/archive/. */
export async function runPruneCli(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { "dry-run": { type: "boolean", default: false } } });
  const cwd = process.cwd();
  const prunable = loadAll(cwd)
    .map((entry) => ({ entry, reason: pruneReason(entry) }))
    .filter((p): p is { entry: StoreEntry; reason: string } => p.reason !== null);

  if (prunable.length === 0) {
    console.log("Nothing to prune.");
    return;
  }
  for (const { entry, reason } of prunable) {
    if (values["dry-run"]) {
      console.log(`would archive [${entry.memory.id}] — ${reason}`);
      continue;
    }
    const storeDir = entry.scope === "global" ? globalStoreDir() : projectStoreDir(cwd);
    if (!storeDir) continue;
    const archiveDir = path.join(storeDir, "archive");
    fs.mkdirSync(archiveDir, { recursive: true });
    fs.renameSync(entry.filePath, path.join(archiveDir, path.basename(entry.filePath)));
    audit({
      kind: "mutation",
      actor: "cli",
      action: "ARCHIVE",
      id: entry.memory.id,
      scope: entry.scope,
      summary: reason,
    });
    console.log(`archived [${entry.memory.id}] — ${reason}`);
  }
  if (!values["dry-run"]) rebuildAllIndexes(cwd);
}

/**
 * `llm-memory consolidate [--dry-run]` — on-demand store maintenance:
 * (1) merge lexical near-duplicate pairs (higher-confirmed one wins, the
 * other is superseded and linked), then (2) archive everything prunable.
 * Deterministic and LLM-free by design; run it occasionally or via cron.
 */
export async function runConsolidateCli(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { "dry-run": { type: "boolean", default: false } } });
  const cwd = process.cwd();
  const dryRun = values["dry-run"];

  const active = loadAll(cwd).filter((e) => isActive(e.memory));
  const consumed = new Set<string>();
  let merges = 0;

  for (const entry of active) {
    if (consumed.has(entry.memory.id)) continue;
    const others = active.filter((e) => e !== entry && !consumed.has(e.memory.id));
    const dup = findNearDuplicate(
      { summary: summaryOf(entry.memory), tags: entry.memory.tags, type: entry.memory.type },
      others,
    );
    if (!dup || dup.scope !== entry.scope) continue;

    // keep the more-confirmed memory, fold the other into it
    const [keep, fold] = dup.memory.confirmations >= entry.memory.confirmations ? [dup, entry] : [entry, dup];
    merges += 1;
    consumed.add(fold.memory.id);
    if (dryRun) {
      console.log(`would merge [${fold.memory.id}] into [${keep.memory.id}]`);
      continue;
    }
    keep.memory.confirmations += fold.memory.confirmations;
    keep.memory.tags = [...new Set([...keep.memory.tags, ...fold.memory.tags])].slice(0, LIMITS.maxTags);
    saveEntry(keep);
    fold.memory.supersededBy = keep.memory.id;
    fold.memory.invalidatedAt = today();
    fold.memory.body += `\n\nSuperseded by [[${keep.memory.id}]] (consolidation merge).`;
    saveEntry(fold);
    audit({
      kind: "mutation",
      actor: "cli",
      action: "MERGE",
      id: fold.memory.id,
      scope: fold.scope,
      summary: `merged into ${keep.memory.id}`,
    });
    console.log(`merged [${fold.memory.id}] → [${keep.memory.id}]`);
  }
  if (merges === 0) console.log("No near-duplicate pairs found.");

  await runPruneCli(dryRun ? ["--dry-run"] : []);
  if (!dryRun) rebuildAllIndexes(cwd);
}

/**
 * `llm-memory history <id>` — time-travel introspection: walk the supersede
 * chain through a memory (oldest ancestor → newest descendant), showing how
 * a belief evolved. Works from any id in the chain (dogfood #2).
 */
export async function runHistoryCli(args: string[]): Promise<void> {
  const [id] = args;
  if (!id) throw new Error("usage: llm-memory history <id>");
  const cwd = process.cwd();
  const entries = loadAll(cwd);
  const byId = new Map(entries.map((e) => [e.memory.id, e]));
  const parentOf = new Map<string, string>(); // child id → its predecessor
  for (const e of entries) {
    if (e.memory.supersededBy) parentOf.set(e.memory.supersededBy, e.memory.id);
  }
  if (!byId.has(id)) throw new Error(`no memory with id [${id}] (archived files aren't searched)`);

  // walk back to the oldest ancestor, then forward to the newest descendant
  let cursor = id;
  const guard = new Set<string>();
  while (parentOf.has(cursor) && !guard.has(cursor)) {
    guard.add(cursor);
    cursor = parentOf.get(cursor)!;
  }
  const chain: string[] = [];
  while (cursor && byId.has(cursor) && !chain.includes(cursor)) {
    chain.push(cursor);
    cursor = byId.get(cursor)!.memory.supersededBy ?? "";
  }

  console.log(`Supersede chain (${chain.length} version${chain.length === 1 ? "" : "s"}, oldest first):\n`);
  for (const [i, cid] of chain.entries()) {
    const e = byId.get(cid)!;
    const m = e.memory;
    const status = isActive(m) ? "ACTIVE" : m.supersededBy ? "superseded" : "invalidated";
    const marker = cid === id ? "▶" : " ";
    console.log(
      `${marker} ${i + 1}. [${m.id}] (${status}, ${m.created} → ${m.lastConfirmed}, ×${m.confirmations})`,
    );
    console.log(`     ${summaryOf(m)}`);
    if (m.related.length) console.log(`     related: ${m.related.join(", ")}`);
  }
  if (chain.length === 1) console.log("\n(no supersessions — this memory has never been replaced)");
}

/** `llm-memory stats` — store health at a glance; feeds the dogfood loop. */
export async function runStatsCli(_args: string[]): Promise<void> {
  const cwd = process.cwd();
  const entries = loadAll(cwd);
  const now = new Date();

  const by = (fn: (e: StoreEntry) => string): Record<string, number> => {
    const acc: Record<string, number> = {};
    for (const e of entries) acc[fn(e)] = (acc[fn(e)] ?? 0) + 1;
    return acc;
  };
  const fmt = (r: Record<string, number>) =>
    Object.entries(r)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k}=${v}`)
      .join("  ") || "(none)";

  const active = entries.filter((e) => isActive(e.memory, now));
  const indexed = entries.filter((e) => isIndexEligible(e.memory, now));
  const pendingLessons = entries.filter(
    (e) =>
      isActive(e.memory, now) &&
      e.memory.source === "inferred" &&
      (e.memory.type === "lesson" || e.memory.type === "procedure") &&
      e.memory.confirmations < 2,
  );

  console.log(`Memories: ${entries.length} total, ${active.length} active, ${indexed.length} in index`);
  console.log(`  by scope:  ${fmt(by((e) => e.scope))}`);
  console.log(`  by type:   ${fmt(by((e) => e.memory.type))}`);
  console.log(`  by source: ${fmt(by((e) => e.memory.source))}`);
  console.log(
    `  inactive:  superseded=${entries.filter((e) => e.memory.supersededBy).length}  invalidated=${entries.filter((e) => e.memory.invalidatedAt && !e.memory.supersededBy).length}  expired=${entries.filter((e) => isExpired(e.memory, now)).length}  decayed=${entries.filter((e) => isDecayed(e.memory, now)).length}`,
  );
  console.log(
    `Promotion pipeline: ${pendingLessons.length} inferred lesson(s)/procedure(s) awaiting 2nd confirmation`,
  );
  console.log(
    `Index budget: ${indexed.length} eligible lines vs ${loadConfig().indexBudgetLines} budget (types: ${MEMORY_TYPES.join("/")})`,
  );

  const mutations = readAudit(1000, "mutation");
  const recent = mutations.filter((m) => Date.parse(m.ts) > now.getTime() - 30 * 86_400_000);
  const byAction: Record<string, number> = {};
  for (const m of recent) byAction[m.action ?? "?"] = (byAction[m.action ?? "?"] ?? 0) + 1;
  console.log(`Mutations (30d): ${fmt(byAction)}`);
  console.log(
    `Errors (30d): ${readAudit(1000, "error").filter((m) => Date.parse(m.ts) > now.getTime() - 30 * 86_400_000).length}   Dogfood backlog: ${readDogfood().length} open`,
  );
}
