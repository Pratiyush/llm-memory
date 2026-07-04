import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { logAnalytics, readAnalytics } from "../src/analytics.js";

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "llm-an-"));
  process.env.LLM_MEMORY_HOME = home;
});

test("logAnalytics captures query + result size and round-trips", () => {
  logAnalytics({
    tool: "memory_recall",
    args: { query: "package manager", limit: 5 },
    resultText: "1. [uses-pnpm] ...",
    isError: false,
  });
  logAnalytics({
    tool: "memory_recall",
    args: { query: "nonexistent thing" },
    resultText: "No matching memories.",
    isError: false,
  });

  const events = readAnalytics();
  assert.equal(events.length, 2);
  assert.equal(events[0]?.tool, "memory_recall");
  assert.equal(events[0]?.query, "package manager");
  assert.match(events[0]?.args ?? "", /limit/); // non-query args kept compactly
  assert.equal(events[1]?.query, "nonexistent thing");
  assert.ok((events[1]?.resultChars ?? 999) < 60); // short result = likely a miss
});

test("logAnalytics redacts secrets in args and results", () => {
  logAnalytics({
    tool: "memory_save",
    args: { content: "deploy token ghp_abcdefghijklmnopqrstuvwxyz123456" },
    resultText: "Saved with ghp_abcdefghijklmnopqrstuvwxyz123456",
    isError: false,
  });
  const raw = fs.readFileSync(path.join(home, "analytics.jsonl"), "utf8");
  assert.doesNotMatch(raw, /ghp_abcdefghijklmnop/);
  assert.match(raw, /REDACTED/);
});

test("logAnalytics never throws and readAnalytics tolerates junk", () => {
  logAnalytics({ tool: "x", args: null, resultText: "ok", isError: false });
  fs.appendFileSync(path.join(home, "analytics.jsonl"), "not json\n");
  logAnalytics({ tool: "y", args: {}, resultText: "ok", isError: true });
  assert.equal(readAnalytics().length, 2); // junk line skipped, no crash
});
