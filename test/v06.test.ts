import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { buildViewerHtml, mdToHtml } from "../src/html.js";
import { createMemory, isIndexEligible } from "../src/memory.js";
import { addMemory, globalStoreDir, rebuildIndex } from "../src/store.js";
import { findSyncCandidates, projectDirToCwd, readSyncState, runSync } from "../src/sync.js";

let home: string;
let project: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "llm-mem-v06-"));
  project = fs.mkdtempSync(path.join(os.tmpdir(), "llm-mem-v06-proj-"));
  process.env.LLM_MEMORY_HOME = home;
  delete process.env.CLAUDE_PROJECTS_DIR;
});

// ---------------- new memory types ----------------

test("personality and improvement types gate like lessons (×2 for inferred)", () => {
  const personality = createMemory({
    type: "personality",
    source: "inferred",
    summary: "Pratiyush likes to be challenged before implementation.",
  });
  assert.equal(isIndexEligible(personality), false);
  personality.confirmations = 2;
  assert.equal(isIndexEligible(personality), true);

  const improvement = createMemory({
    type: "improvement",
    source: "explicit",
    summary: "Consider smaller commits for easier reviews.",
  });
  assert.equal(isIndexEligible(improvement), true); // explicit is immediate
});

test("new types get their own index sections", () => {
  const m = createMemory({
    type: "improvement",
    source: "explicit",
    summary: "Batch related questions instead of one-at-a-time.",
  });
  addMemory(globalStoreDir(), "global", m, project);
  const index = rebuildIndex(globalStoreDir(), "global");
  assert.match(index, /## Improvement Suggestions/);
  assert.match(index, /Batch related questions/);
});

// ---------------- md → html ----------------

test("mdToHtml renders the memory-body subset", () => {
  const html = mdToHtml(
    "Summary with **bold** and `code`.\n\n- item one\n- item [link](https://example.com)\n\n```\nraw < code >\n```\n\nSee [[other-memory]].",
  );
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<code>code<\/code>/);
  assert.match(html, /<ul>\n<li>item one<\/li>/);
  assert.match(html, /<a href="https:\/\/example.com" rel="noopener">link<\/a>/);
  assert.match(html, /<pre><code>\nraw &lt; code &gt;/);
  assert.match(html, /<a class="wiki" href="#m-other-memory">other-memory<\/a>/);
});

test("mdToHtml escapes hostile content (memories are untrusted input)", () => {
  const html = mdToHtml('<script>alert("xss")</script> and <img onerror=x>');
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<img/);
});

test("viewer is light by default with a persisted dark toggle", () => {
  const html = buildViewerHtml([]);
  // :root (default, light) comes first; dark palette only under [data-theme=dark]
  assert.ok(html.indexOf(":root{--bg:#f6f7f9") < html.indexOf("[data-theme=dark]{--bg:#0f1117"));
  assert.doesNotMatch(html, /<html[^>]*data-theme/); // no dark attr baked in — light default
  assert.match(html, /id="theme"/);
  assert.match(html, /llm-memory-theme/); // localStorage persistence
});

test("viewer auto-refreshes on status change once it exists (not before)", async () => {
  const { saveExplicit } = await import("../src/ops.js");
  const { regenerateViewerIfExists, viewerPath } = await import("../src/html.js");
  const { getMemory } = await import("../src/store.js");
  const { contradictEntry, logAndReindex } = await import("../src/ops.js");

  // before opting in: mutations must NOT create the viewer
  const s = saveExplicit(
    { type: "lesson", scope: "global", source: "inferred", summary: "Restart fixes the stale cache." },
    project,
  );
  regenerateViewerIfExists(project); // no-op, file doesn't exist
  assert.equal(fs.existsSync(viewerPath()), false);

  // user generates it once (simulate `llm-memory html`)
  fs.mkdirSync(path.dirname(viewerPath()), { recursive: true });
  fs.writeFileSync(viewerPath(), buildViewerHtml([s.entry]));
  assert.doesNotMatch(fs.readFileSync(viewerPath(), "utf8"), /badge dead/); // active, no dead badge

  // now a status change through the normal mutation path must refresh the file
  const entry = getMemory(project, s.entry.memory.id)!;
  contradictEntry(entry, project);
  contradictEntry(entry, project); // 2nd contradiction invalidates an inferred memory
  logAndReindex("CONTRADICT", entry, project);

  const html = fs.readFileSync(viewerPath(), "utf8");
  assert.match(html, /badge dead/); // the invalidated status is now reflected — no stale snapshot
  assert.match(html, /invalidated/);
});

test("buildViewerHtml produces tabs, cards, and stats", () => {
  const m = createMemory({
    type: "preference",
    source: "explicit",
    summary: "Pratiyush prefers dark themes.",
    tags: ["ui"],
  });
  const entry = addMemory(globalStoreDir(), "global", m, project);
  const html = buildViewerHtml([entry]);
  assert.match(html, /data-tab="preference"/);
  assert.match(html, /data-tab="personality"/);
  assert.match(html, /data-tab="dogfood"/);
  assert.match(html, /id="m-pratiyush-prefers-dark-themes"/);
  assert.match(html, /prefers dark themes/);
  assert.match(html, /<b>1<\/b><span>memories<\/span>/);
});

// ---------------- dogfood fixes ----------------

test("adaptiveLimit widens retrieval for aggregation questions only", async () => {
  const { adaptiveLimit } = await import("../src/recall.js");
  assert.equal(adaptiveLimit("How many times did I hit this bug?", 5), 12);
  assert.equal(adaptiveLimit("when did I switch to pnpm", 5), 12);
  assert.equal(adaptiveLimit("list all the projects I work on", 5), 12);
  assert.equal(adaptiveLimit("what package manager do I prefer", 5), 5); // point question — unchanged
  assert.equal(adaptiveLimit("How many deploys failed?", 20), 20); // never narrows
});

test("history walks a supersede chain from any link", async () => {
  const { saveExplicit, supersedeEntry } = await import("../src/ops.js");
  const { runHistoryCli } = await import("../src/review.js");
  const v1 = saveExplicit(
    { type: "preference", scope: "global", summary: "Pratiyush deploys on Vercel.", tags: ["deploy"] },
    project,
  );
  const v2 = supersedeEntry(v1.entry, { summary: "Pratiyush migrated deploys to fly.io." }, project);
  const v3 = supersedeEntry(
    {
      memory: v2.memory,
      scope: "global",
      filePath: `${globalStoreDir()}/memories/preference/${v2.memory.id}.md`,
    },
    { summary: "Pratiyush now self-hosts deploys on a VPS." },
    project,
  );

  const lines: string[] = [];
  const orig = console.log;
  console.log = (s?: unknown) => lines.push(String(s ?? ""));
  try {
    await runHistoryCli([v2.memory.id]); // start from the MIDDLE of the chain
  } finally {
    console.log = orig;
  }
  const out = lines.join("\n");
  const first = out.indexOf("deploys on Vercel");
  const second = out.indexOf("migrated deploys to fly.io");
  const third = out.indexOf("self-hosts deploys");
  assert.ok(first > -1 && second > first && third > second, `chain order wrong:\n${out}`);
  assert.match(out, /3 versions/);
  assert.match(out, /ACTIVE/);
  assert.ok(v3.memory.id.length > 0);

  await assert.rejects(runHistoryCli(["nope"]), /no memory/);
  await assert.rejects(runHistoryCli([]), /usage/);
});

// ---------------- sync ----------------

function fakeTranscript(dir: string, name: string, ageMinutes: number): string {
  const fixture = fs.readFileSync(
    path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures", "fake-transcript.jsonl"),
    "utf8",
  );
  const padded = `${fixture}${JSON.stringify({ type: "summary", summary: "x".repeat(5000) })}\n`;
  const file = path.join(dir, name);
  fs.writeFileSync(file, padded);
  const t = Date.now() / 1000 - ageMinutes * 60;
  fs.utimesSync(file, t, t);
  return file;
}

test("sync: watermark lifecycle — find, process, don't reprocess", async () => {
  const projectsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llm-mem-claude-"));
  process.env.CLAUDE_PROJECTS_DIR = projectsRoot;
  const projDir = path.join(projectsRoot, "-Users-nobody-fake");
  fs.mkdirSync(projDir);
  fakeTranscript(projDir, "session-a.jsonl", 60);
  fakeTranscript(projDir, "session-b.jsonl", 30);
  fakeTranscript(projDir, "too-fresh.jsonl", 1); // live session — grace period
  fs.writeFileSync(path.join(projDir, "tiny.jsonl"), "{}\n"); // under size prefilter

  const found = findSyncCandidates(readSyncState());
  assert.equal(found.length, 2);
  assert.ok(found[0]!.mtimeMs < found[1]!.mtimeMs); // oldest first

  const mockLLM = async (prompt: string): Promise<string> => {
    if (prompt.includes("memory-extraction")) {
      return JSON.stringify([
        {
          type: "fact",
          scope: "global",
          source: "inferred",
          summary: "Pratiyush keeps projects under ~/Desktop/AI.",
          detail: "",
          tags: ["projects", "paths"],
          importance: 6,
        },
      ]);
    }
    return '[{"index":0,"action":"CONFIRM","targetId":"pratiyush-keeps-projects-under-desktop-ai"}]';
  };

  const summary = await runSync(10, false, { llm: mockLLM });
  assert.equal(summary.processed, 2);
  assert.equal(summary.errors, 0);
  assert.equal(summary.remaining, 0);

  // second run: nothing new
  assert.equal(findSyncCandidates(readSyncState()).length, 0);
  const again = await runSync(10, false, { llm: mockLLM });
  assert.equal(again.processed, 0);

  // touching a transcript makes it a candidate again
  const now = Date.now() / 1000 - 6 * 60;
  fs.utimesSync(path.join(projDir, "session-a.jsonl"), now, now);
  assert.equal(findSyncCandidates(readSyncState()).length, 1);
});

test("sync respects the limit and reports the remainder", async () => {
  const projectsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llm-mem-claude-"));
  process.env.CLAUDE_PROJECTS_DIR = projectsRoot;
  const projDir = path.join(projectsRoot, "-tmp-x");
  fs.mkdirSync(projDir);
  for (let i = 0; i < 3; i++) fakeTranscript(projDir, `s${i}.jsonl`, 30 + i);

  const summary = await runSync(2, true); // dry-run needs no LLM
  assert.equal(summary.scanned, 3);
  assert.equal(summary.remaining, 1);
});

test("projectDirToCwd reconstructs real paths and guesses gracefully", () => {
  const sanitized = project.replace(/\//g, "-"); // an existing dir round-trips
  assert.equal(projectDirToCwd(sanitized), project);
  assert.equal(projectDirToCwd("-no-such-root-anywhere"), "/no/such/root/anywhere");
});
