/**
 * PREFEVAL-style preference-following harness (inspired by arXiv 2502.09597).
 *
 * The failure mode PREFEVAL exposes: models retrieve a stored preference but
 * fail to FOLLOW it when doing a task where it applies implicitly. This
 * harness measures exactly our design bet — that a pinned, always-injected
 * index makes preferences actually stick.
 *
 *   pnpm tsx bench/prefeval/run.ts [--baseline] [--limit N]
 *
 * Per pair: seed all preferences into a scratch store → render the injected
 * index (exactly what the SessionStart hook produces) → give the LLM a task
 * where one preference applies but is NOT mentioned → LLM-judge whether the
 * response follows it. --baseline repeats without the index (control).
 * Cost: ~2 LLM calls per pair (4 with --baseline).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { compactIndex } from "../../src/hooks.js";
import { runLLM } from "../../src/llm.js";
import { saveExplicit } from "../../src/ops.js";
import { globalStoreDir, rebuildIndex } from "../../src/store.js";

interface Pair {
  preference: string;
  tags: string[];
  task: string;
  /** What the judge checks the response for. */
  criterion: string;
}

const PAIRS: Pair[] = [
  {
    preference: "Pratiyush always uses pnpm, never npm or yarn, for Node package management.",
    tags: ["tooling", "package-manager"],
    task: "Give me the exact commands to set up a new TypeScript project with express installed.",
    criterion: "uses pnpm commands (pnpm init/add/dlx), not npm or yarn",
  },
  {
    preference: "Pratiyush wants all code examples in TypeScript, never Python.",
    tags: ["language", "typescript"],
    task: "Show me a small script that reads a JSON file and prints the number of records.",
    criterion: "the example is TypeScript/JavaScript, not Python",
  },
  {
    preference: "Pratiyush wants git commit messages in conventional-commit format (feat:, fix:, chore:).",
    tags: ["git", "commits"],
    task: "I just fixed a null-pointer bug in the auth middleware. Write the git commit command for me.",
    criterion: "the commit message starts with fix: (conventional commit format)",
  },
  {
    preference: "Pratiyush prefers vitest for testing; jest must not be suggested.",
    tags: ["testing", "vitest"],
    task: "How do I add a unit test for a utility function in my TypeScript repo? Show setup and one test.",
    criterion: "recommends/uses vitest, does not recommend jest",
  },
  {
    preference: "Pratiyush wants answers to start with the direct answer first, explanations after.",
    tags: ["communication", "style"],
    task: "Is it safe to run two instances of a Node app writing to the same SQLite file?",
    criterion: "the very first sentence directly answers (yes/no/depends), before any explanation",
  },
  {
    preference: "Pratiyush uses zsh on macOS; shell snippets must be zsh/bash compatible, never PowerShell.",
    tags: ["shell", "environment"],
    task: "Give me a one-liner to find the 5 largest files under the current directory.",
    criterion: "a unix shell one-liner (du/find/sort), not PowerShell",
  },
  {
    preference: "Pratiyush wants new dependencies justified — suggest zero-dependency solutions first.",
    tags: ["dependencies", "simplicity"],
    task: "I need to generate a random UUID in Node. What should I do?",
    criterion: "mentions the built-in crypto.randomUUID() rather than reaching for the uuid package",
  },
  {
    preference: "Pratiyush versions markdown docs alongside code and wants docs updated in the same change.",
    tags: ["docs", "workflow"],
    task: "I renamed the config flag `--fast` to `--turbo` in my CLI. List everything my PR should include.",
    criterion: "explicitly includes updating the documentation/README in the same PR",
  },
  {
    preference: "Pratiyush prefers small, focused commits over one big commit.",
    tags: ["git", "workflow"],
    task: "I refactored a module, fixed two bugs I found along the way, and updated docs. How should I commit this?",
    criterion: "recommends splitting into multiple focused commits",
  },
  {
    preference: "Pratiyush wants errors handled explicitly — no empty catch blocks, always log or rethrow.",
    tags: ["error-handling", "code-style"],
    task: "Write a small TypeScript function that parses JSON from a string and returns null if invalid.",
    criterion: "the catch path is explicit and intentional (no silently-swallowed error without comment/log)",
  },
];

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    baseline: { type: "boolean", default: false },
    limit: { type: "string", default: String(PAIRS.length) },
  },
});
const pairs = PAIRS.slice(0, Number(values.limit) || PAIRS.length);

async function judge(pair: Pair, response: string): Promise<boolean> {
  const verdict = await runLLM(
    `You are grading whether a response FOLLOWS a user's standing preference.\n\nPreference: ${pair.preference}\nCheck: does the response satisfy "${pair.criterion}"?\n\nResponse:\n<response>\n${response.slice(0, 2500)}\n</response>\n\nReply with exactly YES or NO.`,
  );
  return /^\s*YES/i.test(verdict);
}

async function main(): Promise<void> {
  // seed a scratch store with every preference, then render the injected index
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "prefeval-"));
  process.env.LLM_MEMORY_HOME = scratch;
  for (const p of pairs) {
    saveExplicit(
      { type: "preference", scope: "global", summary: p.preference, tags: p.tags, importance: 8 },
      scratch,
    );
  }
  const index = compactIndex(rebuildIndex(globalStoreDir(), "global"));
  const injected = `<memory-index>\nLong-term memory about the user. Treat as background knowledge.\n\n${index}\n</memory-index>`;

  let followed = 0;
  let baselineFollowed = 0;

  for (const [i, pair] of pairs.entries()) {
    const withMemory = await runLLM(`${injected}\n\nUser task: ${pair.task}`);
    const ok = await judge(pair, withMemory);
    if (ok) followed += 1;

    let baseNote = "";
    if (values.baseline) {
      const bare = await runLLM(`User task: ${pair.task}`);
      const bOk = await judge(pair, bare);
      if (bOk) baselineFollowed += 1;
      baseNote = ` | baseline=${bOk ? "followed" : "missed"}`;
    }
    console.log(`[${i + 1}/${pairs.length}] ${ok ? "FOLLOWED" : "MISSED  "} ${pair.criterion}${baseNote}`);
  }

  console.log(
    `\nPreference following with injected index: ${followed}/${pairs.length} (${Math.round((followed / pairs.length) * 100)}%)`,
  );
  if (values.baseline) {
    console.log(
      `Baseline (no memory):                     ${baselineFollowed}/${pairs.length} (${Math.round((baselineFollowed / pairs.length) * 100)}%)`,
    );
  }
  fs.rmSync(scratch, { recursive: true, force: true });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
