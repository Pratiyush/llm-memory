import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemory } from "../src/memory.js";
import { findNearDuplicate, KeywordIndex } from "../src/recall.js";
import type { StoreEntry } from "../src/store.js";

function entry(
  summary: string,
  opts: Partial<Parameters<typeof createMemory>[0]> & { tags?: string[] } = {},
): StoreEntry {
  const memory = createMemory({
    type: opts.type ?? "fact",
    source: opts.source ?? "explicit",
    summary,
    tags: opts.tags ?? [],
    importance: opts.importance ?? 7,
  });
  return { memory, scope: "global", filePath: "/dev/null" };
}

test("tag hits outrank summary hits", () => {
  const tagged = entry("Something about tooling choices.", { tags: ["docker"] });
  const summaryOnly = entry("Uses docker for local databases.");
  const index = new KeywordIndex([summaryOnly, tagged]);
  const hits = index.search("docker");
  assert.equal(hits.length, 2);
  assert.equal(hits[0]?.entry, tagged);
});

test("importance scales the score", () => {
  const low = entry("Enjoys writing rust tools.", { importance: 2 });
  const high = entry("Prefers rust for CLI tools.", { importance: 10 });
  const index = new KeywordIndex([low, high]);
  const hits = index.search("rust");
  assert.equal(hits[0]?.entry, high);
});

test("type filter and inactive exclusion", () => {
  const pref = entry("Prefers tabs over spaces.", { type: "preference" });
  const lesson = entry("Tabs break the YAML parser.", { type: "lesson" });
  const dead = entry("Old tabs preference.", { type: "preference" });
  dead.memory.invalidatedAt = "2026-01-01";

  const index = new KeywordIndex([pref, lesson, dead]);
  assert.equal(index.search("tabs").length, 2); // dead excluded by default
  assert.equal(index.search("tabs", { includeInactive: true }).length, 3);
  const onlyLessons = index.search("tabs", { type: "lesson" });
  assert.deepEqual(
    onlyLessons.map((h) => h.entry),
    [lesson],
  );
});

test("no query terms → no hits", () => {
  const index = new KeywordIndex([entry("Anything at all.")]);
  assert.equal(index.search("the of and").length, 0);
});

// -------- temporal recall --------

function datedEntry(summary: string, created: string, lastConfirmed = created): StoreEntry {
  const e = entry(summary);
  e.memory.created = created;
  e.memory.lastConfirmed = lastConfirmed;
  return e;
}

test("since/before window filters keyword hits", () => {
  const old = datedEntry("Learned about docker networking.", "2026-01-01");
  const fresh = datedEntry("Learned docker compose profiles.", "2026-07-01");
  const index = new KeywordIndex([old, fresh], new Date("2026-07-03"));

  const recent = index.search("docker", { since: "2026-06-01" });
  assert.deepEqual(
    recent.map((h) => h.entry),
    [fresh],
  );
  const older = index.search("docker", { before: "2026-06-01" });
  assert.deepEqual(
    older.map((h) => h.entry),
    [old],
  );
});

test("empty query + since = recent mode, newest first", () => {
  const a = datedEntry("Alpha thing.", "2026-06-20");
  const b = datedEntry("Beta thing.", "2026-07-01");
  const c = datedEntry("Old thing.", "2025-01-01");
  const index = new KeywordIndex([a, b, c], new Date("2026-07-03"));

  const hits = index.search("", { since: "2026-06-01" });
  assert.deepEqual(
    hits.map((h) => h.entry),
    [b, a], // newest first, old one outside window
  );
});

test("a memory re-confirmed inside the window counts even if created before it", () => {
  const revived = datedEntry("Ancient but re-confirmed fact.", "2024-01-01", "2026-07-01");
  const index = new KeywordIndex([revived], new Date("2026-07-03"));
  assert.equal(index.search("ancient", { since: "2026-06-01" }).length, 1);
});

test("expired memories (validUntil) are excluded unless includeInactive", () => {
  const e = entry("Node 20 workaround for fetch bug.");
  e.memory.validUntil = "2026-01-01";
  const index = new KeywordIndex([e], new Date("2026-07-03"));
  assert.equal(index.search("workaround fetch").length, 0);
  assert.equal(index.search("workaround fetch", { includeInactive: true }).length, 1);
});

// -------- findNearDuplicate (dedup v2) --------

test("findNearDuplicate catches paraphrases and short restatements", () => {
  const existing = entry("Pratiyush prefers pnpm over npm for all TypeScript projects.", {
    tags: ["tooling", "package-manager"],
  });
  // paraphrase → jaccard route
  assert.equal(
    findNearDuplicate(
      { summary: "Pratiyush prefers pnpm, not npm, for TypeScript projects", tags: ["tooling"] },
      [existing],
    ),
    existing,
  );
  // short restatement → containment route
  assert.equal(findNearDuplicate({ summary: "prefers pnpm over npm" }, [existing]), existing);
});

test("findNearDuplicate ignores different topics, inactive entries, and empty input", () => {
  const existing = entry("Pratiyush prefers pnpm over npm.");
  assert.equal(
    findNearDuplicate({ summary: "The CI mock server needs PORT=0 to avoid collisions" }, [existing]),
    undefined,
  );
  const dead = entry("Pratiyush prefers pnpm over npm.");
  dead.memory.invalidatedAt = "2026-01-01";
  assert.equal(findNearDuplicate({ summary: "prefers pnpm over npm" }, [dead]), undefined);
  assert.equal(findNearDuplicate({ summary: "the of and" }, [existing]), undefined);
});
