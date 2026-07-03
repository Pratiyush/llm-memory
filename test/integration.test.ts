/**
 * True integration tests: spawn the real CLI, the real MCP server (stdio
 * JSON-RPC), and the real hook handlers as child processes, against scratch
 * stores. No LLM calls anywhere (paths that need one are unit-tested with an
 * injected mock in extract.test.ts; hook tests stay under the 4KB prefilter
 * so no detached extraction can fire).
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TSX = path.join(ROOT, "node_modules", ".bin", "tsx");
const CLI = path.join(ROOT, "src", "index.ts");

let home: string;
let project: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "llm-mem-int-home-"));
  project = fs.mkdtempSync(path.join(os.tmpdir(), "llm-mem-int-proj-"));
});

function cli(args: string[], opts: { input?: string; env?: Record<string, string> } = {}) {
  const res = spawnSync(TSX, [CLI, ...args], {
    cwd: project,
    input: opts.input,
    encoding: "utf8",
    env: { ...process.env, LLM_MEMORY_HOME: home, LLM_MEMORY_NO_HOOK: "", ...opts.env },
    timeout: 30_000,
  });
  return { code: res.status, out: res.stdout + res.stderr, stdout: res.stdout };
}

// ---------------- CLI ----------------

test("integration: save → list → index round-trip with wikilinks", () => {
  const save = cli([
    "save",
    "Pratiyush prefers vitest over jest for new projects",
    "--type",
    "preference",
    "--tags",
    "testing",
  ]);
  assert.equal(save.code, 0, save.out);
  assert.match(save.out, /Saved \[pratiyush-prefers-vitest-over-jest/);

  const list = cli(["list"]);
  assert.match(list.stdout, /vitest over jest/);

  const index = cli(["index"]);
  assert.match(index.stdout, /- \[\[pratiyush-prefers-vitest-over-jest[^\]]*\]\]/);
});

test("integration: guardrail refuses secret-only save, exit 1", () => {
  const res = cli(["save", "ghp_abcdefghijklmnopqrstuvwxyz123456", "--type", "fact"]);
  assert.equal(res.code, 1);
  assert.match(res.out, /secret material/);
});

test("integration: bad usage exits non-zero with guidance", () => {
  assert.equal(cli(["save", "text", "--type", "nonsense"]).code, 1);
  assert.equal(cli(["extract"]).code, 1);
  assert.equal(cli(["nonexistent-command"]).code, 1);
  assert.match(cli(["nonexistent-command"]).stdout, /Usage:/);
});

test("integration: stats, review, prune, consolidate, dogfood CLIs", () => {
  cli(["save", "Pratiyush uses zsh on macOS", "--type", "fact", "--tags", "environment"]);

  const stats = cli(["stats"]);
  assert.equal(stats.code, 0, stats.out);
  assert.match(stats.stdout, /Memories: 1 total, 1 active/);
  assert.match(stats.stdout, /Dogfood backlog: 0 open/);

  const review = cli(["review"]);
  assert.match(review.stdout, /ADD/);

  assert.match(cli(["prune", "--dry-run"]).stdout, /Nothing to prune/);
  assert.match(cli(["consolidate", "--dry-run"]).stdout, /No near-duplicate pairs/);

  assert.equal(cli(["dogfood", "add", "recall missed X"]).code, 0);
  const listDf = cli(["dogfood"]);
  assert.match(listDf.stdout, /#0 \[cli\].*recall missed X/);
  assert.match(cli(["dogfood", "done", "0"]).stdout, /Resolved/);
  assert.match(cli(["dogfood"]).stdout, /backlog is empty/);
});

test("integration: audit journal records CLI mutations", () => {
  cli(["save", "Pratiyush likes tabs in Go files", "--type", "preference"]);
  const audit = fs
    .readFileSync(path.join(home, "audit.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const add = audit.find((e) => e.kind === "mutation" && e.action === "ADD");
  assert.ok(add, "expected an ADD mutation in audit.jsonl");
  assert.equal(add.actor, "cli");
});

// ---------------- hooks ----------------

test("integration: session-start hook injects compacted index", () => {
  cli(["save", "Pratiyush prefers small PRs", "--type", "preference"]);
  const res = cli(["hook", "session-start"], { input: JSON.stringify({ cwd: project }) });
  assert.equal(res.code, 0);
  assert.match(res.stdout, /<memory-index>/);
  assert.match(res.stdout, /small PRs/);
  assert.doesNotMatch(res.stdout, /<!--/); // generator comments stripped to save tokens
});

test("integration: session-start hook is silent with no memories", () => {
  const res = cli(["hook", "session-start"], { input: "{}" });
  assert.equal(res.code, 0);
  assert.equal(res.stdout, "");
});

test("integration: hooks respect the recursion guard", () => {
  cli(["save", "Guarded memory", "--type", "fact"]);
  const res = cli(["hook", "session-start"], {
    input: JSON.stringify({ cwd: project }),
    env: { LLM_MEMORY_NO_HOOK: "1" },
  });
  assert.equal(res.stdout, "");
});

test("integration: session-end and pre-compact hooks skip tiny transcripts without spawning", () => {
  const transcript = path.join(project, "tiny.jsonl");
  fs.writeFileSync(transcript, '{"type":"user","message":{"role":"user","content":"hi"}}\n');
  for (const kind of ["session-end", "pre-compact"]) {
    const res = cli(["hook", kind], {
      input: JSON.stringify({ session_id: "s", transcript_path: transcript, cwd: project }),
    });
    assert.equal(res.code, 0, `${kind} exited nonzero`);
  }
  assert.equal(fs.existsSync(path.join(home, "extract.log")), false); // never got to spawn
});

// ---------------- MCP server over stdio ----------------

interface RpcMessage {
  id?: number;
  result?: {
    tools?: Array<{ name: string }>;
    content?: Array<{ text: string }>;
    isError?: boolean;
  };
}

/**
 * Minimal sequential MCP client: sends one request, waits for its response,
 * then sends the next (the SDK dispatches concurrent calls out of order, and
 * real clients are request/response anyway).
 */
function rpc(requests: Array<object & { id?: number }>): Promise<RpcMessage[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(TSX, [CLI, "serve"], {
      cwd: project,
      env: { ...process.env, LLM_MEMORY_HOME: home },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const messages: RpcMessage[] = [];
    let buffer = "";
    let next = 0;
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`MCP server timed out; got ${messages.length} responses`));
    }, 30_000);

    const sendNext = () => {
      while (next < requests.length) {
        const req = requests[next++]!;
        child.stdin.write(`${JSON.stringify(req)}\n`);
        if (req.id !== undefined) return; // wait for this response before continuing
      }
      child.stdin.end();
    };

    child.stdout.on("data", (d) => {
      buffer += d;
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
        if (!line) continue;
        const msg = JSON.parse(line) as RpcMessage;
        messages.push(msg);
        if (msg.id !== undefined) sendNext();
      }
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve(messages);
    });
    child.on("error", reject);
    sendNext();
  });
}

const init = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
};
const initialized = { jsonrpc: "2.0", method: "notifications/initialized" };
const call = (id: number, name: string, args: object) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});

function resultOf(messages: RpcMessage[], id: number): NonNullable<RpcMessage["result"]> {
  const msg = messages.find((m) => m.id === id);
  assert.ok(msg?.result, `no result for id ${id}`);
  return msg.result;
}

test("integration: MCP full tool round-trip", async () => {
  const messages = await rpc([
    init,
    initialized,
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    call(3, "memory_save", {
      content: "Pratiyush deploys with fly.io for side projects.\nSeen across several sessions.",
      type: "fact",
      scope: "global",
      tags: ["deploy", "fly-io"],
      importance: 6,
    }),
    call(4, "memory_recall", { query: "deploy fly side projects" }),
    call(5, "memory_recall", { query: "", since: "2020-01-01" }),
    call(6, "memory_dogfood", { title: "recall could rank tags higher" }),
    call(7, "memory_index", {}),
  ]);

  const tools = resultOf(messages, 2).tools?.map((t) => t.name);
  assert.deepEqual(tools, [
    "memory_recall",
    "memory_save",
    "memory_feedback",
    "memory_dogfood",
    "memory_session_save",
    "memory_session_resume",
    "memory_session_list",
    "memory_attention",
    "memory_sync",
    "memory_index",
  ]);

  assert.match(resultOf(messages, 3).content?.[0]?.text ?? "", /^Saved global fact/);
  assert.match(resultOf(messages, 4).content?.[0]?.text ?? "", /fly\.io/);
  assert.match(resultOf(messages, 5).content?.[0]?.text ?? "", /fly\.io/); // temporal recent-mode
  assert.match(resultOf(messages, 6).content?.[0]?.text ?? "", /dogfood backlog/);
  assert.match(resultOf(messages, 7).content?.[0]?.text ?? "", /\[\[pratiyush-deploys-with-fly/);
});

test("integration: MCP feedback verdicts mutate state", async () => {
  cli(["save", "Pratiyush reviews PRs before merging", "--type", "procedure"]);
  const id = "pratiyush-reviews-prs-before-merging";
  const messages = await rpc([
    init,
    initialized,
    call(2, "memory_feedback", { id, verdict: "confirm" }),
    call(3, "memory_feedback", {
      id,
      verdict: "supersede",
      replacement: "Pratiyush lets CI auto-merge small PRs.",
    }),
    call(4, "memory_recall", { query: "auto merge small PRs", includeInactive: false }),
    call(5, "memory_feedback", { id: "does-not-exist", verdict: "confirm" }),
  ]);
  assert.match(resultOf(messages, 2).content?.[0]?.text ?? "", /now ×2/);
  assert.match(resultOf(messages, 3).content?.[0]?.text ?? "", /Superseded/);
  assert.match(resultOf(messages, 4).content?.[0]?.text ?? "", /auto-merge small PRs/);
  assert.match(resultOf(messages, 5).content?.[0]?.text ?? "", /No memory with id/);

  const raw = fs.readFileSync(path.join(home, "memories", "procedure", `${id}.md`), "utf8");
  assert.match(raw, /supersededBy: pratiyush-lets-ci-auto-merge-small-prs/);
  assert.match(raw, /Superseded by \[\[pratiyush-lets-ci-auto-merge-small-prs\]\]/);
});

test("integration: MCP guardrail refusal comes back as isError text, server survives", async () => {
  const messages = await rpc([
    init,
    initialized,
    call(2, "memory_save", { content: "sk-ant-api03-abcdefghij1234567890", type: "fact", scope: "global" }),
    call(3, "memory_save", {
      content: "Pratiyush names test files *.test.ts",
      type: "preference",
      scope: "global",
    }),
  ]);
  const refusal = resultOf(messages, 2);
  assert.equal(refusal.isError, true);
  assert.match(refusal.content?.[0]?.text ?? "", /Refused by guardrail/);
  // the server kept serving after the refusal
  assert.match(resultOf(messages, 3).content?.[0]?.text ?? "", /^Saved/);
});
