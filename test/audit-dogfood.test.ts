import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { audit, captureError, readAudit, withCapture } from "../src/audit.js";
import { fileDogfood, readDogfood, resolveDogfood } from "../src/dogfood.js";

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "llm-mem-audit-"));
  process.env.LLM_MEMORY_HOME = home;
});

test("audit entries round-trip with kind filtering", () => {
  audit({ kind: "mutation", actor: "cli", action: "ADD", id: "x", summary: "s" });
  audit({ kind: "error", actor: "mcp", action: "memory_recall", detail: "boom" });
  audit({ kind: "mutation", actor: "extract", action: "CONFIRM", id: "y" });

  assert.equal(readAudit(10).length, 3);
  const mutations = readAudit(10, "mutation");
  assert.deepEqual(
    mutations.map((e) => e.action),
    ["ADD", "CONFIRM"],
  );
  assert.equal(readAudit(1, "mutation").length, 1); // limit applies after filter
});

test("corrupt audit lines are skipped, not fatal", () => {
  audit({ kind: "mutation", actor: "cli", action: "ADD", id: "ok" });
  fs.appendFileSync(path.join(home, "audit.jsonl"), "{not json}\n");
  audit({ kind: "mutation", actor: "cli", action: "CONFIRM", id: "ok" });
  assert.equal(readAudit(10).length, 2);
});

test("readAudit on missing file returns empty", () => {
  assert.deepEqual(readAudit(10), []);
});

test("captureError never throws and lands in the journal", () => {
  captureError("hook", "session-start", new Error("disk full"));
  captureError("mcp", "weird", "string error");
  const errors = readAudit(10, "error");
  assert.equal(errors.length, 2);
  assert.match(String(errors[0]?.detail), /disk full/);
});

test("withCapture returns fallback on failure and result on success", async () => {
  const ok = await withCapture("cli", "op", () => 42, 0);
  assert.equal(ok, 42);
  const fallback = await withCapture(
    "cli",
    "op",
    () => {
      throw new Error("nope");
    },
    -1,
  );
  assert.equal(fallback, -1);
  assert.equal(readAudit(10, "error").length, 1);
});

test("dogfood: file → read → resolve lifecycle", () => {
  fileDogfood({ source: "extract", title: "recall missed an obvious memory", detail: "query X" });
  fileDogfood({ source: "mcp", title: "duplicate memories exist" });

  const open = readDogfood();
  assert.equal(open.length, 2);
  assert.equal(open[0]?.status, "open");

  const resolved = resolveDogfood(0);
  assert.equal(resolved?.title, "recall missed an obvious memory");
  assert.equal(readDogfood().length, 1);
  assert.equal(readDogfood(true).length, 2);

  // dogfood filings are themselves audited
  assert.equal(readAudit(10, "dogfood").length, 2);
});

test("resolveDogfood with bad index is a no-op", () => {
  fileDogfood({ source: "cli", title: "x" });
  assert.equal(resolveDogfood(99), undefined);
  assert.equal(readDogfood().length, 1);
});

test("corrupt dogfood lines are skipped", () => {
  fileDogfood({ source: "cli", title: "good" });
  fs.appendFileSync(path.join(home, "dogfood.jsonl"), "garbage line\n");
  assert.equal(readDogfood(true).length, 1);
});
