import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "./guardrails.js";
import { globalStoreDir } from "./store.js";

/**
 * Usage analytics — a JSONL log of every tool call (query + result), so you can
 * see what the memory system is actually asked and whether it answers well
 * (e.g. recalls that returned nothing). Local-only at ~/.memory/analytics.jsonl;
 * args and results are secret-redacted and truncated before writing.
 */

export interface AnalyticsEvent {
  ts: string;
  tool: string;
  /** The user-facing query, when the tool has one (recall, session resume). */
  query?: string;
  /** Compact, redacted view of the remaining arguments. */
  args?: string;
  /** Redacted preview of the result text. */
  result?: string;
  /** Rough result size — 0 is the signal for "recall found nothing". */
  resultChars: number;
  isError: boolean;
}

function analyticsPath(): string {
  return path.join(globalStoreDir(), "analytics.jsonl");
}

const clip = (s: string, n: number): string => {
  const r = redactSecrets(s).text;
  return r.length > n ? `${r.slice(0, n)}…` : r;
};

/** Append one analytics event. Never throws — telemetry must not break a tool call. */
export function logAnalytics(input: {
  tool: string;
  args: unknown;
  resultText: string;
  isError: boolean;
}): void {
  try {
    const a = (input.args ?? {}) as Record<string, unknown>;
    const query = typeof a.query === "string" ? clip(a.query, 200) : undefined;
    const rest = Object.fromEntries(Object.entries(a).filter(([k]) => k !== "query"));
    const event: AnalyticsEvent = {
      ts: new Date().toISOString(),
      tool: input.tool,
      query,
      args: Object.keys(rest).length ? clip(JSON.stringify(rest), 300) : undefined,
      result: clip(input.resultText, 300),
      resultChars: input.resultText.length,
      isError: input.isError,
    };
    fs.mkdirSync(globalStoreDir(), { recursive: true });
    fs.appendFileSync(analyticsPath(), `${JSON.stringify(event)}\n`);
  } catch {
    // swallow — analytics is best-effort
  }
}

export function readAnalytics(limit = 100): AnalyticsEvent[] {
  try {
    return fs
      .readFileSync(analyticsPath(), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .slice(-limit)
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as AnalyticsEvent];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

/** `llm-memory analytics [--empty] [--limit n]` — recent tool usage + queries that found nothing. */
export async function runAnalyticsCli(args: string[]): Promise<void> {
  const { parseArgs } = await import("node:util");
  const { values } = parseArgs({
    args,
    options: { empty: { type: "boolean", default: false }, limit: { type: "string", default: "40" } },
  });
  const all = readAnalytics(2000);
  if (all.length === 0) {
    console.log("No analytics yet — usage is logged once you use the MCP tools.");
    return;
  }

  const byTool: Record<string, number> = {};
  let errors = 0;
  const emptyRecalls: AnalyticsEvent[] = [];
  for (const e of all) {
    byTool[e.tool] = (byTool[e.tool] ?? 0) + 1;
    if (e.isError) errors += 1;
    // a recall that found nothing returns the "No matching memories" message
    if (e.tool === "memory_recall" && (e.result?.startsWith("No matching memories") ?? false)) {
      emptyRecalls.push(e);
    }
  }

  console.log(`Analytics — ${all.length} events, ${errors} errors`);
  console.log(
    `  by tool: ${Object.entries(byTool)
      .sort((a, b) => b[1] - a[1])
      .map(([t, n]) => `${t}:${n}`)
      .join("  ")}`,
  );

  if (values.empty) {
    console.log(`\nRecalls that likely found nothing (${emptyRecalls.length}):`);
    for (const e of emptyRecalls.slice(-Number(values.limit))) {
      console.log(`  ${e.ts.slice(0, 16)}  "${e.query ?? ""}"`);
    }
    return;
  }

  console.log("\nRecent calls (newest last):");
  for (const e of all.slice(-Number(values.limit))) {
    const q = e.query ? ` "${e.query}"` : e.args ? ` ${e.args}` : "";
    console.log(`  ${e.ts.slice(0, 16)} ${e.isError ? "✗" : " "} ${e.tool}${q} → ${e.resultChars}c`);
  }
}
