import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { MEMORY_TYPES, Scope, isActive, summaryOf } from "./memory.js";
import { Hit, KeywordIndex } from "./recall.js";
import { confirmEntry, contradictEntry, logAndReindex, saveExplicit, supersedeEntry } from "./ops.js";
import {
  getMemory,
  globalStoreDir,
  loadAll,
  projectStoreDir,
  readIndex,
  rebuildAllIndexes,
} from "./store.js";

const FULL_BODY_HITS = 3;

function text(s: string) {
  return { content: [{ type: "text" as const, text: s }] };
}

export function formatHits(hits: Hit[]): string {
  if (hits.length === 0) {
    return "No matching memories. Try broader keywords, or memory_index for the full overview.";
  }
  const parts: string[] = [];
  hits.slice(0, FULL_BODY_HITS).forEach(({ entry }, i) => {
    const m = entry.memory;
    const status = isActive(m) ? "" : m.supersededBy ? ` superseded-by:${m.supersededBy}` : " invalidated";
    parts.push(
      `${i + 1}. [${m.id}] (${entry.scope} ${m.type}, ${m.source}, i${m.importance} ×${m.confirmations}, last ${m.lastConfirmed}${status})\n${m.body.trim()}`
    );
  });
  const rest = hits.slice(FULL_BODY_HITS);
  if (rest.length > 0) {
    parts.push(
      "More matches:\n" +
        rest
          .map(({ entry }) => `- [${entry.memory.id}] ${summaryOf(entry.memory)} (${entry.scope} ${entry.memory.type})`)
          .join("\n")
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
        "Search Pratiyush's long-term memory (preferences, lessons, facts, procedures) by keywords. " +
        "Call when past preferences, decisions, conventions, or lessons might be relevant to the task, " +
        "or when the user refers to something from a previous session. Cheap: no LLM behind it.",
      inputSchema: {
        query: z.string().describe("Keywords to search for, e.g. 'package manager node'"),
        scope: z.enum(["global", "project", "both"]).default("both"),
        type: z.enum(MEMORY_TYPES).optional().describe("Restrict to one memory type"),
        limit: z.number().int().min(1).max(20).default(5),
        includeInactive: z.boolean().default(false).describe("Include superseded/invalidated memories"),
      },
    },
    async ({ query, scope, type, limit, includeInactive }) => {
      const index = new KeywordIndex(loadAll(cwd));
      const hits = index.search(query, { scope, type, limit, includeInactive });
      return text(formatHits(hits));
    }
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
        content: z.string().describe("The memory: first sentence is a self-contained summary, optionally followed by evidence/details"),
        type: z.enum(MEMORY_TYPES),
        scope: z.enum(["global", "project"]).describe("global = true of the user everywhere; project = this repo only"),
        tags: z.array(z.string()).max(8).default([]),
        importance: z.number().int().min(1).max(10).default(7),
      },
    },
    async ({ content, type, scope, tags, importance }) => {
      const [summary, ...rest] = content.trim().split("\n");
      const result = saveExplicit(
        { type, scope: scope as Scope, summary: (summary ?? "").trim(), detail: rest.join("\n").trim(), tags, importance, source: "explicit" },
        cwd
      );
      const m = result.entry.memory;
      return text(
        result.action === "added"
          ? `Saved ${result.entry.scope} ${m.type} [${m.id}].`
          : `Matched existing [${m.id}] — reinforced instead of duplicating (now ×${m.confirmations}).`
      );
    }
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
    async ({ id, verdict, replacement }) => {
      const entry = getMemory(cwd, id);
      if (!entry) return text(`No memory with id [${id}]. Use memory_recall to find the right id.`);
      const m = entry.memory;
      if (verdict === "confirm") {
        confirmEntry(entry, cwd);
        logAndReindex("CONFIRM", entry, cwd);
        return text(`Confirmed [${id}] (now ×${m.confirmations}).`);
      }
      if (verdict === "contradict") {
        contradictEntry(entry, cwd);
        logAndReindex("CONTRADICT", entry, cwd);
        return text(
          m.invalidatedAt
            ? `Contradicted [${id}] — now invalidated (${m.contradictions} contradictions).`
            : `Contradicted [${id}] (${m.contradictions} so far${m.source === "explicit" ? "; explicit memories are flagged for review, never auto-invalidated" : ""}).`
        );
      }
      if (!replacement?.trim()) return text("supersede requires `replacement` text.");
      const [summary, ...rest] = replacement.trim().split("\n");
      const created = supersedeEntry(entry, { summary: (summary ?? "").trim(), detail: rest.join("\n").trim() }, cwd);
      logAndReindex("SUPERSEDE", created, cwd);
      return text(`Superseded [${id}] → new memory [${created.memory.id}].`);
    }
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
    async ({ scope }) => {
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
    }
  );

  return server;
}

export async function serve(): Promise<void> {
  const server = buildServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write("llm-memory MCP server on stdio\n");
}
