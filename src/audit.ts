import fs from "node:fs";
import path from "node:path";
import { globalStoreDir } from "./store.js";

/** Who performed an audited action. */
export type AuditActor = "mcp" | "cli" | "extract" | "hook" | "system";

/** What class of event an audit entry records. */
export type AuditKind = "mutation" | "error" | "dogfood" | "guardrail" | "system";

export interface AuditEntry {
  ts: string;
  kind: AuditKind;
  actor: AuditActor;
  /** Mutation verb (ADD/CONFIRM/UPDATE/SUPERSEDE/CONTRADICT/DROP/PROMOTE/ARCHIVE) or error context. */
  action?: string;
  id?: string;
  scope?: string;
  summary?: string;
  sessionId?: string;
  /** Free-form extras: error messages, redaction kinds, before/after values. */
  detail?: unknown;
}

function auditPath(): string {
  return path.join(globalStoreDir(), "audit.jsonl");
}

/**
 * Append one entry to the audit journal (~/.llm-memory/audit.jsonl).
 * Never throws: an unwritable audit log must not take the memory system down.
 */
export function audit(entry: Omit<AuditEntry, "ts">): void {
  try {
    fs.mkdirSync(globalStoreDir(), { recursive: true });
    fs.appendFileSync(auditPath(), `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`);
  } catch (err) {
    process.stderr.write(`llm-memory: audit write failed: ${err}\n`);
  }
}

/** Read the most recent audit entries, optionally filtered by kind. */
export function readAudit(limit = 50, kind?: AuditKind): AuditEntry[] {
  try {
    const lines = fs.readFileSync(auditPath(), "utf8").trim().split("\n").filter(Boolean);
    const entries: AuditEntry[] = [];
    for (const line of lines) {
      try {
        entries.push(JSON.parse(line) as AuditEntry);
      } catch {
        // a corrupt line must not hide the rest of the journal
      }
    }
    return entries.filter((e) => (kind ? e.kind === kind : true)).slice(-limit);
  } catch {
    return [];
  }
}

/**
 * Record an error without ever throwing. Writes to stderr for the operator
 * and to the audit journal for `llm-memory review`/`dogfood` to surface later.
 */
export function captureError(actor: AuditActor, context: string, err: unknown): void {
  const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  process.stderr.write(`llm-memory: [${actor}] ${context}: ${message}\n`);
  audit({ kind: "error", actor, action: context, detail: message });
}

/**
 * Run a synchronous or async operation with error capture; returns fallback
 * on failure. Use for paths that should degrade gracefully (hooks, reads)
 * rather than crash the host process.
 */
export async function withCapture<T>(
  actor: AuditActor,
  context: string,
  op: () => T | Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await op();
  } catch (err) {
    captureError(actor, context, err);
    return fallback;
  }
}
