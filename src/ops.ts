import { type AuditActor, audit } from "./audit.js";
import { sanitizeContent } from "./guardrails.js";
import { regenerateViewerIfExists } from "./html.js";
import {
  clampImportance,
  createMemory,
  type NewMemoryInput,
  normalizeTags,
  recordSession,
  type Scope,
  slugify,
  summaryOf,
  today,
} from "./memory.js";
import { regenerateProfilesIfExists } from "./projects.js";
import { findNearDuplicate } from "./recall.js";
import { addMemory, loadAll, rebuildAllIndexes, type StoreEntry, saveEntry, storeDirFor } from "./store.js";

export interface SaveResult {
  action: "added" | "confirmed";
  entry: StoreEntry;
}

/**
 * Explicit write path ("remember this"). Content passes the guardrails
 * (secret redaction + size limits — throws GuardrailError on refusal), then
 * a near-duplicate check: re-stating an existing memory reinforces it
 * instead of duplicating.
 */
export function saveExplicit(
  input: Omit<NewMemoryInput, "source"> & { scope: Scope; source?: NewMemoryInput["source"] },
  cwd: string,
  sessionId?: string,
  actor: AuditActor = "cli",
): SaveResult {
  const clean = sanitizeContent(input.summary, input.detail);
  auditRedactions(clean.redactions, actor, sessionId);

  const entries = loadAll(cwd);

  // curated entries with an explicit id are idempotent: re-saving the same id
  // updates in place (no -2 duplicate), honoring "update, don't duplicate"
  if (input.id) {
    const wantId = slugify(input.id);
    const existing = entries.find((e) => e.memory.id === wantId);
    if (existing) {
      existing.memory.body = clean.detail ? `${clean.summary}\n\n${clean.detail}` : clean.summary;
      if (input.tags?.length) existing.memory.tags = normalizeTags([...existing.memory.tags, ...input.tags]);
      if (input.related?.length) {
        existing.memory.related = [...new Set([...existing.memory.related, ...input.related])].slice(0, 5);
      }
      if (input.importance) existing.memory.importance = clampImportance(input.importance);
      const result = confirmEntry(existing, cwd, { sessionId });
      logAndReindex("UPDATE", result, cwd, sessionId, actor);
      return { action: "confirmed", entry: result };
    }
  }

  const dup = findNearDuplicate(
    { summary: clean.summary, tags: input.tags, type: input.type, project: input.project ?? null },
    entries,
  );
  if (dup) {
    const result = confirmEntry(dup, cwd, {
      sessionId,
      tags: input.tags,
      importance: input.importance,
    });
    logAndReindex("CONFIRM", result, cwd, sessionId, actor);
    return { action: "confirmed", entry: result };
  }

  const storeDir = storeDirFor(input.scope, cwd);
  if (!storeDir) throw new Error(`cannot resolve ${input.scope} store from ${cwd}`);
  const memory = createMemory({
    ...input,
    summary: clean.summary,
    detail: clean.detail,
    source: input.source ?? "explicit",
    sourceSession: sessionId,
  });
  const entry = addMemory(storeDir, input.scope, memory, cwd);
  logAndReindex("ADD", entry, cwd, sessionId, actor);
  return { action: "added", entry };
}

export interface ConfirmExtras {
  sessionId?: string;
  tags?: string[];
  importance?: number;
}

/** Reinforce an existing memory: counter, recency, provenance, tag/importance merge. */
export function confirmEntry(entry: StoreEntry, _cwd: string, extras: ConfirmExtras = {}): StoreEntry {
  const m = entry.memory;
  m.confirmations += 1;
  m.lastConfirmed = today();
  recordSession(m, extras.sessionId);
  if (extras.tags?.length) m.tags = normalizeTags([...m.tags, ...extras.tags]);
  if (extras.importance) m.importance = clampImportance(Math.max(m.importance, extras.importance));
  saveEntry(entry);
  return entry;
}

/**
 * Register a contradiction. Inferred memories are invalidated after two
 * contradictions; explicit memories are only ever flagged (a machine guess
 * must not silence something the user said — surface it in `review` instead).
 */
export function contradictEntry(entry: StoreEntry, _cwd: string, sessionId?: string): StoreEntry {
  const m = entry.memory;
  m.contradictions += 1;
  recordSession(m, sessionId);
  if (m.source === "inferred" && m.contradictions >= 2 && !m.invalidatedAt) {
    m.invalidatedAt = today();
  }
  saveEntry(entry);
  return entry;
}

export interface SupersedeInput {
  summary: string;
  detail?: string;
  tags?: string[];
  importance?: number;
}

/**
 * Replace a memory with a newer truth. The old file stays on disk, inactive,
 * with a machine-readable `supersededBy` pointer and a human-readable
 * "Superseded by [[wikilink]]" footer for the Obsidian graph.
 */
export function supersedeEntry(
  entry: StoreEntry,
  replacement: SupersedeInput,
  cwd: string,
  sessionId?: string,
): StoreEntry {
  const old = entry.memory;
  const clean = sanitizeContent(replacement.summary, replacement.detail);
  const memory = createMemory({
    type: old.type,
    source: old.source,
    summary: clean.summary,
    detail: clean.detail,
    tags: replacement.tags ?? old.tags,
    importance: replacement.importance ?? old.importance,
    sourceSession: sessionId,
    related: [old.id],
  });
  const storeDir = storeDirFor(entry.scope, cwd);
  if (!storeDir) throw new Error(`cannot resolve ${entry.scope} store from ${cwd}`);
  const created = addMemory(storeDir, entry.scope, memory, cwd);
  old.supersededBy = created.memory.id;
  old.invalidatedAt = today();
  old.body += `\n\nSuperseded by [[${created.memory.id}]].`;
  saveEntry(entry);
  return created;
}

/** Journal a mutation to the audit log and rebuild the derived views (index + viewer). */
export function logAndReindex(
  action: string,
  entry: StoreEntry,
  cwd: string,
  sessionId?: string,
  actor: AuditActor = "cli",
): void {
  audit({
    kind: "mutation",
    actor,
    action,
    sessionId,
    scope: entry.scope,
    id: entry.memory.id,
    summary: summaryOf(entry.memory),
  });
  refreshDerived(cwd);
}

/**
 * Regenerate everything derived from the memory files: the injected index and
 * (if the user has opted into it) the HTML viewer. Single helper so every
 * mutation path keeps both in sync — the viewer's status badges never go stale.
 */
export function refreshDerived(cwd: string): void {
  rebuildAllIndexes(cwd);
  regenerateViewerIfExists(cwd);
  regenerateProfilesIfExists(cwd);
}

/** Record that secrets were redacted on the way in (kind=guardrail). */
export function auditRedactions(redactions: string[], actor: AuditActor, sessionId?: string): void {
  if (redactions.length === 0) return;
  audit({
    kind: "guardrail",
    actor,
    action: "REDACT",
    sessionId,
    detail: redactions,
  });
}
