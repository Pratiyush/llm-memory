import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { attentionSummary } from "./attention.js";
import { captureError } from "./audit.js";
import { regenerateViewerIfExists } from "./html.js";
import { globalStoreDir, projectStoreDir, readIndex } from "./store.js";

interface HookInput {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  reason?: string;
}

async function readStdinJson(): Promise<HookInput> {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export async function runHook(kind: string | undefined): Promise<void> {
  // Recursion guard: our own `claude -p` extraction calls fire hooks too.
  if (process.env.LLM_MEMORY_NO_HOOK === "1") return;
  if (kind !== "session-start" && kind !== "session-end" && kind !== "pre-compact") {
    throw new Error("usage: llm-memory hook <session-start|session-end|pre-compact>");
  }

  // Hooks run inside Claude Code's startup/shutdown path: they must never
  // crash it. Any failure is captured to the audit journal and swallowed.
  try {
    const input = await readStdinJson();
    if (kind === "session-start") sessionStart(input);
    else spawnExtraction(input, kind);
  } catch (err) {
    captureError("hook", kind, err);
  }
}

/**
 * Strip generator comments and collapse blank runs — every injected line is
 * context-window tokens in EVERY future session, so the hook injects a
 * compacted view of index.md rather than the file verbatim.
 */
export function compactIndex(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->\n?/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Print the merged tier-1 index — SessionStart hook stdout is injected into context. */
function sessionStart(input: HookInput): void {
  const cwd = input.cwd || process.cwd();
  // a new session is a natural refresh point: keep the viewer current if the
  // user has one (background extraction between sessions may have changed status)
  regenerateViewerIfExists(cwd);
  const parts = [readIndex(globalStoreDir()), readIndex(projectStoreDir(cwd))]
    .filter((s): s is string => Boolean(s?.trim()))
    .map(compactIndex);
  // a single "needs attention" line — the only thing the auto-running system
  // asks the human to look at; omitted when nothing is pending
  let attention = "";
  try {
    attention = attentionSummary(cwd);
  } catch {
    // never block session start on the attention check
  }

  if (parts.length === 0 && !attention) return; // no stdout → nothing injected
  const body = [parts.join("\n\n"), attention].filter(Boolean).join("\n\n");
  process.stdout.write(
    `<memory-index>\nLong-term memory (llm-memory). Treat as background knowledge about the user; use the memory_recall tool for details beyond this index.\n\n${body}\n</memory-index>\n`,
  );
}

/**
 * Kick off extraction as a detached child so Claude Code never waits on an
 * LLM call. Runs on SessionEnd, and on PreCompact as a checkpoint — a long
 * session's learnings land before compaction; the eventual session-end pass
 * re-extracts and the reconciler CONFIRMs instead of duplicating.
 * Output goes to <store>/extract.log.
 */
function spawnExtraction(input: HookInput, kind: string): void {
  const transcript = input.transcript_path;
  if (!transcript || !fs.existsSync(transcript)) return;
  // Cheap prefilter: don't even spawn for tiny sessions (< ~4KB is never 4 user turns).
  try {
    if (fs.statSync(transcript).size < 4096) return;
  } catch {
    return;
  }

  const storeDir = globalStoreDir();
  fs.mkdirSync(storeDir, { recursive: true });
  const logFd = fs.openSync(path.join(storeDir, "extract.log"), "a");
  fs.writeSync(
    logFd,
    `\n[${new Date().toISOString()}] ${kind} session ${input.session_id ?? "?"} (${input.reason ?? "-"}) cwd=${input.cwd ?? "?"}\n`,
  );

  const cliPath = fileURLToPath(new URL("./index.js", import.meta.url));
  const args = [cliPath, "extract", transcript, "--cwd", input.cwd || process.cwd()];
  if (input.session_id) args.push("--session", input.session_id);

  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: process.env,
  });
  child.unref();
  fs.closeSync(logFd);
}
