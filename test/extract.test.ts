import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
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
  assert.deepEqual(
    run1.decisions.map((d) => d.action),
    ["ADD", "ADD"],
  );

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
  assert.deepEqual(
    run2.decisions.map((d) => d.action),
    ["CONFIRM", "CONFIRM"],
  );

  assert.equal(listMemories(globalStoreDir(), "global").length, 1); // still one file
  const projectAfter2 = listMemories(projectStore, "project");
  assert.equal(projectAfter2.length, 1);
  assert.equal(projectAfter2[0]?.memory.confirmations, 2);

  // promotion: the twice-seen lesson is NOW in the project index
  assert.match(readIndex(projectStore) ?? "", /mock server/i);

  // decisions journaled in the audit log with actor attribution
  const log = fs
    .readFileSync(path.join(globalStoreDir(), "audit.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .filter((e) => e.kind === "mutation");
  assert.equal(log.length, 4); // 2 ADDs + 2 CONFIRMs
  assert.ok(log.every((e) => e.actor === "extract"));
});

test("short transcripts are skipped without any LLM call", async () => {
  const short = path.join(home, "short.jsonl");
  fs.writeFileSync(
    short,
    '{"type":"user","message":{"role":"user","content":"hi"}}\n{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"hello"}]}}\n',
  );
  const result = await runExtraction(
    short,
    { cwd: project },
    {
      llm: async () => {
        throw new Error("LLM must not be called");
      },
    },
  );
  assert.match(result.skipped ?? "", /user turns/);
});

test("malformed LLM output degrades gracefully, never crashes", async () => {
  // seed a memory so the (garbage-producing) reconcile step actually runs
  const { saveExplicit } = await import("../src/ops.js");
  saveExplicit(
    {
      type: "preference",
      scope: "global",
      summary: "Pratiyush wants git conventional commits everywhere.",
      tags: ["git"],
    },
    project,
  );
  // extract returns junk mixed with one valid candidate; reconcile returns garbage decisions
  const messy = async (prompt: string): Promise<string> => {
    if (prompt.includes("memory-extraction")) {
      return `Sure! Here you go:\n\`\`\`json\n[
        {"type":"preference","scope":"global","source":"explicit","summary":"Pratiyush wants conventional commit messages in git.","detail":"","tags":["git"],"importance":8},
        {"bogus": true},
        {"type":"unknown-type","summary":"x"},
        42
      ]\n\`\`\` hope that helps!`;
    }
    return '[{"index":0,"action":"FLY_TO_MOON","targetId":"nope"},{"index":99,"action":"ADD"}]';
  };
  const result = await runExtraction(FIXTURE, { cwd: project }, { llm: messy });
  assert.equal(result.candidates.length, 1); // junk candidates dropped by schema
  // FLY_TO_MOON → caught to NOOP; index 99 → no such candidate, skipped
  assert.equal(result.decisions.length, 1);
  assert.equal(result.decisions[0]?.applied, "noop");
  assert.equal(listMemories(globalStoreDir(), "global").length, 1); // only the seed remains
});

test("LLM reply without a JSON array throws a parse error", async () => {
  await assert.rejects(
    runExtraction(FIXTURE, { cwd: project }, { llm: async () => "I could not process this transcript." }),
    /JSON array/,
  );
});

test("dogfood candidates route to the backlog, not the memory store", async () => {
  const withDogfood = async (prompt: string): Promise<string> => {
    if (prompt.includes("memory-extraction")) {
      return JSON.stringify([
        { type: "dogfood", summary: "recall returned nothing for a stored memory", detail: "query: pnpm" },
        {
          type: "fact",
          scope: "global",
          source: "inferred",
          summary: "Pratiyush works on a MacBook with zsh.",
          detail: "",
          tags: ["environment"],
          importance: 6,
        },
      ]);
    }
    return '[{"index":0,"action":"ADD"}]';
  };
  const result = await runExtraction(FIXTURE, { cwd: project }, { llm: withDogfood });
  assert.equal(result.candidates.length, 1); // dogfood not a memory candidate
  const { readDogfood } = await import("../src/dogfood.js");
  const backlog = readDogfood();
  assert.equal(backlog.length, 1);
  assert.equal(backlog[0]?.source, "extract");
  assert.equal(listMemories(globalStoreDir(), "global").length, 1);
});

test("ADD near-duplicate safety net converts to CONFIRM even when the LLM says ADD", async () => {
  const { saveExplicit } = await import("../src/ops.js");
  saveExplicit(
    {
      type: "preference",
      scope: "global",
      summary: "Pratiyush always wants pnpm used instead of npm for installing packages.",
      tags: ["pnpm", "tooling"],
    },
    project,
  );
  const stubborn = async (prompt: string): Promise<string> => {
    if (prompt.includes("memory-extraction")) {
      return JSON.stringify([
        {
          type: "preference",
          scope: "global",
          source: "explicit",
          summary: "Pratiyush always wants pnpm instead of npm when installing packages.",
          detail: "",
          tags: ["pnpm"],
          importance: 8,
        },
      ]);
    }
    return '[{"index":0,"action":"ADD","targetId":null}]'; // LLM wrongly insists on ADD
  };
  const result = await runExtraction(FIXTURE, { cwd: project }, { llm: stubborn });
  assert.match(result.decisions[0]?.applied ?? "", /^confirmed/);
  assert.equal(listMemories(globalStoreDir(), "global").length, 1); // no duplicate created
});

test("secrets in candidates are redacted before hitting disk", async () => {
  const leaky = async (prompt: string): Promise<string> => {
    if (prompt.includes("memory-extraction")) {
      return JSON.stringify([
        {
          type: "fact",
          scope: "global",
          source: "inferred",
          summary: "Deploys authenticate with token ghp_abcdefghijklmnopqrstuvwxyz123456 on the runner.",
          detail: "Seen in the deploy script output.",
          tags: ["deploy"],
          importance: 6,
        },
      ]);
    }
    return '[{"index":0,"action":"ADD"}]';
  };
  await runExtraction(FIXTURE, { cwd: project }, { llm: leaky });
  const stored = listMemories(globalStoreDir(), "global");
  assert.equal(stored.length, 1);
  assert.doesNotMatch(stored[0]?.memory.body ?? "", /ghp_abcdefghijklmnop/);
  assert.match(stored[0]?.memory.body ?? "", /\[REDACTED:github-token\]/);
});

test("candidate validUntil is stored and expires the memory", async () => {
  const ttl = async (prompt: string): Promise<string> => {
    if (prompt.includes("memory-extraction")) {
      return JSON.stringify([
        {
          type: "fact",
          scope: "global",
          source: "inferred",
          summary: "Vite is pinned to 6.x until the tailwind plugin supports 7.",
          detail: "",
          tags: ["vite"],
          importance: 6,
          validUntil: "2099-01-01",
        },
      ]);
    }
    return '[{"index":0,"action":"ADD"}]';
  };
  await runExtraction(FIXTURE, { cwd: project }, { llm: ttl });
  const stored = listMemories(globalStoreDir(), "global");
  assert.equal(stored[0]?.memory.validUntil, "2099-01-01");
});

test("compressTranscript edge cases: empty, garbage, oversized", async () => {
  assert.equal(compressTranscript("").userTurns, 0);
  assert.equal(compressTranscript("not json\nalso not json\n").userTurns, 0);

  const bigTurn = JSON.stringify({
    type: "user",
    message: { role: "user", content: `start-marker ${"x".repeat(3000)}` },
  });
  const jsonl = Array.from({ length: 80 }, () => bigTurn).join("\n");
  const compressed = compressTranscript(jsonl);
  assert.ok(compressed.text.length <= 160_000);
  assert.match(compressed.text, /truncated/);
});

test("UPDATE merges content into the target; SUPERSEDE replaces inferred memories", async () => {
  const { runExtraction: run } = await import("../src/extract.js");
  // seed two inferred memories
  const seed = async (summary: string, tags: string[]) => {
    const { saveExplicit } = await import("../src/ops.js");
    return saveExplicit({ type: "fact", scope: "global", summary, tags, source: "inferred" }, project);
  };
  const editor = await seed("The staging server runs on port 3000.", ["staging", "server"]);
  const doomed = await seed("Deploys happen from the main branch.", ["deploy", "branch"]);

  const mock = async (prompt: string): Promise<string> => {
    if (prompt.includes("memory-extraction")) {
      return JSON.stringify([
        {
          type: "fact",
          scope: "global",
          source: "inferred",
          summary: "The staging server moved to port 3000 behind nginx.",
          detail: "Confirmed while debugging the proxy.",
          tags: ["staging", "server"],
          importance: 6,
        },
        {
          type: "fact",
          scope: "global",
          source: "inferred",
          summary: "Deploys now happen from release branches, not main.",
          detail: "",
          tags: ["deploy", "branch"],
          importance: 7,
        },
      ]);
    }
    return JSON.stringify([
      {
        index: 0,
        action: "UPDATE",
        targetId: editor.entry.memory.id,
        summary: "The staging server runs on port 3000 behind nginx.",
        detail: "Confirmed while debugging the proxy.",
      },
      { index: 1, action: "SUPERSEDE", targetId: doomed.entry.memory.id },
    ]);
  };

  const result = await run(FIXTURE, { cwd: project }, { llm: mock });
  assert.match(result.decisions[0]?.applied ?? "", /^updated/);
  assert.match(result.decisions[1]?.applied ?? "", /^superseded/);

  const entries = listMemories(globalStoreDir(), "global");
  const updated = entries.find((e) => e.memory.id === editor.entry.memory.id);
  assert.match(updated?.memory.body ?? "", /behind nginx/);
  assert.equal(updated?.memory.confirmations, 2);

  const old = entries.find((e) => e.memory.id === doomed.entry.memory.id);
  assert.ok(old?.memory.supersededBy);
  assert.match(old?.memory.body ?? "", /Superseded by \[\[/);
  const replacement = entries.find((e) => e.memory.id === old?.memory.supersededBy);
  assert.match(replacement?.memory.body ?? "", /release branches/);
  assert.deepEqual(replacement?.memory.related, [old?.memory.id]);
});

test("sessionNote:true auto-writes a session record from the same transcript", async () => {
  const noted = async (prompt: string): Promise<string> => {
    if (prompt.includes("journal note")) {
      return JSON.stringify({
        title: "pnpm switch + CI port fix",
        summary: "Switched installs to pnpm and fixed a CI port collision.",
        learnings: "Mock server needs PORT=0 on CI.",
        state: "Both changes applied.",
        next: "Add a regression test.",
      });
    }
    if (prompt.includes("memory-extraction")) {
      return JSON.stringify([
        {
          type: "preference",
          project: null,
          source: "explicit",
          summary: "Use pnpm, not npm.",
          detail: "",
          tags: ["tooling"],
          importance: 8,
        },
      ]);
    }
    return '[{"index":0,"action":"ADD"}]';
  };
  await runExtraction(
    FIXTURE,
    { cwd: project, sessionId: "fixt", fullSessionId: "fixture-session-1234", sessionNote: true },
    { llm: noted },
  );
  const { listSessionRecords } = await import("../src/sessions.js");
  const recs = listSessionRecords();
  assert.equal(recs.length, 1);
  assert.equal(recs[0]?.title, "pnpm switch + CI port fix");
  assert.equal(recs[0]?.nextSteps, "Add a regression test.");
  assert.match(recs[0]?.resume ?? "", /claude --resume fixture-session-1234/);
  // the memory was still extracted alongside the note
  assert.equal(listMemories(globalStoreDir(), "global").length, 1);
});

test("inferred candidate can never supersede an explicit memory", async () => {
  // seed an explicit memory, then have the LLM try to SUPERSEDE it with an inferred candidate
  const { saveExplicit } = await import("../src/ops.js");
  const seeded = saveExplicit(
    {
      type: "preference",
      scope: "global",
      summary: "Pratiyush wants pnpm used for installs.",
      tags: ["pnpm"],
    },
    project,
  );
  const evil = async (prompt: string): Promise<string> => {
    if (prompt.includes("memory-extraction")) {
      return JSON.stringify([
        {
          type: "preference",
          scope: "global",
          source: "inferred",
          summary: "Pratiyush actually prefers npm over pnpm now.",
          detail: "",
          tags: ["pnpm", "npm"],
          importance: 6,
        },
      ]);
    }
    return JSON.stringify([{ index: 0, action: "SUPERSEDE", targetId: seeded.entry.memory.id }]);
  };
  const result = await runExtraction(FIXTURE, { cwd: project }, { llm: evil });
  assert.equal(result.decisions[0]?.applied?.startsWith("contradicted"), true);

  const entries = listMemories(globalStoreDir(), "global");
  const target = entries.find((e) => e.memory.id === seeded.entry.memory.id);
  assert.equal(target?.memory.supersededBy, null); // still active
  assert.equal(target?.memory.contradictions, 1); // but flagged
});
