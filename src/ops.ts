import {
  Memory,
  NewMemoryInput,
  Scope,
  clampImportance,
  createMemory,
  normalizeTags,
  recordSession,
  summaryOf,
  today,
} from "./memory.js";
import { KeywordIndex } from "./recall.js";
import {
  StoreEntry,
  addMemory,
  appendLog,
  loadAll,
  rebuildAllIndexes,
  saveEntry,
  storeDirFor,
} from "./store.js";

/** Score above which an explicit save is treated as re-stating an existing memory. */
const DUPLICATE_THRESHOLD = 4;

export interface SaveResult {
  action: "added" | "confirmed";
  entry: StoreEntry;
}

/**
 * Explicit write path ("remember this"). If an active memory of the same type
 * already matches strongly, reinforce it instead of duplicating.
 */
export function saveExplicit(
  input: Omit<NewMemoryInput, "source"> & { scope: Scope; source?: NewMemoryInput["source"] },
  cwd: string,
  sessionId?: string
): SaveResult {
  const entries = loadAll(cwd);
  const index = new KeywordIndex(entries);
  const query = `${input.summary} ${(input.tags ?? []).join(" ")}`;
  const top = index.search(query, { type: input.type, limit: 1 })[0];

  if (top && top.score >= DUPLICATE_THRESHOLD) {
    const result = confirmEntry(top.entry, cwd, {
      sessionId,
      tags: input.tags,
      importance: input.importance,
    });
    logAndReindex("CONFIRM", result, cwd, sessionId);
    return { action: "confirmed", entry: result };
  }

  const storeDir = storeDirFor(input.scope, cwd);
  if (!storeDir) throw new Error(`cannot resolve ${input.scope} store from ${cwd}`);
  const memory = createMemory({ ...input, source: input.source ?? "explicit", sourceSession: sessionId });
  const entry = addMemory(storeDir, input.scope, memory, cwd);
  logAndReindex("ADD", entry, cwd, sessionId);
  return { action: "added", entry };
}

export interface ConfirmExtras {
  sessionId?: string;
  tags?: string[];
  importance?: number;
}

/** Reinforce an existing memory: counter, recency, provenance, tag/importance merge. */
export function confirmEntry(entry: StoreEntry, cwd: string, extras: ConfirmExtras = {}): StoreEntry {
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
export function contradictEntry(entry: StoreEntry, cwd: string, sessionId?: string): StoreEntry {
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

/** Replace a memory with a newer truth; the old file stays, linked and inactive. */
export function supersedeEntry(
  entry: StoreEntry,
  replacement: SupersedeInput,
  cwd: string,
  sessionId?: string
): StoreEntry {
  const old = entry.memory;
  const memory = createMemory({
    type: old.type,
    source: old.source,
    summary: replacement.summary,
    detail: replacement.detail,
    tags: replacement.tags ?? old.tags,
    importance: replacement.importance ?? old.importance,
    sourceSession: sessionId,
  });
  const storeDir = storeDirFor(entry.scope, cwd);
  if (!storeDir) throw new Error(`cannot resolve ${entry.scope} store from ${cwd}`);
  const created = addMemory(storeDir, entry.scope, memory, cwd);
  old.supersededBy = created.memory.id;
  old.invalidatedAt = today();
  saveEntry(entry);
  return created;
}

export function logAndReindex(action: string, entry: StoreEntry, cwd: string, sessionId?: string): void {
  appendLog({
    ts: new Date().toISOString(),
    sessionId,
    scope: entry.scope,
    action,
    id: entry.memory.id,
    summary: summaryOf(entry.memory),
  });
  rebuildAllIndexes(cwd);
}
