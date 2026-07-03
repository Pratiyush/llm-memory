/**
 * LongMemEval harness (https://arxiv.org/abs/2410.10813).
 *
 *   pnpm tsx bench/longmemeval/run.ts --data bench/data/longmemeval_oracle.json \
 *       [--limit 20] [--mode verbatim|extract] [--k 5]
 *
 * Pipeline per question: ingest its haystack sessions into a fresh scratch
 * store → retrieve top-k via KeywordIndex → answer with the LLM using only
 * retrieved memories → LLM-judge the answer against gold.
 *
 * Modes:
 *   verbatim (default) — each session turn stored as-is; tests RETRIEVAL only,
 *     no LLM during ingestion (2 LLM calls per question: answer + judge).
 *   extract — every session goes through the real extract→reconcile pipeline;
 *     tests the FULL system but costs ~2 LLM calls per session. Use small --limit.
 *
 * Metrics: Recall@k (a top-k hit originates from an evidence session) and
 * QA accuracy (judge verdict).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { runExtraction } from "../../src/extract.js";
import { runLLM } from "../../src/llm.js";
import { createMemory } from "../../src/memory.js";
import { adaptiveLimit, KeywordIndex } from "../../src/recall.js";
import { addMemory, globalStoreDir, loadAll } from "../../src/store.js";

interface LmeTurn {
  role: "user" | "assistant";
  content: string;
  has_answer?: boolean;
}
interface LmeQuestion {
  question_id: string;
  question_type: string;
  question: string;
  answer: string;
  question_date?: string;
  haystack_session_ids: string[];
  haystack_sessions: LmeTurn[][];
  answer_session_ids: string[];
}

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    data: { type: "string" },
    limit: { type: "string", default: "20" },
    mode: { type: "string", default: "verbatim" },
    k: { type: "string", default: "5" },
    // the dataset is ordered by question_type — stride sampling mixes types
    stride: { type: "string", default: "1" },
  },
});
if (!values.data) {
  console.error(
    "usage: pnpm tsx bench/longmemeval/run.ts --data <longmemeval_*.json> [--limit N] [--stride N] [--mode verbatim|extract]",
  );
  process.exit(1);
}

const K = Number(values.k);
const stride = Math.max(1, Number(values.stride) || 1);
const questions: LmeQuestion[] = (JSON.parse(fs.readFileSync(values.data, "utf8")) as LmeQuestion[])
  .filter((_, i) => i % stride === 0)
  .slice(0, Number(values.limit));
// Match the 8-char provenance ids the extraction pipeline stores; LME ids
// share an "answer_" prefix that must go first or everything collides.
const shortId = (s: string) =>
  s
    .replace(/^answer_/, "")
    .slice(0, 8)
    .replace(/-+$/, "");

async function ingestVerbatim(q: LmeQuestion, cwd: string): Promise<void> {
  q.haystack_sessions.forEach((session, si) => {
    const sessionId = shortId(q.haystack_session_ids[si] ?? `s${si}`);
    for (const turn of session) {
      if (turn.role !== "user" || !turn.content?.trim()) continue;
      const summaryLine = turn.content.replace(/\s+/g, " ").slice(0, 140);
      const memory = createMemory({
        type: "fact",
        source: "inferred",
        summary: summaryLine,
        detail: turn.content.slice(0, 1500),
        importance: 5,
        sourceSession: sessionId,
      });
      memory.id = `${memory.id.slice(0, 40)}-${sessionId}-${Math.random().toString(36).slice(2, 6)}`;
      addMemory(globalStoreDir(), "global", memory, cwd);
    }
  });
}

async function ingestExtract(q: LmeQuestion, cwd: string): Promise<void> {
  for (let si = 0; si < q.haystack_sessions.length; si++) {
    const session = q.haystack_sessions[si]!;
    const sessionId = q.haystack_session_ids[si] ?? `s${si}`;
    const jsonl = session
      .map((t) =>
        JSON.stringify({
          type: t.role,
          message: {
            role: t.role,
            content: t.role === "user" ? t.content : [{ type: "text", text: t.content }],
          },
        }),
      )
      .join("\n");
    const tmp = path.join(os.tmpdir(), `lme-${shortId(sessionId)}.jsonl`);
    fs.writeFileSync(tmp, jsonl);
    try {
      await runExtraction(tmp, { cwd, sessionId: shortId(sessionId), minUserTurns: 1 });
    } catch (err) {
      console.error(`  ingest failed for session ${sessionId}: ${err}`);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
}

async function main(): Promise<void> {
  let retrievalHits = 0;
  let correct = 0;
  let answered = 0;

  for (const [qi, q] of questions.entries()) {
    // fresh store per question
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lme-store-"));
    process.env.LLM_MEMORY_HOME = scratch;
    const cwd = scratch;

    if (values.mode === "extract") await ingestExtract(q, cwd);
    else await ingestVerbatim(q, cwd);

    const index = new KeywordIndex(loadAll(cwd));
    const hits = index.search(q.question, { limit: adaptiveLimit(q.question, K) });

    const evidence = new Set(q.answer_session_ids.map(shortId));
    const hitEvidence = hits.some((h) => h.entry.memory.sourceSessions.some((s) => evidence.has(s)));
    if (hitEvidence) retrievalHits += 1;

    let verdict = "skipped";
    try {
      const context = hits
        .map((h, i) => `${i + 1}. ${h.entry.memory.body.replace(/\n+/g, " ").slice(0, 800)}`)
        .join("\n");
      const reply = await runLLM(
        `Answer the question using ONLY these retrieved memory snippets. If they don't contain the answer, say "unknown".\n\nMemories:\n${context}\n\nQuestion (asked ${q.question_date ?? "later"}): ${q.question}\n\nShort answer:`,
      );
      const judge = await runLLM(
        `Gold answer: ${q.answer}\nModel answer: ${reply.trim().slice(0, 500)}\n\nDoes the model answer convey the same essential information as the gold answer? Reply with exactly YES or NO.`,
      );
      answered += 1;
      if (/^\s*YES/i.test(judge)) {
        correct += 1;
        verdict = "correct";
      } else verdict = "wrong";
    } catch (err) {
      verdict = `error (${err instanceof Error ? err.message.slice(0, 80) : err})`;
    }

    console.log(
      `[${qi + 1}/${questions.length}] ${q.question_id} (${q.question_type}) retrieval=${hitEvidence ? "hit" : "miss"} qa=${verdict}`,
    );
    fs.rmSync(scratch, { recursive: true, force: true });
  }

  const n = questions.length;
  console.log(`\nmode=${values.mode} k=${K} n=${n}`);
  console.log(`Recall@${K}:   ${retrievalHits}/${n} (${Math.round((retrievalHits / n) * 100)}%)`);
  console.log(
    `QA accuracy: ${correct}/${answered} (${answered ? Math.round((correct / answered) * 100) : 0}% of judged)`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
