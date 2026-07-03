import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemory } from "../src/memory.js";
import { KeywordIndex } from "../src/recall.js";
import { StoreEntry } from "../src/store.js";

function entry(summary: string, opts: Partial<Parameters<typeof createMemory>[0]> & { tags?: string[] } = {}): StoreEntry {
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
  assert.deepEqual(onlyLessons.map((h) => h.entry), [lesson]);
});

test("no query terms → no hits", () => {
  const index = new KeywordIndex([entry("Anything at all.")]);
  assert.equal(index.search("the of and").length, 0);
});
