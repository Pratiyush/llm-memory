import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { logAnalytics } from "./analytics.js";
import { captureError } from "./audit.js";
import { fileDogfood } from "./dogfood.js";
import { GuardrailError } from "./guardrails.js";
import { isActive, MEMORY_TYPES, type Scope, summaryOf } from "./memory.js";
import { confirmEntry, contradictEntry, logAndReindex, saveExplicit, supersedeEntry } from "./ops.js";
import { adaptiveLimit, type Hit, KeywordIndex } from "./recall.js";
import { detectSessionId } from "./sessions.js";
import {
  getMemory,
  globalStoreDir,
  loadAll,
  projectKey,
  projectStoreDir,
  readIndex,
  rebuildAllIndexes,
} from "./store.js";
import { claudeProjectsDir } from "./sync.js";

const FULL_BODY_HITS = 3;

function text(s: string) {
  return { content: [{ type: "text" as const, text: s }] };
}

type ToolResult = ReturnType<typeof text> & { isError?: boolean };

/**
 * Wrap a tool handler with error capture + usage analytics + an opportunistic
 * hourly session checkpoint. Guardrail refusals and unexpected failures come
 * back as readable text (isError set) instead of killing the request; every
 * call (query + result) is logged to analytics.jsonl; and long live sessions
 * get their note refreshed at most once an hour off the back of tool activity.
 */
function guarded<A>(name: string, handler: (args: A) => Promise<ToolResult>) {
  return async (args: A): Promise<ToolResult> => {
    let result: ToolResult;
    try {
      result = await handler(args);
    } catch (err) {
      captureError("mcp", name, err);
      result =
        err instanceof GuardrailError
          ? { ...text(`Refused by guardrail: ${err.message}`), isError: true }
          : { ...text(`${name} failed: ${err instanceof Error ? err.message : err}`), isError: true };
    }
    logAnalytics({
      tool: name,
      args,
      resultText: result.content?.[0]?.text ?? "",
      isError: Boolean(result.isError),
    });
    maybeCheckpointSession(process.cwd());
    return result;
  };
}

const CHECKPOINT_INTERVAL_MS = 60 * 60_000; // at most one session-note refresh per hour

/**
 * Opportunistic hourly checkpoint for long live sessions. Off the back of any
 * tool call, if this conversation's session note hasn't been refreshed in an
 * hour, spawn a detached session-note-only extraction. A per-session marker
 * file (mtime) rate-limits it; nothing here ever blocks the tool call.
 */
function maybeCheckpointSession(cwd: string): void {
  try {
    const sessionId = detectSessionId(cwd);
    if (!sessionId) return;
    const marker = path.join(globalStoreDir(), `.hb-${sessionId.slice(0, 8)}`);
    try {
      if (Date.now() - fs.statSync(marker).mtimeMs < CHECKPOINT_INTERVAL_MS) return;
    } catch {
      // no marker yet → first checkpoint is allowed
    }
    const transcript = path.join(
      claudeProjectsDir(),
      cwd.replace(/[^A-Za-z0-9]/g, "-"),
      `${sessionId}.jsonl`,
    );
    if (!fs.existsSync(transcript)) return;
    fs.writeFileSync(marker, ""); // stamp before spawning so concurrent calls don't pile up

    const cli = fileURLToPath(new URL("./index.js", import.meta.url));
    const child = spawn(
      process.execPath,
      [cli, "extract", transcript, "--cwd", cwd, "--session", sessionId, "--session-note-only"],
      { detached: true, stdio: "ignore", env: { ...process.env } },
    );
    child.unref();
  } catch {
    // best-effort heartbeat
  }
}

export function formatHits(hits: Hit[]): string {
  if (hits.length === 0) {
    return "No matching memories. Try broader keywords, or memory_index for the full overview.";
  }
  const parts: string[] = [];
  hits.slice(0, FULL_BODY_HITS).forEach(({ entry }, i) => {
    const m = entry.memory;
    const status = isActive(m) ? "" : m.supersededBy ? ` superseded-by:${m.supersededBy}` : " invalidated";
    const proj = m.project ? `${m.project} ` : "";
    parts.push(
      `${i + 1}. [${m.id}] (${proj}${m.type}, ${m.source}, i${m.importance} ×${m.confirmations}, last ${m.lastConfirmed}${status})\n${m.body.trim()}`,
    );
  });
  const rest = hits.slice(FULL_BODY_HITS);
  if (rest.length > 0) {
    parts.push(
      "More matches:\n" +
        rest
          .map(
            ({ entry }) =>
              `- [${entry.memory.id}] ${summaryOf(entry.memory)} (${entry.scope} ${entry.memory.type})`,
          )
          .join("\n"),
    );
  }
  return parts.join("\n\n");
}

export function buildServer(cwd = process.cwd()): McpServer {
  const server = new McpServer({ name: "llm-memory", version: "0.1.0" });

  server.registerTool(
    "memory_recall",
    {
      title: "Recall memories",
      description:
        "Search Pratiyush's long-term memory (preferences, lessons, facts, procedures, personality notes, improvement suggestions) by keywords. " +
        "Call when past preferences, decisions, conventions, or lessons might be relevant to the task, " +
        "or when the user refers to something from a previous session. For temporal questions " +
        "('what did I learn last week') pass since/before with an empty query. Cheap: no LLM behind it.",
      inputSchema: {
        query: z.string().describe("Keywords to search for, e.g. 'package manager node'"),
        scope: z.enum(["global", "project", "both"]).default("both"),
        type: z.enum(MEMORY_TYPES).optional().describe("Restrict to one memory type"),
        limit: z.number().int().min(1).max(20).default(5),
        includeInactive: z.boolean().default(false).describe("Include superseded/invalidated memories"),
        since: z
          .string()
          .optional()
          .describe("Temporal filter YYYY-MM-DD: only memories created/confirmed on or after this date"),
        before: z
          .string()
          .optional()
          .describe("Temporal filter YYYY-MM-DD: only memories from before this date"),
        project: z
          .string()
          .optional()
          .describe(
            "Restrict to one project key (e.g. 'stock-finder'), or 'none' for personal/universal memories",
          ),
      },
    },
    guarded(
      "memory_recall",
      async ({ query, scope, type, limit, includeInactive, since, before, project }) => {
        const index = new KeywordIndex(loadAll(cwd));
        // widen the default depth for aggregation questions; an explicit limit wins
        const depth = limit === 5 ? adaptiveLimit(query, limit) : limit;
        const hits = index.search(query, {
          scope,
          type,
          limit: depth,
          includeInactive,
          since,
          before,
          project,
        });
        return text(formatHits(hits));
      },
    ),
  );

  server.registerTool(
    "memory_save",
    {
      title: "Save a memory",
      description:
        "Save a durable memory the user stated or clearly endorsed. Call when the user expresses a " +
        "standing preference, rule, or correction ('always X', 'never Y', 'remember that Z', 'from now on…'), " +
        "or asks you to remember something. Do NOT save one-off task details or secrets. " +
        "Near-duplicates reinforce the existing memory instead of creating a new one.",
      inputSchema: {
        content: z
          .string()
          .describe(
            "The memory: first sentence is a self-contained summary, optionally followed by evidence/details",
          ),
        type: z.enum(MEMORY_TYPES),
        scope: z
          .enum(["global", "project"])
          .describe("global = true of the user everywhere; project = this repo only"),
        tags: z.array(z.string()).max(8).default([]),
        importance: z.number().int().min(1).max(10).default(7),
        validUntil: z
          .string()
          .optional()
          .describe("Optional expiry YYYY-MM-DD for time-bound facts (versions, deadlines, workarounds)"),
        project: z
          .string()
          .optional()
          .describe(
            "Project key this belongs to. Omit to auto-derive from the current repo; pass '' for a personal/universal memory.",
          ),
      },
    },
    guarded("memory_save", async ({ content, type, scope, tags, importance, validUntil, project }) => {
      const [summary, ...rest] = content.trim().split("\n");
      // auto-tag with the current repo's project key unless explicitly overridden
      const resolvedProject = project === undefined ? projectKey(cwd) : project.trim() || null;
      const result = saveExplicit(
        {
          type,
          scope: scope as Scope,
          summary: (summary ?? "").trim(),
          detail: rest.join("\n").trim(),
          tags,
          importance,
          validUntil: validUntil ?? null,
          project: resolvedProject,
          source: "explicit",
        },
        cwd,
        undefined,
        "mcp",
      );
      const m = result.entry.memory;
      return text(
        result.action === "added"
          ? `Saved ${result.entry.scope} ${m.type} [${m.id}].`
          : `Matched existing [${m.id}] — reinforced instead of duplicating (now ×${m.confirmations}).`,
      );
    }),
  );

  server.registerTool(
    "memory_feedback",
    {
      title: "Give feedback on a memory",
      description:
        "Reinforce, contradict, or replace an existing memory by id. Call 'confirm' when a memory proved " +
        "correct/useful this session; 'contradict' when the user did the opposite of what it says; " +
        "'supersede' with replacement text when the user states a new preference that replaces it.",
      inputSchema: {
        id: z.string().describe("Memory id, e.g. from memory_recall results"),
        verdict: z.enum(["confirm", "contradict", "supersede"]),
        replacement: z
          .string()
          .optional()
          .describe("Required for supersede: the new memory text (first line = summary)"),
      },
    },
    guarded("memory_feedback", async ({ id, verdict, replacement }) => {
      const entry = getMemory(cwd, id);
      if (!entry) return text(`No memory with id [${id}]. Use memory_recall to find the right id.`);
      const m = entry.memory;
      if (verdict === "confirm") {
        confirmEntry(entry, cwd);
        logAndReindex("CONFIRM", entry, cwd, undefined, "mcp");
        return text(`Confirmed [${id}] (now ×${m.confirmations}).`);
      }
      if (verdict === "contradict") {
        contradictEntry(entry, cwd);
        logAndReindex("CONTRADICT", entry, cwd, undefined, "mcp");
        return text(
          m.invalidatedAt
            ? `Contradicted [${id}] — now invalidated (${m.contradictions} contradictions).`
            : `Contradicted [${id}] (${m.contradictions} so far${m.source === "explicit" ? "; explicit memories are flagged for review, never auto-invalidated" : ""}).`,
        );
      }
      if (!replacement?.trim()) return text("supersede requires `replacement` text.");
      const [summary, ...rest] = replacement.trim().split("\n");
      const created = supersedeEntry(
        entry,
        { summary: (summary ?? "").trim(), detail: rest.join("\n").trim() },
        cwd,
      );
      logAndReindex("SUPERSEDE", created, cwd, undefined, "mcp");
      return text(`Superseded [${id}] → new memory [${created.memory.id}].`);
    }),
  );

  server.registerTool(
    "memory_dogfood",
    {
      title: "File memory-system feedback",
      description:
        "File an improvement observation about the MEMORY SYSTEM ITSELF (not about the user). " +
        "Call when you notice the system misbehaving: recall returned wrong/no results for something " +
        "stored, duplicate memories exist, the index looks wrong or stale, extraction saved junk, or a " +
        "capability is clearly missing. These entries become the system's improvement backlog.",
      inputSchema: {
        title: z.string().max(200).describe("One-line description of the problem or idea"),
        detail: z.string().optional().describe("Evidence: what you tried, what you expected, what happened"),
      },
    },
    guarded("memory_dogfood", async ({ title, detail }) => {
      fileDogfood({ source: "mcp", title, detail });
      return text("Filed to the dogfood backlog. Review with `llm-memory dogfood`.");
    }),
  );

  server.registerTool(
    "memory_session_save",
    {
      title: "Save/update this session's note",
      description:
        "Capture or update the episodic note for the CURRENT Claude Code conversation (summary, learnings, " +
        "current state, next steps) with its `claude --resume` id — so the work can be picked up later. " +
        "Call when the user says 'save session', 'checkpoint', 'note where we are', or when wrapping up a " +
        "chunk of work. You generate the summary/learnings/next-steps from the conversation. This replaces " +
        "the old session skill; durable preferences/lessons still go to memory_save.",
      inputSchema: {
        title: z.string().max(90).describe("Short subject of this session (e.g. 'auth token refresh')"),
        summary: z.string().describe("What this session is about / did — a few sentences"),
        learnings: z
          .string()
          .optional()
          .describe("Durable lessons worth keeping (also consider memory_save for these)"),
        state: z.string().optional().describe("Current state: what's done, what's in flight"),
        nextSteps: z.string().optional().describe("What to do next when resuming"),
        status: z.enum(["in-progress", "done"]).default("in-progress"),
        sessionId: z.string().optional().describe("Override the session id; omit to auto-detect from cwd"),
      },
    },
    guarded(
      "memory_session_save",
      async ({ title, summary, learnings, state, nextSteps, status, sessionId }) => {
        const { saveSession, detectSessionId } = await import("./sessions.js");
        const id = sessionId ?? detectSessionId(cwd);
        if (!id) return text("Could not detect this conversation's session id. Pass sessionId explicitly.");
        const { file, created } = saveSession({
          sessionId: id,
          cwd,
          title,
          summary,
          learnings,
          state,
          nextSteps,
          status,
        });
        return text(`${created ? "Saved" : "Updated"} session note (${id.slice(0, 8)}): ${file}`);
      },
    ),
  );

  server.registerTool(
    "memory_session_resume",
    {
      title: "Resume a past session",
      description:
        "Find a past session's note and return its `claude --resume` command plus its summary/state/next-steps, " +
        "so you can continue where it left off. Call when the user says 'resume', 'where did we leave off', " +
        "'pick up where we left off', or names past work. Pass a query (project, topic, or id) to target one.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe("Project, topic, or session-id prefix; omit for the most recent open session"),
      },
    },
    guarded("memory_session_resume", async ({ query }) => {
      const { resolveResume } = await import("./sessions.js");
      const { record: r, matched, candidates } = resolveResume(query);
      if (!r) {
        if (query) {
          const list = candidates
            .map((c) => `- ${c.updated} ${c.project ? `[${c.project}] ` : ""}${c.title} — ${c.resume}`)
            .join("\n");
          return text(`No session matching "${query}". Closest recent sessions:\n${list || "(none)"}`);
        }
        return text("No session records yet.");
      }
      const note = query && !matched ? `(no exact match for "${query}"; most recent open session)\n\n` : "";
      return text(
        `${note}${r.title} (${r.status}${r.project ? ` · ${r.project}` : ""})\n\nResume: ${r.resume}\nFrom: ${r.cwd}\n\n` +
          [
            r.summary && `Summary\n${r.summary}`,
            r.state && `State\n${r.state}`,
            r.nextSteps && `Next\n${r.nextSteps}`,
          ]
            .filter(Boolean)
            .join("\n\n"),
      );
    }),
  );

  server.registerTool(
    "memory_session_list",
    {
      title: "List recent sessions",
      description:
        "List recent/open session notes (the resume board). Call when the user says 'list sessions' or wants to " +
        "see what's in flight.",
      inputSchema: { limit: z.number().int().min(1).max(50).default(15) },
    },
    guarded("memory_session_list", async ({ limit }) => {
      const { listSessionRecords } = await import("./sessions.js");
      const records = listSessionRecords().slice(0, limit);
      if (records.length === 0) return text("No session records yet.");
      return text(
        records
          .map(
            (r) =>
              `${r.updated} ${r.status === "in-progress" ? "●" : "○"} ${r.project ? `[${r.project}] ` : ""}${r.title} — ${r.resume}`,
          )
          .join("\n"),
      );
    }),
  );

  server.registerTool(
    "memory_attention",
    {
      title: "What needs the user's attention",
      description:
        "List the few things in the memory system that need a human decision: contradicted memories to keep " +
        "or drop, the system's own backlog, and stale open sessions. Call when the user asks 'what needs my " +
        "attention', 'anything for me to review', or when catching up.",
      inputSchema: {},
    },
    guarded("memory_attention", async () => {
      const { gatherAttention } = await import("./attention.js");
      const items = gatherAttention(cwd);
      if (items.length === 0) return text("Nothing needs attention — the system is running clean.");
      return text(
        items.map((i) => `• (${i.kind}) ${i.label}${i.action ? `\n    → ${i.action}` : ""}`).join("\n"),
      );
    }),
  );

  server.registerTool(
    "memory_sync",
    {
      title: "Sync memories from past sessions",
      description:
        "Backfill long-term memory from PAST Claude Code session transcripts that haven't been " +
        "processed yet (tracked by a watermark — each sync continues from the last one). Call when the " +
        "user asks to sync/backfill/catch up their memory. Runs in the background (~2 LLM calls per " +
        "transcript); results land in the store and can be checked with `llm-memory review`.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).default(10).describe("Max transcripts to process this run"),
        dryRun: z.boolean().default(false).describe("Only report what would be synced"),
      },
    },
    guarded("memory_sync", async ({ limit, dryRun }) => {
      const { findSyncCandidates, readSyncState } = await import("./sync.js");
      const pending = findSyncCandidates(readSyncState()).length;
      if (pending === 0) return text("Nothing to sync — all past sessions are already processed.");
      if (dryRun)
        return text(`${pending} unprocessed transcript(s); would sync ${Math.min(limit, pending)} now.`);

      const { spawn } = await import("node:child_process");
      const { default: fs } = await import("node:fs");
      const path = await import("node:path");
      const { fileURLToPath } = await import("node:url");
      const cliPath = fileURLToPath(new URL("./index.js", import.meta.url));
      fs.mkdirSync(globalStoreDir(), { recursive: true });
      const logFd = fs.openSync(path.join(globalStoreDir(), "extract.log"), "a");
      fs.writeSync(logFd, `\n[${new Date().toISOString()}] memory_sync limit=${limit}\n`);
      const child = spawn(process.execPath, [cliPath, "sync", "--limit", String(limit)], {
        detached: true,
        stdio: ["ignore", logFd, logFd],
        env: process.env,
      });
      child.unref();
      fs.closeSync(logFd);
      return text(
        `Syncing up to ${Math.min(limit, pending)} of ${pending} unprocessed transcript(s) in the background ` +
          `(~2 LLM calls each). Progress: ~/.memory/extract.log; results: llm-memory review.`,
      );
    }),
  );

  server.registerTool(
    "memory_index",
    {
      title: "Show memory index",
      description:
        "Return the always-loaded tier-1 memory index (the promoted, budgeted overview of all active " +
        "memories). Use to get a bird's-eye view; use memory_recall to dig into specifics.",
      inputSchema: {
        scope: z.enum(["global", "project", "both"]).default("both"),
      },
    },
    guarded("memory_index", async ({ scope }) => {
      rebuildAllIndexes(cwd);
      const parts: string[] = [];
      if (scope !== "project") {
        const idx = readIndex(globalStoreDir());
        if (idx) parts.push(idx.trim());
      }
      if (scope !== "global") {
        const idx = readIndex(projectStoreDir(cwd));
        if (idx) parts.push(idx.trim());
      }
      return text(parts.length ? parts.join("\n\n") : "No memories stored yet.");
    }),
  );

  return server;
}

export async function serve(): Promise<void> {
  const server = buildServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write("llm-memory MCP server on stdio\n");
}
