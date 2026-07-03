import { isActive, type MemoryType, recencyFactor, type Scope, summaryOf } from "./memory.js";
import type { StoreEntry } from "./store.js";

export interface SearchOpts {
  type?: MemoryType;
  scope?: Scope | "both";
  limit?: number;
  includeInactive?: boolean;
  /** Temporal recall: only memories created or confirmed on/after this date (YYYY-MM-DD). */
  since?: string;
  /** Only memories created or confirmed before this date (YYYY-MM-DD). */
  before?: string;
  /** Restrict to one project key (or "none" for personal/unassigned memories). */
  project?: string;
}

export interface Hit {
  entry: StoreEntry;
  score: number;
}

/**
 * The read path is deliberately LLM-free and embedding-free. A weighted
 * keyword scorer over id/tags/summary/body is enough at personal scale;
 * an FTS5-backed implementation can slot in behind this same interface later.
 */
export interface SearchIndex {
  search(query: string, opts?: SearchOpts): Hit[];
}

/**
 * Aggregation-shaped questions ("how many…", "every time…", "when did…")
 * need evidence from MANY memories, not the best-scoring few — top-5 was the
 * measured failure mode on LongMemEval multi-session questions (dogfood #4).
 */
const AGGREGATIVE =
  /\b(how (many|much|often|long)|count|all (the|of)|every|each time|list (the|all)|first time|last time|when did|how frequently|in total)\b/i;

/** Widen the default retrieval depth when the query implies aggregation. */
export function adaptiveLimit(query: string, base: number): number {
  return AGGREGATIVE.test(query) ? Math.max(base, 12) : base;
}

const STOPWORDS = new Set([
  // the single user's name is in nearly every memory — useless as a search term,
  // and it dilutes the dedup similarity score (critique finding)
  "pratiyush",
  "kumar",
  "singh",
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "but",
  "by",
  "do",
  "does",
  "for",
  "from",
  "has",
  "have",
  "how",
  "i",
  "in",
  "is",
  "it",
  "its",
  "me",
  "my",
  "not",
  "of",
  "on",
  "or",
  "our",
  "should",
  "that",
  "the",
  "their",
  "them",
  "they",
  "this",
  "to",
  "use",
  "user",
  "was",
  "we",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "will",
  "with",
  "you",
  "your",
]);

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

interface Doc {
  entry: StoreEntry;
  tagTokens: Set<string>;
  idTokens: Set<string>;
  summaryTokens: Set<string>;
  bodyTokens: Set<string>;
}

/**
 * Near-duplicate detection for the write path (dedup v2).
 *
 * Token-set overlap between a candidate and each existing active memory:
 * Jaccard catches paraphrases of similar length; containment catches a short
 * restatement of a longer memory ("prefers pnpm" vs the full sentence).
 * Purely lexical on purpose — it runs before any LLM reconciliation and
 * must be cheap, deterministic, and testable.
 */
export function findNearDuplicate(
  input: { summary: string; tags?: string[]; type?: MemoryType; project?: string | null },
  entries: StoreEntry[],
  thresholds = { jaccard: 0.5, containment: 0.8 },
): StoreEntry | undefined {
  const a = new Set(tokenize(`${input.summary} ${(input.tags ?? []).join(" ")}`));
  if (a.size === 0) return undefined;

  let best: { entry: StoreEntry; score: number } | undefined;
  for (const entry of entries) {
    const m = entry.memory;
    if (!isActive(m)) continue;
    if (input.type && m.type !== input.type) continue;
    // don't merge across projects (the CONFIRM-into-global trap): a candidate
    // only dedups against memories of the same project, or unassigned ones
    if (input.project !== undefined && (m.project ?? null) !== (input.project ?? null)) continue;
    const b = new Set(tokenize(`${summaryOf(m)} ${m.tags.join(" ")} ${m.id}`));
    if (b.size === 0) continue;

    let intersection = 0;
    for (const t of a) if (b.has(t)) intersection += 1;
    const jaccard = intersection / (a.size + b.size - intersection);
    const containment = intersection / Math.min(a.size, b.size);

    const isDup = jaccard >= thresholds.jaccard || containment >= thresholds.containment;
    if (isDup && (!best || jaccard > best.score)) best = { entry, score: jaccard };
  }
  return best?.entry;
}

export class KeywordIndex implements SearchIndex {
  private docs: Doc[];

  constructor(
    entries: StoreEntry[],
    private now = new Date(),
  ) {
    this.docs = entries.map((entry) => ({
      entry,
      // the project key counts as a strong tag so "stock-finder" finds its memories
      tagTokens: new Set([
        ...entry.memory.tags.flatMap(tokenize),
        ...(entry.memory.project ? tokenize(entry.memory.project) : []),
      ]),
      idTokens: new Set(tokenize(entry.memory.id)),
      summaryTokens: new Set(tokenize(summaryOf(entry.memory))),
      bodyTokens: new Set(tokenize(entry.memory.body)),
    }));
  }

  /**
   * Keyword-ranked search with optional temporal window. An empty query with
   * a `since`/`before` window switches to "recent mode": every memory in the
   * window, newest first — this answers "what did I learn last week" without
   * needing any keywords.
   */
  search(query: string, opts: SearchOpts = {}): Hit[] {
    const terms = [...new Set(tokenize(query))];
    const temporalOnly = terms.length === 0 && Boolean(opts.since || opts.before);
    if (terms.length === 0 && !temporalOnly) return [];
    const limit = opts.limit ?? 5;
    const hits: Hit[] = [];

    for (const doc of this.docs) {
      const m = doc.entry.memory;
      if (!opts.includeInactive && !isActive(m, this.now)) continue;
      if (opts.type && m.type !== opts.type) continue;
      if (opts.scope && opts.scope !== "both" && doc.entry.scope !== opts.scope) continue;
      if (opts.project && (opts.project === "none" ? m.project !== null : m.project !== opts.project))
        continue;
      if (!inWindow(m, opts.since, opts.before)) continue;

      if (temporalOnly) {
        hits.push({ entry: doc.entry, score: Date.parse(m.lastConfirmed) || 0 });
        continue;
      }

      let raw = 0;
      for (const term of terms) {
        if (doc.tagTokens.has(term)) raw += 3;
        else if (doc.idTokens.has(term)) raw += 2;
        else if (doc.summaryTokens.has(term)) raw += 1;
        else if (doc.bodyTokens.has(term)) raw += 0.5;
      }
      if (raw === 0) continue;
      const score = raw * (m.importance / 10) * recencyFactor(m, this.now);
      hits.push({ entry: doc.entry, score });
    }

    return hits.sort((a, b) => b.score - a.score).slice(0, limit);
  }
}

/** Memory activity (created or last confirmed) intersects the [since, before) window. */
function inWindow(m: { created: string; lastConfirmed: string }, since?: string, before?: string): boolean {
  if (!since && !before) return true;
  const created = Date.parse(m.created);
  const confirmed = Date.parse(m.lastConfirmed);
  if (since) {
    const s = Date.parse(since);
    if (!Number.isNaN(s) && created < s && confirmed < s) return false;
  }
  if (before) {
    const b = Date.parse(before);
    if (!Number.isNaN(b) && created >= b && confirmed >= b) return false;
  }
  return true;
}
