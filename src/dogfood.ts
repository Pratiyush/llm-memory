import fs from "node:fs";
import path from "node:path";
import { audit } from "./audit.js";
import { globalStoreDir } from "./store.js";

/**
 * Dogfood: the memory system's backlog about itself.
 *
 * Whenever an LLM (during extraction or via the memory_dogfood MCP tool)
 * or the error capture layer notices the memory system misbehaving — bad
 * dedup, wrong recall, index bloat, a missing feature — it files an entry
 * here instead of polluting the actual memory store. `llm-memory dogfood`
 * is the human review surface; entries become the improvement backlog.
 */

export type DogfoodSource = "mcp" | "extract" | "error" | "cli";

export interface DogfoodEntry {
  ts: string;
  source: DogfoodSource;
  title: string;
  detail?: string;
  sessionId?: string;
  status: "open" | "done";
}

function dogfoodPath(): string {
  return path.join(globalStoreDir(), "dogfood.jsonl");
}

/** File a new improvement observation. Never throws. */
export function fileDogfood(entry: Omit<DogfoodEntry, "ts" | "status">): void {
  try {
    fs.mkdirSync(globalStoreDir(), { recursive: true });
    const full: DogfoodEntry = { ts: new Date().toISOString(), status: "open", ...entry };
    fs.appendFileSync(dogfoodPath(), `${JSON.stringify(full)}\n`);
    audit({ kind: "dogfood", actor: entry.source === "mcp" ? "mcp" : "system", summary: entry.title });
  } catch (err) {
    process.stderr.write(`llm-memory: dogfood write failed: ${err}\n`);
  }
}

/** Read the backlog (open entries only unless includeDone). */
export function readDogfood(includeDone = false): DogfoodEntry[] {
  try {
    const lines = fs.readFileSync(dogfoodPath(), "utf8").trim().split("\n").filter(Boolean);
    const entries: DogfoodEntry[] = [];
    for (const line of lines) {
      try {
        entries.push(JSON.parse(line) as DogfoodEntry);
      } catch {
        // skip corrupt lines
      }
    }
    return includeDone ? entries : entries.filter((e) => e.status === "open");
  } catch {
    return [];
  }
}

/** Rewrite the journal with entry at `index` (0-based, over ALL entries) marked done. */
export function resolveDogfood(index: number): DogfoodEntry | undefined {
  const all = readDogfood(true);
  const target = all[index];
  if (!target) return undefined;
  target.status = "done";
  fs.writeFileSync(dogfoodPath(), `${all.map((e) => JSON.stringify(e)).join("\n")}\n`);
  return target;
}

/**
 * `llm-memory dogfood`             — list open backlog entries
 * `llm-memory dogfood --all`       — include resolved ones
 * `llm-memory dogfood add <title>` — file an entry from the shell
 * `llm-memory dogfood done <n>`    — mark entry n (from the listing) resolved
 */
export async function runDogfoodCli(args: string[]): Promise<void> {
  const [action, ...rest] = args;

  if (action === "add") {
    const title = rest
      .filter((a) => !a.startsWith("--"))
      .join(" ")
      .trim();
    if (!title) throw new Error("usage: llm-memory dogfood add <title>");
    fileDogfood({ source: "cli", title });
    console.log("Filed.");
    return;
  }

  if (action === "done") {
    const index = Number(rest[0]);
    if (!Number.isInteger(index)) throw new Error("usage: llm-memory dogfood done <n>");
    const resolved = resolveDogfood(index);
    console.log(resolved ? `Resolved: ${resolved.title}` : `No entry #${index}.`);
    return;
  }

  const includeDone = args.includes("--all");
  const entries = readDogfood(true);
  const shown = entries.map((e, i) => ({ e, i })).filter(({ e }) => includeDone || e.status === "open");
  if (shown.length === 0) {
    console.log("Dogfood backlog is empty. The system files entries here when it notices its own flaws.");
    return;
  }
  console.log("Dogfood backlog (improvement ideas the system filed about itself):");
  for (const { e, i } of shown) {
    const flag = e.status === "done" ? "✓" : " ";
    console.log(
      `${flag} #${i} [${e.source}] ${e.ts.slice(0, 10)} ${e.title}${e.detail ? `\n      ${e.detail.slice(0, 200)}` : ""}`,
    );
  }
  console.log("\nCommands: llm-memory dogfood add <title> | done <n> | --all");
}
