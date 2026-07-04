import matter from "gray-matter";
import { z } from "zod";

/**
 * Memory kinds — each with its own promotion/retention policy (MIRIX-style).
 * preference/lesson/fact/procedure cover how the user works; personality
 * holds personal notes about who they are (traits, style, life context,
 * classified by tags into areas); improvement holds suggestions FOR the user
 * (habits, growth ideas) — distinct from the dogfood backlog, which is about
 * this system itself.
 */
export const MEMORY_TYPES = [
  "preference",
  "lesson",
  "fact",
  "procedure",
  "personality",
  "improvement",
  "reference",
] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

/** explicit = the user said it; inferred = the system deduced it. Explicit wins conflicts. */
export const MEMORY_SOURCES = ["explicit", "inferred"] as const;
export type MemorySource = (typeof MEMORY_SOURCES)[number];

export type Scope = "global" | "project";

/** Current date as YYYY-MM-DD (the granularity all memory timestamps use). */
export function today(): string {
  return new Date().toISOString().slice(0, 10);
}

// YAML parses unquoted dates (2026-07-03) into Date objects — normalize back to YYYY-MM-DD.
const dateString = z.preprocess(
  (v) => {
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v)) return v.slice(0, 10);
    return v;
  },
  z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
);

/**
 * Frontmatter schema for a memory file. Every field except `id` uses
 * `.catch()` fallbacks so a hand-edited or corrupted file degrades to safe
 * defaults instead of crashing the tools.
 */
export const FrontmatterSchema = z.object({
  id: z.string().min(1),
  type: z.enum(MEMORY_TYPES).catch("fact"),
  source: z.enum(MEMORY_SOURCES).catch("inferred"),
  importance: z.coerce.number().int().min(1).max(10).catch(5),
  confirmations: z.coerce.number().int().min(0).catch(1),
  contradictions: z.coerce.number().int().min(0).catch(0),
  created: dateString.catch(today),
  lastConfirmed: dateString.catch(today),
  supersededBy: z.string().nullable().catch(null),
  invalidatedAt: dateString.nullable().catch(null),
  /** Optional TTL for confirmed-but-time-bound facts (versions, deadlines, workarounds). */
  validUntil: dateString.nullable().catch(null),
  tags: z.array(z.coerce.string()).catch([]),
  related: z.array(z.coerce.string()).catch([]),
  /**
   * Project key (kebab, e.g. "stock-finder") this memory belongs to, or null
   * for personal/universal memories. The organizing dimension for grouping —
   * decoupled from `scope` (storage location), so a globally-stored memory can
   * still belong to a project.
   */
  project: z
    .string()
    .nullable()
    .catch(null)
    .transform((p) => (p ? p : null)),
  sourceSessions: z
    .array(z.coerce.string())
    .catch([])
    .transform((a) => a.slice(-5)),
});

export type Frontmatter = z.infer<typeof FrontmatterSchema>;

export interface Memory extends Frontmatter {
  /** Markdown body: first line is the summary sentence, rest is detail/evidence. */
  body: string;
}

/** First line of the body — the one-sentence summary shown in the index. */
export function summaryOf(m: Memory): string {
  return m.body.trim().split("\n")[0]?.trim() ?? "";
}

/** Everything after the summary line: evidence, specifics, footers. */
export function detailOf(m: Memory): string {
  return m.body.trim().split("\n").slice(1).join("\n").trim();
}

/** Past its validUntil TTL (never true when no TTL is set). */
export function isExpired(m: Memory, now = new Date()): boolean {
  if (!m.validUntil) return false;
  const until = Date.parse(m.validUntil);
  return !Number.isNaN(until) && until < now.getTime();
}

/** Active = not superseded, not invalidated, not past its TTL. */
export function isActive(m: Memory, now = new Date()): boolean {
  return m.supersededBy === null && m.invalidatedAt === null && !isExpired(m, now);
}

/** 1.0 if confirmed <30d ago, 0.7 if <90d, else 0.4. */
export function recencyFactor(m: Memory, now = new Date()): number {
  const last = Date.parse(m.lastConfirmed);
  if (Number.isNaN(last)) return 0.4;
  const days = (now.getTime() - last) / 86_400_000;
  if (days < 30) return 1.0;
  if (days < 90) return 0.7;
  return 0.4;
}

/** Inferred memories that never got a second confirmation fade out of the index after 90 days. */
export function isDecayed(m: Memory, now = new Date()): boolean {
  if (m.source === "explicit") return false;
  if (m.confirmations >= 2) return false;
  const last = Date.parse(m.lastConfirmed);
  if (Number.isNaN(last)) return false;
  return (now.getTime() - last) / 86_400_000 > 90;
}

/**
 * Promotion gate for the always-injected index (the anti-self-confirmation guard):
 * explicit memories qualify immediately; inferred facts/preferences after one
 * observation; inferred lessons/procedures only once re-confirmed (>=2).
 */
/** Inferred types that need a second, independent sighting before promotion. */
const SLOW_PROMOTION_TYPES: ReadonlySet<MemoryType> = new Set([
  "lesson",
  "procedure",
  "personality", // one-session personality readings are noise until re-observed
  "improvement",
]);

export function isIndexEligible(m: Memory, now = new Date()): boolean {
  if (!isActive(m, now)) return false;
  if (isDecayed(m, now)) return false;
  // reference material (catalogs, style guides) is recall-only — pulled when
  // relevant, never pinned into every session's always-injected index
  if (m.type === "reference") return false;
  if (m.source === "explicit") return true;
  if (SLOW_PROMOTION_TYPES.has(m.type)) return m.confirmations >= 2;
  return m.confirmations >= 1;
}

function slugifyRaw(text: string, maxLen: number): string {
  let slug = text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug.length > maxLen) {
    slug = slug.slice(0, maxLen);
    const cut = slug.lastIndexOf("-"); // don't truncate mid-word
    if (cut > 20) slug = slug.slice(0, cut);
  }
  return slug.replace(/-+$/g, "");
}

/** Kebab-case id from text, cut at a word boundary, never empty. */
export function slugify(text: string, maxLen = 60): string {
  return slugifyRaw(text, maxLen) || "memory";
}

/** Parse a memory file (frontmatter + body); tolerant of junk via schema fallbacks. */
export function parseMemory(raw: string, fallbackId = "memory"): Memory {
  const { data, content } = matter(raw);
  const fm = FrontmatterSchema.parse({ id: fallbackId, ...data });
  return { ...fm, body: content.trim() };
}

/** Serialize a Memory back to frontmatter + body markdown (inverse of parseMemory). */
export function serializeMemory(m: Memory): string {
  const { body, ...fm } = m;
  return matter.stringify(body.trim() + "\n", fm);
}

export interface NewMemoryInput {
  type: MemoryType;
  source: MemorySource;
  summary: string;
  detail?: string;
  tags?: string[];
  importance?: number;
  sourceSession?: string;
  /** Override the auto-slugged id (for curated/linked entries like reference clusters). */
  id?: string;
  /** Ids of related memories — rendered as [[wikilinks]] for the Obsidian graph. */
  related?: string[];
  /** Optional expiry (YYYY-MM-DD) for time-bound facts. */
  validUntil?: string | null;
  /** Project key this memory belongs to (null = personal/universal). */
  project?: string | null;
}

/**
 * Build a fresh Memory value (pure — no disk, no sanitization; the write
 * paths in ops.ts/extract.ts run guardrails before calling this).
 * Body layout: line 1 = summary sentence, blank line, then detail; a
 * "Related: [[id]]" footer is appended when related ids are provided.
 */
export function createMemory(input: NewMemoryInput): Memory {
  const now = today();
  const related = (input.related ?? []).slice(0, 3);
  let body = input.detail?.trim()
    ? `${input.summary.trim()}\n\n${input.detail.trim()}`
    : input.summary.trim();
  if (related.length > 0) {
    body += `\n\nRelated: ${related.map((r) => `[[${r}]]`).join(", ")}`;
  }
  return {
    id: slugify(input.id ?? input.summary),
    type: input.type,
    source: input.source,
    importance: clampImportance(input.importance ?? (input.source === "explicit" ? 7 : 5)),
    confirmations: 1,
    contradictions: 0,
    created: now,
    lastConfirmed: now,
    supersededBy: null,
    invalidatedAt: null,
    validUntil: input.validUntil ?? null,
    project: input.project ? slugify(input.project, 40) : null,
    tags: normalizeTags(input.tags ?? []),
    related,
    sourceSessions: input.sourceSession ? [input.sourceSession] : [],
    body,
  };
}

/** Clamp importance to the 1-10 scale (LLMs occasionally rate 0 or 11). */
export function clampImportance(n: number): number {
  return Math.min(10, Math.max(1, Math.round(n)));
}

/** Kebab-case, dedupe, and cap tags; drops tags that slugify to nothing. */
export function normalizeTags(tags: string[]): string[] {
  return [...new Set(tags.map((t) => slugifyRaw(t, 30)).filter(Boolean))].slice(0, 8);
}

/** Record another sighting of this memory in a session (provenance capped at 5). */
export function recordSession(m: Memory, sessionId?: string): void {
  if (!sessionId) return;
  if (m.sourceSessions.includes(sessionId)) return;
  m.sourceSessions = [...m.sourceSessions, sessionId].slice(-5);
}
