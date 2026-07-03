/**
 * LoCoMo harness (https://arxiv.org/abs/2402.17753 — very long-term
 * conversational memory, multi-session dialogues between two speakers).
 *
 *   curl -L -o bench/data/locomo10.json \
 *     https://raw.githubusercontent.com/snap-research/locomo/main/data/locomo10.json
 *   pnpm tsx bench/locomo/run.ts --data bench/data/locomo10.json [--limit 15] [--k 5]
 *
 * Ingest each sample's sessions verbatim (speaker-attributed turns), answer
 * its QA pairs from top-k recall, LLM-judge against gold. Category 5
 * (adversarial/unanswerable) is scored as correct when the model abstains.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { runLLM } from "../../src/llm.js";
import { createMemory } from "../../src/memory.js";
import { adaptiveLimit, KeywordIndex } from "../../src/recall.js";
import { addMemory, globalStoreDir, loadAll } from "../../src/store.js";

interface LocomoTurn {
  speaker: string;
  text: string;
  dia_id?: string;
}
interface LocomoSample {
  sample_id: string;
  conversation: Record<string, LocomoTurn[] | string>;
  qa: Array<{ question: string; answer?: string | number; adversarial_answer?: string; category: number }>;
}

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    data: { type: "string" },
    limit: { type: "string", default: "15" },
    k: { type: "string", default: "5" },
  },
});
if (!values.data) {
  console.error("usage: pnpm tsx bench/locomo/run.ts --data bench/data/locomo10.json [--limit N]");
  process.exit(1);
}

const K = Number(values.k);
const samples: LocomoSample[] = JSON.parse(fs.readFileSync(values.data, "utf8"));

function ingest(sample: LocomoSample, cwd: string): void {
  for (const [key, value] of Object.entries(sample.conversation)) {
    if (!Array.isArray(value)) continue; // session_N_date_time entries
    const date = String(sample.conversation[`${key}_date_time`] ?? "");
    for (const turn of value) {
      if (!turn.text?.trim()) continue;
      const summary = `${turn.speaker}${date ? ` (${date})` : ""}: ${turn.text}`
        .replace(/\s+/g, " ")
        .slice(0, 180);
      const memory = createMemory({
        type: "fact",
        source: "inferred",
        summary,
        detail: turn.text.slice(0, 1200),
        importance: 5,
        sourceSession: key,
      });
      memory.id = `${memory.id.slice(0, 40)}-${Math.random().toString(36).slice(2, 7)}`;
      addMemory(globalStoreDir(), "global", memory, cwd);
    }
  }
}

async function main(): Promise<void> {
  const limit = Number(values.limit);
  let asked = 0;
  let correct = 0;

  outer: for (const sample of samples) {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "locomo-"));
    process.env.LLM_MEMORY_HOME = scratch;
    ingest(sample, scratch);
    const index = new KeywordIndex(loadAll(scratch));

    for (const qa of sample.qa) {
      if (asked >= limit) {
        fs.rmSync(scratch, { recursive: true, force: true });
        break outer;
      }
      asked += 1;
      const hits = index.search(qa.question, { limit: adaptiveLimit(qa.question, K) });
      const context = hits
        .map((h, i) => `${i + 1}. ${h.entry.memory.body.replace(/\n+/g, " ").slice(0, 600)}`)
        .join("\n");
      const reply = await runLLM(
        `Answer from ONLY these conversation memories. If they don't contain the answer, reply exactly "unknown".\n\nMemories:\n${context}\n\nQuestion: ${qa.question}\nShort answer:`,
      );
      const gold = qa.answer ?? qa.adversarial_answer ?? "unknown";
      let ok: boolean;
      if (qa.category === 5) {
        ok = /unknown|not (mentioned|available|enough)/i.test(reply); // abstention is the right answer
      } else {
        const verdict = await runLLM(
          `Gold answer: ${gold}\nModel answer: ${reply.trim().slice(0, 400)}\n\nSame essential information? Reply exactly YES or NO.`,
        );
        ok = /^\s*YES/i.test(verdict);
      }
      if (ok) correct += 1;
      console.log(
        `[${asked}/${limit}] cat${qa.category} ${ok ? "correct" : "wrong"} :: ${qa.question.slice(0, 70)}`,
      );
    }
    fs.rmSync(scratch, { recursive: true, force: true });
  }

  console.log(
    `\nLoCoMo QA accuracy: ${correct}/${asked} (${asked ? Math.round((correct / asked) * 100) : 0}%) at k=${K}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
