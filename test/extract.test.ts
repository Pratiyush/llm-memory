import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compressTranscript, runExtraction } from "../src/extract.js";
import { globalStoreDir, listMemories, readIndex } from "../src/store.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-transcript.jsonl");

let home: string;
let project: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "llm-mem-home-"));
  project = fs.mkdtempSync(path.join(os.tmpdir(), "llm-mem-proj-"));
  process.env.LLM_MEMORY_HOME = home;
});

test("compressTranscript: keeps dialogue, drops sidechains/noise, counts turns", () => {
  const { text, userTurns, sessionId } = compressTranscript(fs.readFileSync(FIXTURE, "utf8"));
  assert.equal(userTurns, 4);
  assert.equal(sessionId, "fixture-session-1234");
  assert.match(text, /U: no wait — use pnpm not npm/);
  assert.match(text, /\[tool: Write\]/);
  assert.match(text, /\[tool error\] Error: connect ECONNREFUSED/);
  assert.doesNotMatch(text, /SIDECHAIN_MARKER/);
  assert.doesNotMatch(text, /INJECTED_MARKER/); // system-reminder stripped
  assert.doesNotMatch(text, /meta line that should be ignored/);
});

const EXTRACT_REPLY = JSON.stringify([
  {
    type: "preference",
    scope: "global",
    source: "explicit",
    summary: "Pratiyush wants pnpm used instead of npm for all installs.",
    detail: "Corrected the assistant mid-session: 'use pnpm not npm, always. remember that.'",
    tags: ["tooling", "package-manager"],
    importance: 9,
  },
  {
    type: "lesson",
    scope: "project",
    source: "inferred",
    summary: "The mock server must run with PORT=0 on CI to avoid ECONNREFUSED collisions.",
    detail: "Fixed port collided on CI; PORT=0 lets the OS assign a free port.",
    tags: ["ci", "testing", "ports"],
    importance: 7,
  },
]);

/** Fake LLM: answers the extract prompt with fixed candidates, the reconcile prompt with CONFIRMs. */
async function mockLLM(prompt: string): Promise<string> {
  if (prompt.includes("memory-extraction")) return EXTRACT_REPLY;
  if (prompt.includes("reconciliation")) {
    const ids = [...prompt.matchAll(/id=(\S+)/g)].map((m) => m[1]);
    const pnpmId = ids.find((i) => i?.includes("pnpm"));
    const portId = ids.find((i) => i?.includes("port") || i?.includes("mock-server"));
    return JSON.stringify([
      { index: 0, action: pnpmId ? "CONFIRM" : "ADD", targetId: pnpmId ?? null },
      { index: 1, action: portId ? "CONFIRM" : "ADD", targetId: portId ?? null },
    ]);
  }
  throw new Error("unexpected prompt");
}

test("self-learning loop: first run ADDs, second run CONFIRMs and promotes", async () => {
  // --- run 1: empty store → both candidates ADD (reconcile skipped) ---
  const run1 = await runExtraction(FIXTURE, { cwd: project }, { llm: mockLLM });
  assert.equal(run1.skipped, undefined);
  assert.deepEqual(run1.decisions.map((d) => d.action), ["ADD", "ADD"]);

  const globalAfter1 = listMemories(globalStoreDir(), "global");
  assert.equal(globalAfter1.length, 1); // explicit pnpm preference → global
  const projectStore = path.join(project, ".llm-memory");
  const projectAfter1 = listMemories(projectStore, "project");
  assert.equal(projectAfter1.length, 1); // inferred CI lesson → project
  assert.equal(projectAfter1[0]?.memory.confirmations, 1);

  // gating: inferred lesson ×1 is NOT in the project index yet
  const projIndex1 = readIndex(projectStore) ?? "";
  assert.doesNotMatch(projIndex1, /mock server/i);
  // explicit preference IS in the global index immediately
  assert.match(readIndex(globalStoreDir()) ?? "", /pnpm/);

  // --- run 2: same transcript again → reconcile CONFIRMs, no duplicates ---
  const run2 = await runExtraction(FIXTURE, { cwd: project }, { llm: mockLLM });
  assert.deepEqual(run2.decisions.map((d) => d.action), ["CONFIRM", "CONFIRM"]);

  assert.equal(listMemories(globalStoreDir(), "global").length, 1); // still one file
  const projectAfter2 = listMemories(projectStore, "project");
  assert.equal(projectAfter2.length, 1);
  assert.equal(projectAfter2[0]?.memory.confirmations, 2);

  // promotion: the twice-seen lesson is NOW in the project index
  assert.match(readIndex(projectStore) ?? "", /mock server/i);

  // decisions journaled
  const log = fs.readFileSync(path.join(globalStoreDir(), "log.jsonl"), "utf8").trim().split("\n");
  assert.equal(log.length, 4); // 2 ADDs + 2 CONFIRMs
});

test("short transcripts are skipped without any LLM call", async () => {
  const short = path.join(home, "short.jsonl");
  fs.writeFileSync(
    short,
    '{"type":"user","message":{"role":"user","content":"hi"}}\n{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"hello"}]}}\n'
  );
  const result = await runExtraction(short, { cwd: project }, {
    llm: async () => {
      throw new Error("LLM must not be called");
    },
  });
  assert.match(result.skipped ?? "", /user turns/);
});

test("inferred candidate can never supersede an explicit memory", async () => {
  // seed an explicit memory, then have the LLM try to SUPERSEDE it with an inferred candidate
  const { saveExplicit } = await import("../src/ops.js");
  const seeded = saveExplicit(
    { type: "preference", scope: "global", summary: "Pratiyush wants pnpm used for installs.", tags: ["pnpm"] },
    project
  );
  const evil = async (prompt: string): Promise<string> => {
    if (prompt.includes("memory-extraction")) {
      return JSON.stringify([
        {
          type: "preference", scope: "global", source: "inferred",
          summary: "Pratiyush actually prefers npm over pnpm now.",
          detail: "", tags: ["pnpm", "npm"], importance: 6,
        },
      ]);
    }
    return JSON.stringify([
      { index: 0, action: "SUPERSEDE", targetId: seeded.entry.memory.id },
    ]);
  };
  const result = await runExtraction(FIXTURE, { cwd: project }, { llm: evil });
  assert.equal(result.decisions[0]?.applied?.startsWith("contradicted"), true);

  const entries = listMemories(globalStoreDir(), "global");
  const target = entries.find((e) => e.memory.id === seeded.entry.memory.id);
  assert.equal(target?.memory.supersededBy, null); // still active
  assert.equal(target?.memory.contradictions, 1); // but flagged
});
