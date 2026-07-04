import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import {
  detectSessionId,
  listSessionRecords,
  migrateFromObsidian,
  resolveResume,
  saveSession,
  sessionsDir,
} from "../src/sessions.js";

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "llm-sess-"));
  process.env.LLM_MEMORY_HOME = home;
  delete process.env.CLAUDE_PROJECTS_DIR;
});

test("saveSession creates a note, re-save updates it (one note per session_id)", () => {
  const a = saveSession({
    sessionId: "abc12345-0000",
    cwd: "/tmp/x",
    title: "First pass",
    summary: "Did X.",
  });
  assert.equal(a.created, true);
  assert.equal(listSessionRecords().length, 1);

  const b = saveSession({ sessionId: "abc12345-0000", cwd: "/tmp/x", nextSteps: "Do Y next." });
  assert.equal(b.created, false); // same id → update
  assert.equal(b.file, a.file);
  assert.equal(listSessionRecords().length, 1);

  const rec = listSessionRecords()[0]!;
  assert.equal(rec.title, "First pass"); // preserved
  assert.equal(rec.summary, "Did X."); // preserved
  assert.equal(rec.nextSteps, "Do Y next."); // added
  assert.match(rec.resume, /claude --resume abc12345-0000/);
});

test("session frontmatter + sections round-trip through disk", () => {
  saveSession({
    sessionId: "round-trip-1",
    cwd: "/repo",
    title: "Round trip",
    summary: "A multi\nline summary.",
    learnings: "Learned a thing.",
    state: "Half done.",
    nextSteps: "Finish it.",
    status: "done",
  });
  const [rec] = listSessionRecords();
  assert.equal(rec?.status, "done");
  assert.equal(rec?.summary, "A multi\nline summary.");
  assert.equal(rec?.learnings, "Learned a thing.");
  assert.equal(rec?.nextSteps, "Finish it.");
});

test("resolveResume matches on strong fields, else the most recent open session", () => {
  saveSession({ sessionId: "s-old", cwd: "/a", title: "Old done work", status: "done" });
  saveSession({ sessionId: "s-open", cwd: "/b", title: "Live auth refactor", status: "in-progress" });

  assert.equal(resolveResume("auth").record?.sessionId, "s-open"); // title match
  assert.equal(resolveResume("s-old").record?.sessionId, "s-old"); // id-prefix match
  assert.equal(resolveResume().record?.sessionId, "s-open"); // default → most recent open
});

test("resolveResume does NOT return an unrelated session on a no-match query (the bug)", () => {
  saveSession({
    sessionId: "s-open",
    cwd: "/b",
    title: "Java Code Quality book",
    project: "book-java",
    status: "in-progress",
  });
  saveSession({ sessionId: "s-2", cwd: "/c", title: "Deploy pipeline", status: "done" });

  const r = resolveResume("android-game-29"); // matches nothing
  assert.equal(r.matched, false);
  assert.equal(r.record, undefined); // NOT silently the open Java session
});

test("resolveResume ignores trivial number tokens so '29' doesn't create false matches", () => {
  saveSession({ sessionId: "s-x", cwd: "/x", title: "Session about port 29 config", status: "done" });
  const r = resolveResume("android-game-29");
  assert.equal(r.matched, false); // bare "29" is dropped; nothing real matches
});

test("detectSessionId reads the newest transcript in the cwd's project dir", () => {
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), "claude-proj-"));
  process.env.CLAUDE_PROJECTS_DIR = projects;
  const cwd = "/Users/nobody/repo";
  const dir = path.join(projects, cwd.replace(/[^A-Za-z0-9]/g, "-"));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "older.jsonl"), "{}");
  const newer = path.join(dir, "newer.jsonl");
  fs.writeFileSync(newer, "{}");
  const t = Date.now() / 1000 + 5;
  fs.utimesSync(newer, t, t);
  assert.equal(detectSessionId(cwd), "newer");
  assert.equal(detectSessionId("/no/such/place"), null);
});

test("migrateFromObsidian imports notes, skips duplicates, leaves originals", () => {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-"));
  fs.writeFileSync(
    path.join(src, "2026-06-01-1200-book-work-deadbeef.md"),
    [
      "---",
      "title: Book work",
      "date: 2026-06-01",
      "status: done",
      "project: book-quarkus",
      "session_id: deadbeef-1111",
      'resume: "claude --resume deadbeef-1111"',
      "cwd: /Users/x/Book-Quarkus",
      "---",
      "# Book work",
      "## Summary",
      "Wrote three chapters.",
      "## Next steps",
      "Review chapter 4.",
    ].join("\n"),
  );
  fs.writeFileSync(path.join(src, "_All Sessions.md"), "index file, should be skipped");
  fs.writeFileSync(path.join(src, "note.sync-conflict-123.md"), "conflict, skipped");

  const first = migrateFromObsidian(src);
  assert.equal(first.imported, 1);
  const rec = listSessionRecords()[0]!;
  assert.equal(rec.sessionId, "deadbeef-1111");
  assert.equal(rec.project, "book-quarkus");
  assert.equal(rec.summary, "Wrote three chapters.");
  assert.match(rec.resume, /claude --resume deadbeef-1111/);

  // originals untouched, and a second migrate skips the already-imported one
  assert.ok(fs.existsSync(path.join(src, "2026-06-01-1200-book-work-deadbeef.md")));
  assert.equal(migrateFromObsidian(src).imported, 0);
});

test("index-all backfills stub notes from transcripts lacking one", async () => {
  const { indexAllSessions } = await import("../src/sessions.js");
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), "claude-idx-"));
  process.env.CLAUDE_PROJECTS_DIR = projects;
  const dir = path.join(projects, "-Users-nobody-my-app");
  fs.mkdirSync(dir, { recursive: true });
  const big = "x".repeat(3000);
  fs.writeFileSync(
    path.join(dir, "aaaa1111-2222.jsonl"),
    `${JSON.stringify({ type: "user", message: { role: "user", content: "build the auth flow" } })}\n${big}\n`,
  );
  fs.writeFileSync(path.join(dir, "tiny.jsonl"), "{}\n"); // under size floor → skipped

  const { created } = indexAllSessions();
  assert.equal(created, 1);
  const rec = listSessionRecords().find((r) => r.sessionId === "aaaa1111-2222");
  assert.equal(rec?.title, "build the auth flow");
  assert.equal(rec?.status, "archived");

  // re-running doesn't duplicate
  saveSession({ sessionId: "s-live", cwd: "/x", title: "Live one" });
  assert.equal(indexAllSessions().created, 0);
});

test("listSessionRecords tolerates a corrupt file and an empty dir", () => {
  assert.deepEqual(listSessionRecords(), []); // empty
  fs.mkdirSync(sessionsDir(), { recursive: true });
  fs.writeFileSync(path.join(sessionsDir(), "junk.md"), "not valid frontmatter at all");
  saveSession({ sessionId: "ok-1", cwd: "/x", title: "Fine" });
  assert.equal(listSessionRecords().length, 2); // junk parses to a fallback record, doesn't crash
});
