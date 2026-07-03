import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface HookCommand {
  type: "command";
  command: string;
  timeout?: number;
}
interface HookMatcherEntry {
  matcher?: string;
  hooks: HookCommand[];
}

/**
 * Idempotently wire llm-memory into Claude Code:
 * 1. merge SessionStart/SessionEnd hooks into ~/.claude/settings.json
 *    (preserving existing hooks — settings are merged, never replaced)
 * 2. register the MCP server at user scope via `claude mcp add`
 */
export async function runInstall(): Promise<void> {
  const distIndex = fileURLToPath(new URL("./index.js", import.meta.url));
  if (!distIndex.includes(`${path.sep}dist${path.sep}`)) {
    throw new Error(`install must run from the built package (node dist/index.js install), got ${distIndex}`);
  }

  const settingsPath = path.join(os.homedir(), ".claude", "settings.json");
  let settings: Record<string, unknown> = {};
  if (fs.existsSync(settingsPath)) {
    settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    fs.copyFileSync(settingsPath, `${settingsPath}.bak`);
    console.log(`Backed up settings to ${settingsPath}.bak`);
  }

  const hooks = (settings.hooks ?? {}) as Record<string, HookMatcherEntry[]>;
  settings.hooks = hooks;

  const wanted: Array<[string, HookCommand]> = [
    ["SessionEnd", { type: "command", command: `node ${distIndex} hook session-end`, timeout: 30 }],
    ["SessionStart", { type: "command", command: `node ${distIndex} hook session-start` }],
  ];

  let changed = false;
  for (const [event, hook] of wanted) {
    hooks[event] ??= [];
    const entries = hooks[event];
    const present = entries.some((e) =>
      e.hooks?.some((h) => h.command?.includes("llm-memory") || h.command === hook.command),
    );
    if (present) {
      console.log(`${event} hook already present — skipping.`);
      continue;
    }
    entries.push({ hooks: [hook] });
    changed = true;
    console.log(`Added ${event} hook.`);
  }

  if (changed) {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
    console.log(`Updated ${settingsPath}`);
  }

  // MCP registration (user scope so it's available in every project)
  try {
    execFileSync("claude", ["mcp", "get", "llm-memory"], { stdio: "pipe" });
    console.log("MCP server llm-memory already registered — skipping.");
  } catch {
    try {
      execFileSync(
        "claude",
        ["mcp", "add", "--scope", "user", "llm-memory", "--", "node", distIndex, "serve"],
        {
          stdio: "inherit",
        },
      );
      console.log("Registered MCP server llm-memory (user scope).");
    } catch (err) {
      console.log(`Could not register MCP server automatically (${err}). Run manually:`);
      console.log(`  claude mcp add --scope user llm-memory -- node ${distIndex} serve`);
    }
  }

  console.log("\nDone. New sessions will inject the memory index and extract memories on exit.");
}
