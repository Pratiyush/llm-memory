import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { createMemory } from "../src/memory.js";
import { saveExplicit } from "../src/ops.js";
import {
  addMemory,
  globalStoreDir,
  listMemories,
  projectStoreDir,
  rebuildIndex,
  uniqueId,
} from "../src/store.js";

let home: string;
let project: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "llm-mem-home-"));
  project = fs.mkdtempSync(path.join(os.tmpdir(), "llm-mem-proj-"));
  process.env.LLM_MEMORY_HOME = home;
});

test("write → list round-trip and unique id collision handling", () => {
  const a = createMemory({ type: "fact", source: "explicit", summary: "Fact one." });
  addMemory(globalStoreDir(), "global", a, project);
  const b = createMemory({ type: "fact", source: "explicit", summary: "Fact one." }); // same slug
  b.body = "Fact one, but different.";
  addMemory(globalStoreDir(), "global", b, project);

  const entries = listMemories(globalStoreDir(), "global");
  const ids = entries.map((e) => e.memory.id).sort();
  assert.deepEqual(ids, ["fact-one", "fact-one-2"]);
  assert.equal(uniqueId("fact-one", new Set(ids)), "fact-one-3");
});

test("project store resolves via .git and never collides with global", () => {
  fs.mkdirSync(path.join(project, "sub", "dir", ".git"), { recursive: true });
  const resolved = projectStoreDir(path.join(project, "sub", "dir"));
  assert.equal(resolved, path.join(project, "sub", "dir", ".llm-memory"));

  // when the resolved project store would BE the global store (default layout:
  // global = ~/.llm-memory, cwd = ~) it must return null, not a duplicate
  process.env.LLM_MEMORY_HOME = path.join(project, ".llm-memory");
  assert.equal(projectStoreDir(project), null);
  process.env.LLM_MEMORY_HOME = home;
});

test("index rebuild applies promotion gating and budget", () => {
  const store = globalStoreDir();
  const explicitPref = createMemory({
    type: "preference",
    source: "explicit",
    summary: "Explicit preference.",
  });
  const inferredLesson1 = createMemory({ type: "lesson", source: "inferred", summary: "Lesson seen once." });
  const inferredLesson2 = createMemory({ type: "lesson", source: "inferred", summary: "Lesson seen twice." });
  inferredLesson2.confirmations = 2;
  const superseded = createMemory({ type: "fact", source: "explicit", summary: "Superseded fact." });
  superseded.supersededBy = "something-newer";

  for (const m of [explicitPref, inferredLesson1, inferredLesson2, superseded]) {
    addMemory(store, "global", m, project);
  }

  const index = rebuildIndex(store, "global");
  assert.match(index, /Explicit preference\./);
  assert.match(index, /Lesson seen twice\./);
  assert.doesNotMatch(index, /Lesson seen once\./); // gated: inferred lesson ×1
  assert.doesNotMatch(index, /Superseded fact\./);

  // tiny budget forces omission note
  const tiny = rebuildIndex(store, "global", 13);
  assert.match(tiny, /\+\d+ more memories not shown/);
});

test("saveExplicit with a custom id is idempotent — re-save updates in place, no -2 duplicate", () => {
  const first = saveExplicit(
    {
      type: "reference",
      scope: "global",
      summary: "CEO voice.",
      detail: "v1 body.",
      id: "exec-voice-persona-ceo",
      tags: ["exec-voice"],
    },
    project,
  );
  assert.equal(first.action, "added");
  assert.equal(first.entry.memory.id, "exec-voice-persona-ceo");

  const second = saveExplicit(
    {
      type: "reference",
      scope: "global",
      summary: "CEO voice.",
      detail: "v2 body, richer.",
      id: "exec-voice-persona-ceo",
      related: ["exec-voice-style"],
    },
    project,
  );
  assert.equal(second.action, "confirmed"); // updated, not added
  assert.equal(listMemories(globalStoreDir(), "global").length, 1); // no exec-voice-persona-ceo-2
  assert.match(second.entry.memory.body, /v2 body, richer/);
  assert.ok(second.entry.memory.related.includes("exec-voice-style"));
});

test("saveExplicit reinforces near-duplicates instead of duplicating", () => {
  const first = saveExplicit(
    { type: "preference", scope: "global", summary: "Pratiyush prefers pnpm over npm.", tags: ["tooling"] },
    project,
  );
  assert.equal(first.action, "added");
  const second = saveExplicit(
    {
      type: "preference",
      scope: "global",
      summary: "Prefers pnpm, not npm, for installs.",
      tags: ["tooling"],
    },
    project,
  );
  assert.equal(second.action, "confirmed");
  assert.equal(second.entry.memory.confirmations, 2);
  assert.equal(listMemories(globalStoreDir(), "global").length, 1);
});
