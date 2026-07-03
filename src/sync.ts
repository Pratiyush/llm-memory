import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { audit, captureError } from "./audit.js";
import { acquireLock, type ExtractionDeps, releaseLock, runExtraction } from "./extract.js";
import { globalStoreDir } from "./store.js";

/**
 * Backfill: run extraction over PAST Claude Code sessions ("sync"). Manual by
 * design — the user asks for it (CLI or the memory_sync MCP tool); nothing
 * runs on a schedule. A watermark file records every transcript processed
 * (path + mtime), so each sync continues where the last one stopped and a
 * re-edited transcript is picked up again.
 */

const ACTIVE_GRACE_MS = 5 * 60_000; // files written to in the last 5 min are live sessions — skip
const DEFAULT_MIN_SIZE_BYTES = 4096; // default floor: skip tiny sessions (matches the session-end hook)
const MIN_FLOOR_BYTES = 200; // even with --all, an empty/near-empty transcript is never worth a candidate slot

interface SyncState {
  lastRun: string | null;
  /** transcript path → mtimeMs at the time it was processed */
  processed: Record<string, number>;
}

function syncStatePath(): string {
  return path.join(globalStoreDir(), "sync.json");
}

export function readSyncState(): SyncState {
  try {
    const raw = JSON.parse(fs.readFileSync(syncStatePath(), "utf8"));
    return { lastRun: raw.lastRun ?? null, processed: raw.processed ?? {} };
  } catch {
    return { lastRun: null, processed: {} };
  }
}

function writeSyncState(state: SyncState): void {
  fs.mkdirSync(globalStoreDir(), { recursive: true });
  fs.writeFileSync(syncStatePath(), `${JSON.stringify(state, null, 2)}\n`);
}

/** Where Claude Code keeps transcripts: ~/.claude/projects/<sanitized-cwd>/<session>.jsonl */
export function claudeProjectsDir(): string {
  return process.env.CLAUDE_PROJECTS_DIR || path.join(os.homedir(), ".claude", "projects");
}

/**
 * Reverse Claude Code's cwd sanitization ("-Users-me-dev-app" → "/Users/me/dev/app").
 * Hyphens are ambiguous (they encode both "/" and literal "-" in dir names),
 * so walk the real filesystem greedily: at each level, consume the LONGEST
 * run of parts that forms an existing directory when hyphen-joined. Parts
 * that match nothing on disk are appended as plain path segments (best guess).
 */
export function projectDirToCwd(sanitized: string): string {
  const parts = sanitized.split("-").filter(Boolean);
  if (parts.length === 0) return os.homedir();
  let base: string = path.sep;
  let i = 0;
  while (i < parts.length) {
    let matched = false;
    for (let k = parts.length - i; k >= 1; k--) {
      const candidate = path.join(base, parts.slice(i, i + k).join("-"));
      if (fs.existsSync(candidate)) {
        base = candidate;
        i += k;
        matched = true;
        break;
      }
    }
    if (!matched) {
      base = path.join(base, ...parts.slice(i));
      break;
    }
  }
  return base;
}

export interface SyncCandidate {
  transcript: string;
  cwd: string;
  mtimeMs: number;
}

export interface FindOpts {
  now?: number;
  /** Size floor in bytes; below this a transcript is skipped as too small to bother. */
  minSize?: number;
}

/** Transcripts newer than the watermark, oldest first (so confirmations accrue chronologically). */
export function findSyncCandidates(state: SyncState, opts: FindOpts = {}): SyncCandidate[] {
  const now = opts.now ?? Date.now();
  const minSize = Math.max(MIN_FLOOR_BYTES, opts.minSize ?? DEFAULT_MIN_SIZE_BYTES);
  const root = claudeProjectsDir();
  let projectDirs: string[] = [];
  try {
    projectDirs = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(root, d.name));
  } catch {
    return [];
  }

  const candidates: SyncCandidate[] = [];
  for (const dir of projectDirs) {
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const file of files) {
      const transcript = path.join(dir, file);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(transcript);
      } catch {
        continue;
      }
      if (stat.size < minSize) continue;
      if (now - stat.mtimeMs < ACTIVE_GRACE_MS) continue; // likely a live session
      const seenAt = state.processed[transcript];
      if (seenAt !== undefined && stat.mtimeMs <= seenAt) continue;
      candidates.push({ transcript, cwd: projectDirToCwd(path.basename(dir)), mtimeMs: stat.mtimeMs });
    }
  }
  return candidates.sort((a, b) => a.mtimeMs - b.mtimeMs);
}

export interface SyncSummary {
  scanned: number;
  processed: number;
  added: number;
  skipped: number;
  errors: number;
  remaining: number;
}

export interface SyncOpts {
  /** Size floor in bytes (default 4096). Lower to include small sessions. */
  minSize?: number;
  /** Minimum user turns for extraction (default 4). Lower to extract short sessions. */
  minTurns?: number;
}

/**
 * Run the sync: extract each candidate transcript sequentially under the
 * global lock. `limit` bounds LLM cost per run (each transcript ≈ 2 calls);
 * whatever is left over is reported and picked up by the next sync.
 */
export async function runSync(
  limit: number,
  dryRun: boolean,
  deps: ExtractionDeps = {},
  opts: SyncOpts = {},
): Promise<SyncSummary> {
  const state = readSyncState();
  const candidates = findSyncCandidates(state, { minSize: opts.minSize });
  const batch = candidates.slice(0, limit);
  const summary: SyncSummary = {
    scanned: candidates.length,
    processed: 0,
    added: 0,
    skipped: 0,
    errors: 0,
    remaining: Math.max(0, candidates.length - batch.length),
  };

  if (dryRun) {
    for (const c of batch) console.log(`would sync ${c.transcript} (cwd ${c.cwd})`);
    return summary;
  }

  for (const candidate of batch) {
    const sessionId = path.basename(candidate.transcript, ".jsonl");
    // hyphen-ambiguous project dirs may reconstruct to a path that no longer
    // exists — extract against home instead (project-scoped candidates then
    // fall back to the global store rather than creating bogus directories)
    const cwd = fs.existsSync(candidate.cwd) ? candidate.cwd : os.homedir();
    try {
      const result = await runExtraction(
        candidate.transcript,
        { cwd, sessionId, minUserTurns: opts.minTurns },
        deps,
      );
      summary.processed += 1;
      if (result.skipped) {
        summary.skipped += 1;
        console.log(`${sessionId.slice(0, 8)}: skipped (${result.skipped})`);
      } else {
        summary.added += result.decisions.filter((d) => d.applied && d.applied !== "noop").length;
        console.log(`${sessionId.slice(0, 8)}: ${result.decisions.map((d) => d.action).join(", ")}`);
      }
      state.processed[candidate.transcript] = candidate.mtimeMs;
      writeSyncState(state); // checkpoint after every transcript — a crash loses nothing
    } catch (err) {
      summary.errors += 1;
      captureError("cli", `sync ${sessionId.slice(0, 8)}`, err);
    }
  }

  state.lastRun = new Date().toISOString();
  writeSyncState(state);
  audit({
    kind: "system",
    actor: "cli",
    action: "SYNC",
    summary: `processed ${summary.processed}/${summary.scanned} transcripts, ${summary.added} mutations, ${summary.remaining} remaining`,
  });
  return summary;
}

/**
 * `llm-memory sync [--limit n] [--dry-run] [--min-size kb] [--min-turns n] [--all]`
 * --all is shorthand for a full sweep: include small/short sessions too
 * (--min-size 0 --min-turns 2). The extraction's own turn check still skips
 * genuinely empty transcripts before any LLM call, so it's cheap to widen.
 */
export async function runSyncCli(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      limit: { type: "string", default: "10" },
      "dry-run": { type: "boolean", default: false },
      "min-size": { type: "string" }, // KB
      "min-turns": { type: "string" },
      all: { type: "boolean", default: false },
    },
  });
  const limit = Math.max(1, Number(values.limit) || 10);
  const minSize =
    values["min-size"] !== undefined ? Number(values["min-size"]) * 1024 : values.all ? 0 : undefined;
  const minTurns =
    values["min-turns"] !== undefined ? Number(values["min-turns"]) : values.all ? 2 : undefined;

  if (!values["dry-run"] && !acquireLock()) {
    console.log("Another extraction/sync is running — try again in a few minutes.");
    return;
  }
  try {
    const s = await runSync(limit, values["dry-run"], {}, { minSize, minTurns });
    console.log(
      `\nSync ${values["dry-run"] ? "(dry-run) " : ""}done: ${s.processed} processed (${s.added} memory mutations, ${s.skipped} skipped, ${s.errors} errors), ${s.remaining} transcript(s) left — run again to continue.`,
    );
  } finally {
    if (!values["dry-run"]) releaseLock();
  }
}
