import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { acquireLock, releaseLock } from "../src/extract.js";
import { parseJsonArray } from "../src/llm.js";
import { createMemory } from "../src/memory.js";
import { runConsolidateCli, runReviewCli } from "../src/review.js";
import { addMemory, globalStoreDir, listMemories } from "../src/store.js";

let home: string;
let project: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "llm-mem-maint-"));
  project = fs.mkdtempSync(path.join(os.tmpdir(), "llm-mem-maint-proj-"));
  process.env.LLM_MEMORY_HOME = home;
  process.chdir(project);
});

/** Insert two near-duplicate memories directly (bypassing the save-path dedup). */
function seedNearDuplicates() {
  const a = createMemory({
    type: "preference",
    source: "explicit",
    summary: "Pratiyush prefers pnpm over npm for TypeScript projects.",
    tags: ["pnpm", "tooling"],
  });
  const b = createMemory({
    type: "preference",
    source: "explicit",
    summary: "Pratiyush prefers pnpm rather than npm in TypeScript projects.",
    tags: ["pnpm"],
  });
  b.confirmations = 3; // b should win the merge
  addMemory(globalStoreDir(), "global", a, project);
  addMemory(globalStoreDir(), "global", b, project);
  return { a, b };
}

test("consolidate --dry-run previews the merge without touching files", async () => {
  seedNearDuplicates();
  await runConsolidateCli(["--dry-run"]);
  const entries = listMemories(globalStoreDir(), "global");
  assert.equal(entries.length, 2);
  assert.ok(entries.every((e) => e.memory.supersededBy === null));
});

test("consolidate merges near-duplicates into the more-confirmed one, then prunes", async () => {
  const { b } = seedNearDuplicates();
  await runConsolidateCli([]);

  const entries = listMemories(globalStoreDir(), "global");
  // the folded memory was archived by the prune pass; the winner remains
  assert.equal(entries.length, 1);
  const winner = entries[0]!;
  assert.equal(winner.memory.id, b.id);
  assert.equal(winner.memory.confirmations, 4); // 3 + 1 folded
  const archived = fs.readdirSync(path.join(home, "archive"));
  assert.equal(archived.length, 1);
  const archivedRaw = fs.readFileSync(path.join(home, "archive", archived[0]!), "utf8");
  assert.match(archivedRaw, new RegExp(`supersededBy: ${b.id}`));
  assert.match(archivedRaw, /consolidation merge/);
});

test("review drop invalidates and promote confirms", async () => {
  const m = createMemory({
    type: "lesson",
    source: "inferred",
    summary: "Restarting the daemon fixes the stale cache issue.",
  });
  addMemory(globalStoreDir(), "global", m, project);

  await runReviewCli(["promote", m.id]);
  let entries = listMemories(globalStoreDir(), "global");
  assert.equal(entries[0]?.memory.confirmations, 2);

  await runReviewCli(["drop", m.id]);
  entries = listMemories(globalStoreDir(), "global");
  assert.notEqual(entries[0]?.memory.invalidatedAt, null);

  await assert.rejects(runReviewCli(["drop", "no-such-id"]), /no memory with id/);
  await assert.rejects(runReviewCli(["drop"]), /usage/);
});

test("extraction lock: acquire, contend, release, stale takeover", () => {
  assert.equal(acquireLock(), true);
  assert.equal(acquireLock(), false); // held
  releaseLock();
  assert.equal(acquireLock(), true);
  // stale lock (mtime 20 min ago) is taken over
  releaseLock();
  fs.writeFileSync(path.join(home, ".lock"), "999999");
  const old = Date.now() / 1000 - 20 * 60;
  fs.utimesSync(path.join(home, ".lock"), old, old);
  assert.equal(acquireLock(), true);
  releaseLock();
});

test("parseJsonArray handles fences, prose, nesting, and garbage", () => {
  assert.deepEqual(parseJsonArray("```json\n[1,2]\n```"), [1, 2]);
  assert.deepEqual(parseJsonArray('Here you go: [{"a":[1]}] enjoy!'), [{ a: [1] }]);
  assert.deepEqual(parseJsonArray("[]"), []);
  assert.deepEqual(parseJsonArray('```\n[{"x":"has ] bracket"}]\n```'), [{ x: "has ] bracket" }]);
  assert.throws(() => parseJsonArray("no array here at all"), /JSON array/);
  assert.throws(() => parseJsonArray('{"object":"not-array"}'), /JSON array/);
});
