import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { runExtraction } from "../src/extract.js";
import { createMemory, parseMemory, serializeMemory } from "../src/memory.js";
import { saveExplicit } from "../src/ops.js";
import { listProjects, projectEntries, renderProjectProfile } from "../src/projects.js";
import { findNearDuplicate } from "../src/recall.js";
import { addMemory, globalStoreDir, listMemories, projectKey, saveEntry } from "../src/store.js";

const FIXTURE = path.join(
  path.dirname(new URL(import.meta.url).pathname),
  "fixtures",
  "fake-transcript.jsonl",
);

let home: string;
let repo: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "llm-proj-"));
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "My-Repo-"));
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  process.env.LLM_MEMORY_HOME = home;
});

test("projectKey derives a kebab key from git/package root, null for home", () => {
  assert.equal(
    projectKey(repo),
    path
      .basename(repo)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-"),
  );
  const nested = path.join(repo, "src", "deep");
  fs.mkdirSync(nested, { recursive: true });
  assert.equal(projectKey(nested), projectKey(repo)); // walks up to the git root
  assert.equal(projectKey(os.homedir()), null);

  const pkgRepo = fs.mkdtempSync(path.join(os.tmpdir(), "pkg-proj-"));
  fs.writeFileSync(path.join(pkgRepo, "package.json"), "{}");
  assert.equal(
    projectKey(pkgRepo),
    path
      .basename(pkgRepo)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-"),
  );
});

test("project field round-trips through frontmatter", () => {
  const m = createMemory({
    type: "fact",
    source: "inferred",
    summary: "The API lives in apps/api.",
    project: "Stock-Finder",
  });
  assert.equal(m.project, "stock-finder"); // slugified
  const parsed = parseMemory(serializeMemory(m));
  assert.equal(parsed.project, "stock-finder");

  const personal = createMemory({ type: "preference", source: "explicit", summary: "Prefers pnpm." });
  assert.equal(personal.project, null);
});

test("findNearDuplicate never merges across projects", () => {
  const a = createMemory({
    type: "fact",
    source: "inferred",
    summary: "Uses uv for package management.",
    project: "stock-finder",
  });
  const entryA = { memory: a, scope: "global" as const, filePath: "/dev/null" };
  // same text, different project → NOT a duplicate
  assert.equal(
    findNearDuplicate({ summary: "Uses uv for package management.", project: "pyindicators" }, [entryA]),
    undefined,
  );
  // same project → duplicate
  assert.equal(
    findNearDuplicate({ summary: "Uses uv for package management.", project: "stock-finder" }, [entryA]),
    entryA,
  );
  // unassigned candidate vs project memory → not merged
  assert.equal(
    findNearDuplicate({ summary: "Uses uv for package management.", project: null }, [entryA]),
    undefined,
  );
});

test("listProjects groups and counts; personal memories excluded", () => {
  for (const [summary, project] of [
    ["A", "stock-finder"],
    ["B", "stock-finder"],
    ["C", "pyindicators"],
    ["D", null],
  ] as const) {
    addMemory(
      globalStoreDir(),
      "global",
      createMemory({ type: "fact", source: "inferred", summary: `Fact ${summary}.`, project }),
      repo,
    );
  }
  const projects = listProjects(repo);
  assert.deepEqual(
    projects.map((p) => `${p.key}:${p.active}`),
    ["stock-finder:2", "pyindicators:1"],
  );
});

test("renderProjectProfile sections the standards and preserves the manual Notes block", () => {
  addMemory(
    globalStoreDir(),
    "global",
    createMemory({
      type: "preference",
      source: "explicit",
      summary: "Use uv, never pip.",
      project: "sf",
      importance: 9,
    }),
    repo,
  );
  addMemory(
    globalStoreDir(),
    "global",
    createMemory({ type: "fact", source: "inferred", summary: "API at apps/api.", project: "sf" }),
    repo,
  );

  const first = renderProjectProfile(repo, "sf");
  assert.match(first, /# Project: sf/);
  assert.match(first, /## Standards & Conventions/);
  assert.match(first, /Use uv, never pip\./);
  assert.match(first, /## Facts/);

  // simulate the user editing the Notes block, then regenerate
  const edited = first.replace(
    /_Add your own standards here.*_/,
    "My hand-written standard: prefer small PRs.",
  );
  const second = renderProjectProfile(repo, "sf", edited);
  assert.match(second, /My hand-written standard: prefer small PRs\./); // preserved
  assert.match(second, /Use uv, never pip\./); // regenerated content still present
});

test("retag assigns projects to untagged memories in place, preserving counts", async () => {
  const { runRetagCli } = await import("../src/projects.js");
  const sf = addMemory(
    globalStoreDir(),
    "global",
    createMemory({ type: "fact", source: "inferred", summary: "The API lives in apps/api." }),
    repo,
  );
  sf.memory.confirmations = 3;
  saveEntry(sf);
  addMemory(
    globalStoreDir(),
    "global",
    createMemory({ type: "preference", source: "explicit", summary: "Prefers dark mode everywhere." }),
    repo,
  );

  const mock = async (prompt: string): Promise<string> =>
    JSON.stringify([
      { id: "the-api-lives-in-apps-api", project: "stock-finder" },
      { id: "prefers-dark-mode-everywhere", project: null },
    ]);

  await runRetagCli([], mock);
  const all = listMemories(globalStoreDir(), "global");
  const tagged = all.find((e) => e.memory.id === "the-api-lives-in-apps-api");
  assert.equal(tagged?.memory.project, "stock-finder");
  assert.equal(tagged?.memory.confirmations, 3); // count preserved, no duplicate created
  assert.equal(all.find((e) => e.memory.id === "prefers-dark-mode-everywhere")?.memory.project, null);
  assert.equal(all.length, 2); // no new memories
});

test("extraction sets project on candidates and keeps cross-project apart", async () => {
  // seed a stock-finder memory, then extract a pyindicators session that restates it
  const seeded = saveExplicit(
    {
      type: "fact",
      scope: "global",
      source: "inferred",
      summary: "Uses uv for installs.",
      project: "stock-finder",
    },
    repo,
  );
  assert.equal(seeded.entry.memory.project, "stock-finder");

  const mock = async (prompt: string): Promise<string> => {
    if (prompt.includes("memory-extraction")) {
      return JSON.stringify([
        {
          type: "fact",
          project: "pyindicators",
          source: "inferred",
          summary: "Uses uv for installs.",
          detail: "",
          tags: ["python"],
          importance: 6,
        },
        {
          type: "preference",
          project: null,
          source: "explicit",
          summary: "Prefers small PRs.",
          detail: "",
          tags: ["git"],
          importance: 8,
        },
      ]);
    }
    // reconcile: LLM wrongly says CONFIRM into the stock-finder memory
    return `[{"index":0,"action":"CONFIRM","targetId":"${seeded.entry.memory.id}"},{"index":1,"action":"ADD"}]`;
  };

  const result = await runExtraction(FIXTURE, { cwd: repo, sessionId: "projtest" }, { llm: mock });
  // cross-project CONFIRM must be forced to ADD, not merged into stock-finder
  assert.match(result.decisions[0]?.applied ?? "", /^added/);

  const all = listMemories(globalStoreDir(), "global");
  const uvMemories = all.filter((e) => e.memory.summary?.includes("uv") || e.memory.body.includes("uv"));
  const projects = new Set(uvMemories.map((e) => e.memory.project));
  assert.ok(projects.has("stock-finder") && projects.has("pyindicators")); // both kept, separate
  const pref = all.find((e) => e.memory.body.includes("small PRs"));
  assert.equal(pref?.memory.project, null); // personal preference stayed unassigned
});
