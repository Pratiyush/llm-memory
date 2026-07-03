import { MemoryType, Scope, isActive, recencyFactor, summaryOf } from "./memory.js";
import { StoreEntry } from "./store.js";

export interface SearchOpts {
  type?: MemoryType;
  scope?: Scope | "both";
  limit?: number;
  includeInactive?: boolean;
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

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "do", "does", "for",
  "from", "has", "have", "how", "i", "in", "is", "it", "its", "me", "my", "not",
  "of", "on", "or", "our", "should", "that", "the", "their", "them", "they",
  "this", "to", "use", "user", "was", "we", "what", "when", "where", "which",
  "who", "why", "will", "with", "you", "your",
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

export class KeywordIndex implements SearchIndex {
  private docs: Doc[];

  constructor(entries: StoreEntry[], private now = new Date()) {
    this.docs = entries.map((entry) => ({
      entry,
      tagTokens: new Set(entry.memory.tags.flatMap(tokenize)),
      idTokens: new Set(tokenize(entry.memory.id)),
      summaryTokens: new Set(tokenize(summaryOf(entry.memory))),
      bodyTokens: new Set(tokenize(entry.memory.body)),
    }));
  }

  search(query: string, opts: SearchOpts = {}): Hit[] {
    const terms = [...new Set(tokenize(query))];
    if (terms.length === 0) return [];
    const limit = opts.limit ?? 5;
    const hits: Hit[] = [];

    for (const doc of this.docs) {
      const m = doc.entry.memory;
      if (!opts.includeInactive && !isActive(m)) continue;
      if (opts.type && m.type !== opts.type) continue;
      if (opts.scope && opts.scope !== "both" && doc.entry.scope !== opts.scope) continue;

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
