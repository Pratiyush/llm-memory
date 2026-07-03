import { readAudit } from "./audit.js";
import { readDogfood } from "./dogfood.js";
import { isActive, summaryOf } from "./memory.js";
import { listSessionRecords } from "./sessions.js";
import { loadAll } from "./store.js";

/**
 * "What needs my attention" — the one surface the auto-running system asks a
 * human to look at. Everything else (extraction, indexing, session notes,
 * profiles, the viewer) happens automatically; this collects the few things
 * that genuinely need a decision: contradicted memories, the system's own
 * backlog, stale open sessions, and recent errors.
 */

const STALE_DAYS = 21;

export interface AttentionItem {
  kind: "contradiction" | "dogfood" | "stale-session" | "error";
  label: string;
  action?: string;
}

export function gatherAttention(cwd: string, now = new Date()): AttentionItem[] {
  const items: AttentionItem[] = [];

  // 1. active memories that were contradicted — need a keep/drop decision
  for (const e of loadAll(cwd)) {
    if (isActive(e.memory) && e.memory.contradictions > 0) {
      items.push({
        kind: "contradiction",
        label: `[${e.memory.id}] contradicted ×${e.memory.contradictions} (${e.memory.source}): ${summaryOf(e.memory)}`,
        action: `llm-memory review drop ${e.memory.id}  |  promote ${e.memory.id}`,
      });
    }
  }

  // 2. open dogfood backlog — the system flagged itself
  for (const d of readDogfood()) {
    items.push({ kind: "dogfood", label: d.title, action: "llm-memory dogfood" });
  }

  // 3. stale in-progress sessions — open work you may want to resume or close
  for (const r of listSessionRecords()) {
    if (r.status === "in-progress" && (now.getTime() - Date.parse(r.updated)) / 86_400_000 > STALE_DAYS) {
      items.push({
        kind: "stale-session",
        label: `${r.updated} · ${r.project ? `[${r.project}] ` : ""}${r.title}`,
        action: r.resume,
      });
    }
  }

  // 4. recent errors captured by the system
  const since = now.getTime() - 7 * 86_400_000;
  const errors = readAudit(1000, "error").filter((e) => Date.parse(e.ts) > since);
  for (const e of errors.slice(-5)) {
    items.push({ kind: "error", label: `${e.ts.slice(0, 16)} [${e.actor}] ${e.action}: ${e.detail}` });
  }

  return items;
}

/** One compact line for the SessionStart injection — empty when nothing is pending. */
export function attentionSummary(cwd: string, now = new Date()): string {
  const items = gatherAttention(cwd, now);
  if (items.length === 0) return "";
  const counts: Record<string, number> = {};
  for (const i of items) counts[i.kind] = (counts[i.kind] ?? 0) + 1;
  const parts = [
    counts.contradiction &&
      `${counts.contradiction} contradicted memor${counts.contradiction === 1 ? "y" : "ies"}`,
    counts.dogfood && `${counts.dogfood} dogfood`,
    counts["stale-session"] &&
      `${counts["stale-session"]} stale session${counts["stale-session"] === 1 ? "" : "s"}`,
    counts.error && `${counts.error} recent error${counts.error === 1 ? "" : "s"}`,
  ].filter(Boolean);
  return `⚠ Needs attention: ${parts.join(", ")} — run \`llm-memory attention\`.`;
}

const HEADINGS: Record<AttentionItem["kind"], string> = {
  contradiction: "Contradicted memories (keep or drop?)",
  dogfood: "System backlog (dogfood)",
  "stale-session": `Stale open sessions (>${STALE_DAYS}d)`,
  error: "Recent errors",
};

/** `llm-memory attention` — everything that wants a human decision, grouped. */
export async function runAttentionCli(_args: string[]): Promise<void> {
  const items = gatherAttention(process.cwd());
  if (items.length === 0) {
    console.log("✓ Nothing needs your attention. The system is running clean.");
    return;
  }
  for (const kind of ["contradiction", "dogfood", "stale-session", "error"] as const) {
    const group = items.filter((i) => i.kind === kind);
    if (group.length === 0) continue;
    console.log(`\n## ${HEADINGS[kind]} (${group.length})`);
    for (const i of group) {
      console.log(`  • ${i.label}`);
      if (i.action) console.log(`      → ${i.action}`);
    }
  }
  console.log("");
}
