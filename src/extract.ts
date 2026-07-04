import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { audit, captureError } from "./audit.js";
import { fileDogfood } from "./dogfood.js";
import { GuardrailError, sanitizeContent, storeHealthWarning } from "./guardrails.js";
import { parseJsonArray, parseJsonObject, runLLM } from "./llm.js";
import {
  clampImportance,
  createMemory,
  MEMORY_SOURCES,
  MEMORY_TYPES,
  normalizeTags,
  type Scope,
  summaryOf,
} from "./memory.js";
import { auditRedactions, confirmEntry, contradictEntry, refreshDerived, supersedeEntry } from "./ops.js";
import { findNearDuplicate, KeywordIndex } from "./recall.js";
import {
  activeCount,
  addMemory,
  globalStoreDir,
  loadAll,
  projectKey,
  projectStoreDir,
  type StoreEntry,
  saveEntry,
} from "./store.js";

const MAX_TRANSCRIPT_CHARS = 150_000;
const MIN_USER_TURNS = 4;
const MATCH_THRESHOLD = 1;
const LOCK_STALE_MS = 10 * 60_000;

// ---------- transcript compression ----------

interface TranscriptLine {
  type?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  sessionId?: string;
  message?: { role?: string; content?: unknown };
}

function blockToText(block: Record<string, unknown>): string {
  switch (block.type) {
    case "text":
      return typeof block.text === "string" ? block.text : "";
    case "tool_use": {
      const input = JSON.stringify(block.input ?? {});
      return `[tool: ${block.name}] ${input.slice(0, 120)}`;
    }
    case "tool_result": {
      if (!block.is_error) return "";
      const content =
        typeof block.content === "string"
          ? block.content
          : Array.isArray(block.content)
            ? block.content.map((b) => (typeof b?.text === "string" ? b.text : "")).join(" ")
            : "";
      return `[tool error] ${content.slice(0, 200)}`;
    }
    default:
      return "";
  }
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === "object" ? blockToText(b as Record<string, unknown>) : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function stripInjected(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, "")
    .trim();
}

function isCommandNoise(text: string): boolean {
  return text.includes("<command-name>") || text.includes("<local-command-caveat>");
}

export interface CompressedTranscript {
  text: string;
  userTurns: number;
  sessionId?: string;
}

/**
 * Turn a Claude Code JSONL transcript into a compact "U:/A:" dialogue:
 * user text verbatim, assistant text truncated, tool calls as one-liners,
 * tool results only when they errored. Sidechain/meta lines dropped.
 */
export function compressTranscript(jsonl: string): CompressedTranscript {
  const lines: string[] = [];
  let userTurns = 0;
  let sessionId: string | undefined;

  for (const raw of jsonl.split("\n")) {
    if (!raw.trim()) continue;
    let line: TranscriptLine;
    try {
      line = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!sessionId && typeof line.sessionId === "string") sessionId = line.sessionId;
    if (line.isSidechain || line.isMeta) continue;
    if (line.type !== "user" && line.type !== "assistant") continue;

    const text = stripInjected(contentToText(line.message?.content));
    if (!text || isCommandNoise(text)) continue;

    if (line.type === "user") {
      const hasProse = !text.startsWith("[tool");
      if (hasProse) userTurns += 1;
      lines.push(`U: ${text.slice(0, 4000)}`);
    } else {
      lines.push(`A: ${text.slice(0, 700)}`);
    }
  }

  let text = lines.join("\n\n");
  if (text.length > MAX_TRANSCRIPT_CHARS) {
    // Endings carry the corrections — keep the tail bigger than the head.
    const head = text.slice(0, MAX_TRANSCRIPT_CHARS * 0.3);
    const tail = text.slice(-MAX_TRANSCRIPT_CHARS * 0.7);
    text = `${head}\n\n[... middle of session truncated ...]\n\n${tail}`;
  }
  return { text, userTurns, sessionId };
}

// ---------- LLM step schemas ----------

const CandidateSchema = z.object({
  type: z.enum(MEMORY_TYPES).catch("fact"),
  // legacy scope kept for back-compat; the project field is the real dimension now
  scope: z.enum(["global", "project"]).catch("global"),
  project: z
    .string()
    .nullish()
    .catch(null)
    .transform((p) => (p && p !== "null" && p !== "none" ? p : null)),
  source: z.enum(MEMORY_SOURCES).catch("inferred"),
  summary: z.string().min(5).max(400),
  detail: z.string().catch(""),
  tags: z.array(z.coerce.string()).catch([]),
  importance: z.coerce.number().catch(5),
  validUntil: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullish()
    .catch(null),
});
export type Candidate = z.infer<typeof CandidateSchema>;

const ACTIONS = ["ADD", "CONFIRM", "UPDATE", "SUPERSEDE", "CONTRADICT", "NOOP"] as const;
const DecisionSchema = z.object({
  index: z.coerce.number().int(),
  action: z.enum(ACTIONS).catch("NOOP"),
  targetId: z.string().nullish().catch(null),
  summary: z.string().nullish().catch(null),
  detail: z.string().nullish().catch(null),
  tags: z.array(z.coerce.string()).nullish().catch(null),
  importance: z.coerce.number().nullish().catch(null),
});
export type Decision = z.infer<typeof DecisionSchema>;

function packageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function loadPrompt(name: string, vars: Record<string, string>): string {
  const file = path.join(packageRoot(), "prompts", `${name}.md`);
  let prompt = fs.readFileSync(file, "utf8");
  for (const [key, value] of Object.entries(vars)) {
    prompt = prompt.replaceAll(`{{${key}}}`, value);
  }
  return prompt;
}

// ---------- pipeline ----------

export interface ExtractionDeps {
  llm?: (prompt: string) => Promise<string>;
  now?: Date;
}

export interface ExtractionResult {
  skipped?: string;
  candidates: Candidate[];
  decisions: (Decision & { applied?: string })[];
}

export async function runExtraction(
  transcriptPath: string,
  opts: {
    cwd: string;
    sessionId?: string;
    dryRun?: boolean;
    minUserTurns?: number;
    /** Also auto-write/update this conversation's session note (hook path sets this). */
    sessionNote?: boolean;
    /** Only refresh the session note (hourly checkpoint); skip memory extraction. */
    sessionNoteOnly?: boolean;
    fullSessionId?: string;
  },
  deps: ExtractionDeps = {},
): Promise<ExtractionResult> {
  const llm = deps.llm ?? runLLM;
  const jsonl = fs.readFileSync(transcriptPath, "utf8");
  const compressed = compressTranscript(jsonl);
  const sessionId = (opts.sessionId ?? compressed.sessionId ?? path.basename(transcriptPath, ".jsonl"))
    .slice(0, 8)
    .replace(/-+$/, "");

  // auto session note (episodic layer) — independent of memory extraction, so
  // even a short session lands on the resume board
  if ((opts.sessionNote || opts.sessionNoteOnly) && !opts.dryRun) {
    await writeSessionNote(compressed, {
      cwd: opts.cwd,
      fullSessionId: opts.fullSessionId ?? opts.sessionId ?? compressed.sessionId ?? sessionId,
      llm,
    });
  }
  // hourly-checkpoint path only refreshes the note, not the memory store
  if (opts.sessionNoteOnly) {
    return { skipped: "session-note-only", candidates: [], decisions: [] };
  }

  const minTurns = opts.minUserTurns ?? MIN_USER_TURNS;
  if (compressed.userTurns < minTurns) {
    return {
      skipped: `only ${compressed.userTurns} user turns (<${minTurns})`,
      candidates: [],
      decisions: [],
    };
  }

  // 1. extract candidates — pass the project key (git-root name) and a per-call
  // nonce that delimits the untrusted transcript against injection break-out
  const project = projectKey(opts.cwd);
  const nonce = randomUUID().slice(0, 8);
  const extractPrompt = loadPrompt("extract", {
    TRANSCRIPT: compressed.text,
    PROJECT: project ?? "none",
    NONCE: nonce,
  });
  const rawCandidates = parseJsonArray(await llm(extractPrompt));

  // dogfood observations about the memory system itself go to the backlog, not the store
  for (const raw of rawCandidates) {
    const r = raw as { type?: string; summary?: string; detail?: string };
    if (r?.type === "dogfood" && typeof r.summary === "string" && !opts.dryRun) {
      fileDogfood({ source: "extract", title: r.summary, detail: r.detail, sessionId });
    }
  }

  const candidates = rawCandidates
    .filter((c) => (c as { type?: string })?.type !== "dogfood")
    .map((c) => CandidateSchema.safeParse(c))
    .filter((r): r is { success: true; data: Candidate } => r.success)
    .map((r) => r.data)
    .filter((c) => clampImportance(c.importance) >= 5)
    .slice(0, 7);

  if (candidates.length === 0) {
    return { skipped: "no qualifying candidates", candidates: [], decisions: [] };
  }

  // 2. match against existing memories (keyword scorer, no embeddings)
  const entries = loadAll(opts.cwd);
  const index = new KeywordIndex(entries, deps.now);
  const matchIds = new Map<string, StoreEntry>();
  const candidateMatches = new Map<number, string[]>(); // per-candidate ids → `related` links
  candidates.forEach((c, ci) => {
    const hits = index.search(`${c.summary} ${c.tags.join(" ")}`, { limit: 5, includeInactive: false });
    const ids: string[] = [];
    for (const hit of hits) {
      if (hit.score >= MATCH_THRESHOLD) {
        matchIds.set(hit.entry.memory.id, hit.entry);
        ids.push(hit.entry.memory.id);
      }
    }
    candidateMatches.set(ci, ids);
  });
  const matches = [...matchIds.values()];

  // 3. reconcile (skip the LLM call when there is nothing to reconcile against)
  let decisions: Decision[];
  if (entries.length === 0 || matches.length === 0) {
    decisions = candidates.map((_, i) => ({
      index: i,
      action: "ADD" as const,
      targetId: null,
      summary: null,
      detail: null,
      tags: null,
      importance: null,
    }));
  } else {
    const reconcilePrompt = loadPrompt("reconcile", {
      MATCHES: matches
        .map(
          (e) =>
            `- id=${e.memory.id} type=${e.memory.type} source=${e.memory.source} project=${e.memory.project ?? "none"} i${e.memory.importance} ×${e.memory.confirmations}: ${summaryOf(e.memory)}`,
        )
        .join("\n"),
      CANDIDATES: JSON.stringify(candidates, null, 2),
    });
    const rawDecisions = parseJsonArray(await llm(reconcilePrompt));
    decisions = rawDecisions
      .map((d) => DecisionSchema.safeParse(d))
      .filter((r): r is { success: true; data: Decision } => r.success)
      .map((r) => r.data);
  }

  // 4. apply (each decision independently error-captured: one bad apply must not lose the rest)
  const results: (Decision & { applied?: string })[] = [];
  for (const decision of decisions) {
    const candidate = candidates[decision.index];
    if (!candidate) continue;
    let applied: string;
    if (opts.dryRun) {
      applied = "dry-run";
    } else {
      try {
        applied = applyDecision(
          decision,
          candidate,
          matchIds,
          candidateMatches.get(decision.index) ?? [],
          opts.cwd,
          sessionId,
        );
      } catch (err) {
        captureError("extract", `apply ${decision.action} "${candidate.summary.slice(0, 60)}"`, err);
        applied = err instanceof GuardrailError ? `refused (${err.message})` : "error";
      }
    }
    results.push({ ...decision, applied });
  }
  if (!opts.dryRun) {
    refreshDerived(opts.cwd);
    const warning = storeHealthWarning(activeCount(opts.cwd));
    if (warning) fileDogfood({ source: "extract", title: warning, sessionId });
  }

  return { candidates, decisions: results };
}

/**
 * Apply one reconcile decision to the store. Enforces the invariants the LLM
 * cannot be trusted with: inferred never supersedes explicit, missing targets
 * degrade gracefully, content passes guardrails, and an ADD that is lexically
 * a near-duplicate of an existing memory becomes a CONFIRM (the safety net
 * for when the reconcile step misses an obvious match).
 */
function applyDecision(
  decision: Decision,
  candidate: Candidate,
  matchIds: Map<string, StoreEntry>,
  relatedIds: string[],
  cwd: string,
  sessionId: string,
): string {
  let target = decision.targetId ? matchIds.get(decision.targetId) : undefined;
  let action = decision.action;

  // Machine guesses never silence what the user said — enforce in code, not just prompt.
  if (
    action === "SUPERSEDE" &&
    target &&
    target.memory.source === "explicit" &&
    candidate.source === "inferred"
  ) {
    action = "CONTRADICT";
  }
  // never merge across projects — a candidate can only reconcile against a
  // same-project (or both-unassigned) memory; otherwise it's an ADD
  if (
    target &&
    (action === "CONFIRM" || action === "UPDATE" || action === "SUPERSEDE") &&
    (target.memory.project ?? null) !== (candidate.project ?? null)
  ) {
    action = "ADD";
    target = undefined;
  }
  if (action !== "ADD" && action !== "NOOP" && !target) {
    action = action === "CONFIRM" || action === "UPDATE" || action === "SUPERSEDE" ? "ADD" : "NOOP";
  }

  const clean = sanitizeContent(decision.summary ?? candidate.summary, decision.detail ?? candidate.detail);
  auditRedactions(clean.redactions, "extract", sessionId);
  const summary = clean.summary;
  const detail = clean.detail;
  const tags = normalizeTags(decision.tags ?? candidate.tags);
  const importance = clampImportance(decision.importance ?? candidate.importance);

  // dedup safety net: an ADD that near-duplicates a same-project memory is really a CONFIRM
  if (action === "ADD") {
    const dup = findNearDuplicate({ summary, tags, project: candidate.project }, loadAll(cwd));
    if (dup) {
      action = "CONFIRM";
      target = dup;
    }
  }

  const log = (act: string, id: string, sum: string, scope: Scope) =>
    audit({ kind: "mutation", actor: "extract", action: act, sessionId, scope, id, summary: sum });

  switch (action) {
    case "NOOP":
      return "noop";
    case "ADD": {
      let scope: Scope = candidate.scope;
      let storeDir = scope === "project" ? projectStoreDir(cwd) : globalStoreDir();
      if (!storeDir) {
        scope = "global";
        storeDir = globalStoreDir();
      }
      const memory = createMemory({
        type: candidate.type,
        source: candidate.source,
        summary,
        detail,
        tags,
        importance,
        sourceSession: sessionId,
        related: relatedIds.slice(0, 3),
        validUntil: candidate.validUntil ?? null,
        project: candidate.project ?? null,
      });
      const entry = addMemory(storeDir, scope, memory, cwd);
      log("ADD", entry.memory.id, summary, scope);
      return `added [${entry.memory.id}]`;
    }
    case "CONFIRM": {
      confirmEntry(target!, cwd, { sessionId, tags, importance });
      log("CONFIRM", target!.memory.id, summaryOf(target!.memory), target!.scope);
      return `confirmed [${target!.memory.id}] ×${target!.memory.confirmations}`;
    }
    case "UPDATE": {
      const m = target!.memory;
      m.body = detail ? `${summary}\n\n${detail}` : summary;
      m.tags = normalizeTags([...m.tags, ...tags]);
      m.importance = clampImportance(Math.max(m.importance, importance));
      confirmEntry(target!, cwd, { sessionId });
      log("UPDATE", m.id, summary, target!.scope);
      return `updated [${m.id}]`;
    }
    case "SUPERSEDE": {
      const created = supersedeEntry(target!, { summary, detail, tags, importance }, cwd, sessionId);
      log("SUPERSEDE", created.memory.id, summary, created.scope);
      return `superseded [${target!.memory.id}] → [${created.memory.id}]`;
    }
    case "CONTRADICT": {
      contradictEntry(target!, cwd, sessionId);
      log("CONTRADICT", target!.memory.id, summaryOf(target!.memory), target!.scope);
      return `contradicted [${target!.memory.id}] (${target!.memory.contradictions})`;
    }
  }
}

// ---------- auto session note ----------

/** First real user message in the compressed transcript (for a stub title). */
function firstUserTurn(text: string): string {
  const line = text.split("\n").find((l) => l.startsWith("U: ") && !l.startsWith("U: [tool"));
  return line ? line.slice(3).trim() : "";
}

const SESSION_NOTE_MIN_TURNS = 3;

/**
 * Auto-write/update this conversation's session note. Rich LLM summary when the
 * session has real content; a cheap stub (title from the opening message)
 * otherwise, so every session still lands on the resume board. Never throws —
 * a failed note must not break memory extraction.
 */
async function writeSessionNote(
  compressed: CompressedTranscript,
  opts: { cwd: string; fullSessionId: string; llm: (p: string) => Promise<string> },
): Promise<void> {
  try {
    const { saveSession } = await import("./sessions.js");
    const intent = firstUserTurn(compressed.text).slice(0, 400);
    if (compressed.userTurns < SESSION_NOTE_MIN_TURNS) {
      saveSession({
        sessionId: opts.fullSessionId,
        cwd: opts.cwd,
        title: (intent || "Short session").slice(0, 70),
        openingIntent: intent,
        status: "in-progress",
      });
      return;
    }
    const prompt = loadPrompt("session", { TRANSCRIPT: compressed.text });
    const o = parseJsonObject(await opts.llm(prompt));
    const s = (k: string): string | undefined => {
      const v = o[k];
      return typeof v === "string" && v.trim() ? v.trim() : undefined;
    };
    saveSession({
      sessionId: opts.fullSessionId,
      cwd: opts.cwd,
      title: (s("title") ?? intent ?? "Session").slice(0, 70),
      summary: s("summary"),
      learnings: s("learnings"),
      state: s("state"),
      nextSteps: s("next"),
      openingIntent: intent,
      status: "in-progress",
    });
  } catch (err) {
    captureError("extract", "session note", err);
  }
}

// ---------- lock ----------

function lockPath(): string {
  return path.join(globalStoreDir(), ".lock");
}

export function acquireLock(): boolean {
  const file = lockPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    const existing = fs.statSync(file);
    if (Date.now() - existing.mtimeMs < LOCK_STALE_MS) return false;
    fs.rmSync(file, { force: true });
  } catch {
    // no lock present
  }
  try {
    fs.writeFileSync(file, String(process.pid), { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

export function releaseLock(): void {
  fs.rmSync(lockPath(), { force: true });
}

// ---------- CLI ----------

export async function runExtractCli(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      cwd: { type: "string", default: process.cwd() },
      session: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      "session-note-only": { type: "boolean", default: false },
    },
  });
  const transcript = positionals[0];
  if (!transcript) throw new Error("usage: llm-memory extract <transcript.jsonl> [--cwd dir] [--dry-run]");
  if (!fs.existsSync(transcript)) throw new Error(`transcript not found: ${transcript}`);

  const noteOnly = values["session-note-only"];
  // note-only (hourly checkpoint) doesn't take the extraction lock — it's cheap and independent
  if (!values["dry-run"] && !noteOnly && !acquireLock()) {
    console.log("Another extraction is already running — skipping.");
    return;
  }
  try {
    const result = await runExtraction(transcript, {
      cwd: values.cwd,
      sessionId: values.session,
      fullSessionId: values.session,
      dryRun: values["dry-run"],
      sessionNote: !values["dry-run"] && !noteOnly, // hook-driven extraction also writes the session note
      sessionNoteOnly: noteOnly, // hourly checkpoint: note only, no memory extraction
    });
    if (result.skipped) {
      if (!noteOnly) console.log(`Skipped: ${result.skipped}`);
      return;
    }
    console.log(`${result.candidates.length} candidate(s):`);
    for (const d of result.decisions) {
      const c = result.candidates[d.index];
      const meta = c ? `${c.type}/${c.project ?? "global"}/i${clampImportance(c.importance)}` : "?";
      console.log(
        `  ${d.action}${d.targetId ? ` → ${d.targetId}` : ""} [${meta}] :: ${c?.summary} (${d.applied})`,
      );
    }
  } catch (err) {
    captureError("extract", `extraction of ${path.basename(transcript)}`, err);
    // Parse failures signal a prompt/model problem worth fixing — feed the dogfood backlog.
    if (err instanceof Error && err.message.includes("JSON array")) {
      fileDogfood({
        source: "error",
        title: "extraction LLM returned unparseable output — prompt may need hardening",
        detail: err.message.slice(0, 300),
        sessionId: values.session,
      });
    }
    throw err;
  } finally {
    if (!values["dry-run"]) releaseLock();
  }
}
