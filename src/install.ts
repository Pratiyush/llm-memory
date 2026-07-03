import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { defaultStoreDir, legacyStoreDir } from "./store.js";

interface HookCommand {
  type: "command";
  command: string;
  timeout?: number;
}
interface HookMatcherEntry {
  matcher?: string;
  hooks: HookCommand[];
}
type Settings = Record<string, unknown> & { hooks?: Record<string, HookMatcherEntry[]> };

function settingsPath(): string {
  return path.join(os.homedir(), ".claude", "settings.json");
}

function readSettings(): Settings {
  try {
    return JSON.parse(fs.readFileSync(settingsPath(), "utf8"));
  } catch {
    return {};
  }
}

function writeSettings(settings: Settings, backup: boolean): void {
  const file = settingsPath();
  if (backup && fs.existsSync(file)) {
    fs.copyFileSync(file, `${file}.bak`);
    console.log(`Backed up settings to ${file}.bak`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
}

function isOurs(h: HookCommand): boolean {
  return typeof h.command === "string" && h.command.includes("llm-memory");
}

/** Move a pre-v0.6 ~/.llm-memory store to ~/.memory (skipped when either side disagrees). */
function migrateLegacyStore(): void {
  if (process.env.LLM_MEMORY_HOME) return;
  const legacy = legacyStoreDir();
  const modern = defaultStoreDir();
  if (!fs.existsSync(legacy)) return;
  if (fs.existsSync(modern)) {
    console.log(`Both ${legacy} and ${modern} exist — not migrating automatically; merge manually.`);
    return;
  }
  fs.renameSync(legacy, modern);
  console.log(`Migrated memory store: ${legacy} → ${modern}`);
}

/**
 * Idempotent install/update:
 * 1. migrate a legacy store to ~/.memory
 * 2. merge SessionStart/SessionEnd hooks into ~/.claude/settings.json —
 *    stale llm-memory entries (old paths) are REPLACED, others untouched
 * 3. (re-)register the MCP server at user scope so the path is current
 */
export async function runInstall(): Promise<void> {
  const distIndex = fileURLToPath(new URL("./index.js", import.meta.url));
  if (!distIndex.includes(`${path.sep}dist${path.sep}`)) {
    throw new Error(`install must run from the built package (node dist/index.js install), got ${distIndex}`);
  }

  migrateLegacyStore();

  const settings = readSettings();
  const hooks = (settings.hooks ??= {});
  const wanted: Array<[string, HookCommand]> = [
    ["SessionEnd", { type: "command", command: `node ${distIndex} hook session-end`, timeout: 30 }],
    ["SessionStart", { type: "command", command: `node ${distIndex} hook session-start` }],
    // checkpoint before compaction: long sessions bank their learnings early
    ["PreCompact", { type: "command", command: `node ${distIndex} hook pre-compact`, timeout: 30 }],
  ];

  let changed = false;
  for (const [event, hook] of wanted) {
    hooks[event] ??= [];
    const entries = hooks[event];
    const ours = entries.filter((e) => e.hooks?.some(isOurs));
    if (ours.length === 1 && ours[0]!.hooks.length === 1 && ours[0]!.hooks[0]!.command === hook.command) {
      console.log(`${event} hook up to date.`);
      continue;
    }
    // drop any stale llm-memory entries (old install paths), keep foreign hooks
    hooks[event] = entries.filter((e) => !e.hooks?.some(isOurs));
    hooks[event].push({ hooks: [hook] });
    changed = true;
    console.log(`${ours.length ? "Updated" : "Added"} ${event} hook.`);
  }
  if (changed) {
    writeSettings(settings, true);
    console.log(`Updated ${settingsPath()}`);
  }

  // MCP registration: remove-then-add so a moved dist path gets refreshed
  try {
    execFileSync("claude", ["mcp", "get", "llm-memory"], { stdio: "pipe" });
    try {
      execFileSync("claude", ["mcp", "remove", "--scope", "user", "llm-memory"], { stdio: "pipe" });
    } catch {
      // may be registered at a different scope; add will surface it
    }
  } catch {
    // not registered yet
  }
  try {
    execFileSync(
      "claude",
      ["mcp", "add", "--scope", "user", "llm-memory", "--", "node", distIndex, "serve"],
      {
        stdio: "pipe",
      },
    );
    console.log("Registered MCP server llm-memory (user scope).");
  } catch (err) {
    console.log(`Could not register MCP server automatically (${err}). Run manually:`);
    console.log(`  claude mcp add --scope user llm-memory -- node ${distIndex} serve`);
  }

  console.log("\nDone. New sessions inject the memory index and extract memories on exit.");
}

/**
 * `llm-memory uninstall [--purge]` — remove hooks + MCP registration.
 * Memory data in ~/.memory is KEPT unless --purge is passed.
 */
export async function runUninstall(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { purge: { type: "boolean", default: false } } });

  const settings = readSettings();
  let changed = false;
  if (settings.hooks) {
    for (const event of Object.keys(settings.hooks)) {
      const before = settings.hooks[event]?.length ?? 0;
      settings.hooks[event] = (settings.hooks[event] ?? []).filter((e) => !e.hooks?.some(isOurs));
      if ((settings.hooks[event]?.length ?? 0) !== before) {
        changed = true;
        console.log(`Removed ${event} hook.`);
      }
      if (settings.hooks[event]?.length === 0) delete settings.hooks[event];
    }
    if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  }
  if (changed) writeSettings(settings, true);
  else console.log("No llm-memory hooks found in settings.");

  try {
    execFileSync("claude", ["mcp", "remove", "--scope", "user", "llm-memory"], { stdio: "pipe" });
    console.log("Removed MCP server registration.");
  } catch {
    console.log("MCP server was not registered (or needs manual removal: claude mcp remove llm-memory).");
  }

  const store = process.env.LLM_MEMORY_HOME || defaultStoreDir();
  const legacy = legacyStoreDir();
  if (values.purge) {
    for (const dir of [store, legacy]) {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
        console.log(`Deleted ${dir}`);
      }
    }
  } else {
    console.log(`Memory data kept at ${fs.existsSync(store) ? store : legacy} (use --purge to delete).`);
  }
  console.log("Uninstalled.");
}
