/**
 * Personal regression eval: does recall find the right memory for questions
 * that matter to *this* user? Runs against the real stores (or LLM_MEMORY_HOME
 * override) with zero LLM calls — safe to run after every change.
 *
 *   pnpm tsx bench/run-personal.ts [questions.jsonl]
 *
 * Question format (bench/personal/questions.jsonl), one JSON object per line:
 *   {"question": "what package manager do I prefer?",
 *    "query": "package manager install",       // what an agent would search
 *    "expectIdContains": "pnpm"}                // pass if a top-5 hit id matches
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { KeywordIndex } from "../src/recall.js";
import { loadAll } from "../src/store.js";

interface Question {
  question: string;
  query: string;
  expectIdContains: string;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const file = process.argv[2] ?? path.join(here, "personal", "questions.jsonl");

const questions: Question[] = fs
  .readFileSync(file, "utf8")
  .trim()
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l));

const index = new KeywordIndex(loadAll(process.cwd()));
let passed = 0;

for (const q of questions) {
  const hits = index.search(q.query, { limit: 5 });
  const hit = hits.find((h) => h.entry.memory.id.includes(q.expectIdContains));
  const ok = Boolean(hit);
  if (ok) passed += 1;
  console.log(
    `${ok ? "PASS" : "FAIL"}  ${q.question}\n      query="${q.query}" expect id~"${q.expectIdContains}" → ` +
      (hits.length
        ? hits
            .map((h) => `[${h.entry.memory.id}]`)
            .slice(0, 3)
            .join(" ")
        : "(no hits)"),
  );
}

const total = questions.length;
console.log(`\nRecall@5: ${passed}/${total} (${total ? Math.round((passed / total) * 100) : 0}%)`);
process.exitCode = passed === total ? 0 : 1;
