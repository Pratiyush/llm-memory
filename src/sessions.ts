import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import matter from "gray-matter";
import { audit } from "./audit.js";
import { slugify, today } from "./memory.js";
import { globalStoreDir, projectKey } from "./store.js";
import { claudeProjectsDir } from "./sync.js";

/**
 * Episodic session layer — the capability the retired `session` skill provided,
 * now living inside llm-memory. A session record is NOT a memory (not
 * deduplicated or promoted): it's a per-conversation journal note (summary /
 * learnings / current state / next steps) plus a `claude --resume` id, so work
 * can be picked up later. Distinct from the semantic memory store (durable,
 * cross-session facts) — the two halves of memory, under one roof.
 *
 * Invariant (from the old skill): one note ⇄ one session_id.
 */

export type SessionStatus = "in-progress" | "done" | "archived";

export interface SessionRecord {
  sessionId: string;
  title: string;
  project: string | null;
  status: SessionStatus;
  thread: string | null;
  continues: string | null;
  continuedIn: string | null;
  created: string;
  updated: string;
  cwd: string;
  resume: string;
  summary?: string;
  learnings?: string;
  state?: string;
  nextSteps?: string;
  openingIntent?: string;
}

export function sessionsDir(): string {
  return path.join(globalStoreDir(), "sessions");
}

const STALE_DAYS = 21;

function sanitizeProjectDir(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

/** Newest transcript id for a cwd's project dir — the live conversation's session_id. */
export function detectSessionId(cwd: string): string | null {
  const dir = path.join(claudeProjectsDir(), sanitizeProjectDir(cwd));
  try {
    const newest = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m)[0];
    return newest ? path.basename(newest.f, ".jsonl") : null;
  } catch {
    return null;
  }
}

function recordToMarkdown(r: SessionRecord): string {
  const fm = {
    title: r.title,
    date: r.created,
    status: r.status,
    project: r.project,
    thread: r.thread,
    session_id: r.sessionId,
    continues: r.continues,
    continued_in: r.continuedIn,
    resume: r.resume,
    cwd: r.cwd,
    updated: r.updated,
  };
  const body = [
    `# ${r.title}`,
    "",
    "## Resume the live session",
    `- \`${r.resume}\`  (run from \`${r.cwd}\`; only works while the local transcript exists)`,
    "",
    "## Summary",
    r.summary?.trim() ||
      "_Not yet captured. Say `save session` inside the live conversation to enrich this._",
    "",
    "## Learnings",
    r.learnings?.trim() || "_None recorded._",
    "",
    "## Current state",
    r.state?.trim() || "_—_",
    "",
    "## Next steps",
    r.nextSteps?.trim() || "_—_",
  ];
  if (r.openingIntent?.trim())
    body.push("", "## Opening intent", `> ${r.openingIntent.trim().slice(0, 800)}`);
  return matter.stringify(`${body.join("\n")}\n`, fm);
}

function markdownToRecord(raw: string, fallbackId: string): SessionRecord {
  const { data, content } = matter(raw);
  // parse "## Heading\n<body>" blocks into a map (JS regex has no \Z, so split instead)
  const sections = new Map<string, string>();
  for (const part of content.split(/^##\s+/m).slice(1)) {
    const nl = part.indexOf("\n");
    const name = (nl === -1 ? part : part.slice(0, nl)).trim().toLowerCase();
    const value = (nl === -1 ? "" : part.slice(nl + 1)).trim();
    if (name) sections.set(name, value);
  }
  const section = (name: string): string | undefined => {
    const v = sections.get(name.toLowerCase());
    return v && !/^_.*_$/.test(v) ? v : undefined;
  };
  const asStr = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
  const dateStr = (v: unknown): string =>
    v instanceof Date ? v.toISOString().slice(0, 10) : typeof v === "string" ? v.slice(0, 10) : today();
  return {
    sessionId: asStr(data.session_id) ?? fallbackId,
    title: asStr(data.title) ?? "Untitled session",
    project: asStr(data.project),
    status: (["in-progress", "done", "archived"].includes(data.status)
      ? data.status
      : "archived") as SessionStatus,
    thread: asStr(data.thread),
    continues: asStr(data.continues),
    continuedIn: asStr(data.continued_in),
    created: dateStr(data.date),
    updated: dateStr(data.updated ?? data.date),
    cwd: asStr(data.cwd) ?? "",
    resume: asStr(data.resume) ?? `claude --resume ${asStr(data.session_id) ?? fallbackId}`,
    summary: section("Summary"),
    learnings: section("Learnings"),
    state: section("Current state"),
    nextSteps: section("Next steps"),
    openingIntent: section("Opening intent")?.replace(/^>\s?/gm, ""),
  };
}

export function listSessionRecords(): SessionRecord[] {
  let files: string[] = [];
  try {
    files = fs.readdirSync(sessionsDir()).filter((f) => f.endsWith(".md") && !/conflict/i.test(f));
  } catch {
    return [];
  }
  const records: SessionRecord[] = [];
  for (const f of files) {
    try {
      records.push(
        markdownToRecord(fs.readFileSync(path.join(sessionsDir(), f), "utf8"), f.replace(/\.md$/, "")),
      );
    } catch {
      // skip unparseable
    }
  }
  return records.sort((a, b) => (a.updated < b.updated ? 1 : -1));
}

function findRecordFile(sessionId: string): string | null {
  try {
    for (const f of fs.readdirSync(sessionsDir())) {
      if (!f.endsWith(".md")) continue;
      const raw = fs.readFileSync(path.join(sessionsDir(), f), "utf8");
      if (matter(raw).data.session_id === sessionId) return path.join(sessionsDir(), f);
    }
  } catch {
    // none
  }
  return null;
}

export interface SaveSessionInput {
  sessionId: string;
  cwd: string;
  title?: string;
  summary?: string;
  learnings?: string;
  state?: string;
  nextSteps?: string;
  openingIntent?: string;
  status?: SessionStatus;
  thread?: string;
  continues?: string;
}

/** Create or update (one note ⇄ one session_id) a session record. */
export function saveSession(input: SaveSessionInput): { file: string; created: boolean } {
  fs.mkdirSync(sessionsDir(), { recursive: true });
  const existingFile = findRecordFile(input.sessionId);
  const existing = existingFile
    ? markdownToRecord(fs.readFileSync(existingFile, "utf8"), input.sessionId)
    : undefined;

  const title = (input.title ?? existing?.title ?? "Untitled session").slice(0, 90);
  const record: SessionRecord = {
    sessionId: input.sessionId,
    title,
    project: projectKey(input.cwd) ?? existing?.project ?? null,
    status: input.status ?? existing?.status ?? "in-progress",
    thread: input.thread ?? existing?.thread ?? slugify(title, 40),
    continues: input.continues ?? existing?.continues ?? null,
    continuedIn: existing?.continuedIn ?? null,
    created: existing?.created ?? today(),
    updated: today(),
    cwd: input.cwd || existing?.cwd || "",
    resume: `claude --resume ${input.sessionId}`,
    summary: input.summary ?? existing?.summary,
    learnings: input.learnings ?? existing?.learnings,
    state: input.state ?? existing?.state,
    nextSteps: input.nextSteps ?? existing?.nextSteps,
    openingIntent: input.openingIntent ?? existing?.openingIntent,
  };

  const file =
    existingFile ??
    path.join(sessionsDir(), `${today()}-${slugify(title, 40)}-${input.sessionId.slice(0, 8)}.md`);
  fs.writeFileSync(file, recordToMarkdown(record));
  audit({
    kind: "system",
    actor: "cli",
    action: existing ? "SESSION_UPDATE" : "SESSION_SAVE",
    id: input.sessionId,
    summary: title,
  });
  return { file, created: !existing };
}

function isStale(r: SessionRecord, now = new Date()): boolean {
  return r.status === "in-progress" && (now.getTime() - Date.parse(r.updated)) / 86_400_000 > STALE_DAYS;
}

/** Best resume candidate for a query (or the most recent in-progress one). */
export function resolveResume(query?: string): SessionRecord | undefined {
  const records = listSessionRecords();
  if (query?.trim()) {
    const q = query.toLowerCase();
    const hit = records.find(
      (r) =>
        r.sessionId.startsWith(query) ||
        r.title.toLowerCase().includes(q) ||
        r.project?.toLowerCase().includes(q) ||
        r.summary?.toLowerCase().includes(q),
    );
    if (hit) return hit;
  }
  return records.find((r) => r.status === "in-progress") ?? records[0];
}

/** Import Obsidian session notes (leaving originals) into ~/.memory/sessions/. */
export function migrateFromObsidian(sourceDir: string): { imported: number; skipped: number } {
  fs.mkdirSync(sessionsDir(), { recursive: true });
  let imported = 0;
  let skipped = 0;
  let files: string[] = [];
  try {
    files = fs.readdirSync(sourceDir).filter((f) => f.endsWith(".md") && !/conflict|_All Sessions/i.test(f));
  } catch {
    return { imported: 0, skipped: 0 };
  }
  for (const f of files) {
    try {
      const rec = markdownToRecord(fs.readFileSync(path.join(sourceDir, f), "utf8"), f.replace(/\.md$/, ""));
      if (!rec.sessionId || findRecordFile(rec.sessionId)) {
        skipped += 1;
        continue;
      }
      fs.writeFileSync(path.join(sessionsDir(), f), recordToMarkdown(rec));
      imported += 1;
    } catch {
      skipped += 1;
    }
  }
  audit({
    kind: "system",
    actor: "cli",
    action: "SESSION_MIGRATE",
    summary: `imported ${imported}, skipped ${skipped}`,
  });
  return { imported, skipped };
}

// ---------- CLI ----------

export async function runSessionCli(args: string[]): Promise<void> {
  const action = args[0] ?? "list";
  const rest = args.slice(1);
  const cwd = process.cwd();

  if (action === "save") {
    const { values } = parseArgs({
      args: rest,
      options: {
        session: { type: "string" },
        title: { type: "string" },
        summary: { type: "string" },
        learnings: { type: "string" },
        state: { type: "string" },
        next: { type: "string" },
        status: { type: "string" },
      },
    });
    const sessionId = values.session ?? detectSessionId(cwd);
    if (!sessionId) {
      console.log("Could not detect a session_id for this cwd. Pass --session <id>.");
      return;
    }
    const { file, created } = saveSession({
      sessionId,
      cwd,
      title: values.title,
      summary: values.summary,
      learnings: values.learnings,
      state: values.state,
      nextSteps: values.next,
      status: values.status as SessionStatus | undefined,
    });
    console.log(`${created ? "Saved" : "Updated"} session note: ${file}`);
    return;
  }

  if (action === "resume") {
    const rec = resolveResume(rest.join(" ").trim() || undefined);
    if (!rec) {
      console.log("No session records yet.");
      return;
    }
    console.log(`# ${rec.title}  (${rec.status}${rec.project ? ` · ${rec.project}` : ""})\n`);
    console.log(`Resume:  ${rec.resume}`);
    console.log(`From:    ${rec.cwd}\n`);
    if (rec.summary) console.log(`Summary\n${rec.summary}\n`);
    if (rec.state) console.log(`Current state\n${rec.state}\n`);
    if (rec.nextSteps) console.log(`Next steps\n${rec.nextSteps}`);
    return;
  }

  if (action === "migrate") {
    const src = rest[0] ?? path.join(os.homedir(), "Desktop", "Obsidian", "pratiyush", "Sessions");
    const { imported, skipped } = migrateFromObsidian(src);
    console.log(`Migrated ${imported} session note(s) from ${src} (skipped ${skipped}).`);
    return;
  }

  if (action === "board") {
    const byProject = new Map<string, SessionRecord[]>();
    for (const r of listSessionRecords()) {
      const key = r.project ?? "(no project)";
      (byProject.get(key) ?? byProject.set(key, []).get(key)!).push(r);
    }
    console.log(
      `# Resume board — ${listSessionRecords().length} sessions across ${byProject.size} projects\n`,
    );
    for (const [proj, recs] of [...byProject].sort((a, b) => b[1].length - a[1].length)) {
      console.log(`## ${proj}`);
      for (const r of recs.slice(0, 10)) {
        console.log(`  ${r.updated}  ${r.status === "in-progress" ? "●" : "○"} ${r.title}`);
        console.log(`     ${r.resume}`);
      }
      console.log("");
    }
    return;
  }

  // default: list recent / open
  const records = listSessionRecords();
  if (records.length === 0) {
    console.log("No session records yet. Say `save session` in a conversation to create one.");
    return;
  }
  const now = new Date();
  console.log(`Recent sessions (${records.length} total):`);
  for (const r of records.slice(0, 15)) {
    const flag = r.status === "in-progress" ? (isStale(r, now) ? "◐ stale" : "● open") : "○ done";
    console.log(`  ${r.updated}  ${flag.padEnd(8)} ${r.project ? `[${r.project}] ` : ""}${r.title}`);
  }
  console.log("\n`llm-memory session resume [query]` · `session board` · `session save --session <id>`");
}
