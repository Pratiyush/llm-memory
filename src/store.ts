import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isIndexEligible,
  MEMORY_TYPES,
  type Memory,
  type MemoryType,
  parseMemory,
  recencyFactor,
  type Scope,
  serializeMemory,
  summaryOf,
} from "./memory.js";

export interface StoreEntry {
  memory: Memory;
  scope: Scope;
  filePath: string;
}

export interface StoreConfig {
  model: string;
  llm: "cli" | "sdk";
  indexBudgetLines: number;
}

const DEFAULT_CONFIG: StoreConfig = {
  model: "claude-opus-4-8",
  llm: "cli",
  indexBudgetLines: 200,
};

/** Default global store: <home>/.memory — works on macOS, Linux, and Windows. */
export function defaultStoreDir(): string {
  return path.join(os.homedir(), ".memory");
}

/** Pre-v0.6 store location, still honored until `llm-memory install` migrates it. */
export function legacyStoreDir(): string {
  return path.join(os.homedir(), ".llm-memory");
}

/**
 * The global store, resolved in order: LLM_MEMORY_HOME override → ~/.memory →
 * legacy ~/.llm-memory (when it exists and ~/.memory doesn't yet — so an
 * un-migrated install keeps working) → ~/.memory.
 */
export function globalStoreDir(): string {
  if (process.env.LLM_MEMORY_HOME) return process.env.LLM_MEMORY_HOME;
  const modern = defaultStoreDir();
  if (fs.existsSync(modern)) return modern;
  const legacy = legacyStoreDir();
  if (fs.existsSync(legacy)) return legacy;
  return modern;
}

/**
 * Resolve the project store for a cwd: nearest ancestor with an existing
 * .llm-memory/, else the git root, else the cwd itself. The global store
 * (default ~/.llm-memory AND any LLM_MEMORY_HOME override) is never a
 * project store: the walk-up must not latch onto it when cwd is under $HOME,
 * and the resolved path must not collide with it. Returns null on collision.
 */
export function projectStoreDir(cwd: string): string | null {
  const global = path.resolve(globalStoreDir());
  const defaultGlobal = path.resolve(path.join(os.homedir(), ".llm-memory"));
  let existing: string | null = null;
  let gitRoot: string | null = null;
  let dir = path.resolve(cwd);
  while (true) {
    const candidate = path.resolve(path.join(dir, ".llm-memory"));
    if (!existing && candidate !== global && candidate !== defaultGlobal && fs.existsSync(candidate)) {
      existing = dir;
    }
    if (!gitRoot && fs.existsSync(path.join(dir, ".git"))) gitRoot = dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const root = existing ?? gitRoot ?? path.resolve(cwd);
  const store = path.resolve(path.join(root, ".llm-memory"));
  if (store === global || store === defaultGlobal) return null;
  return store;
}

/** Store directory for a scope; null when the project store cannot be resolved. */
export function storeDirFor(scope: Scope, cwd: string): string | null {
  return scope === "global" ? globalStoreDir() : projectStoreDir(cwd);
}

/**
 * Stable project key for a cwd: the git-root (or nearest package/project) folder
 * name, kebab-cased (e.g. /Users/x/Github/Stock-Finder → "stock-finder"). Used
 * to tag and group memories by project. Returns null when cwd is the home dir
 * or has no meaningful project root (personal/global context).
 */
export function projectKey(cwd: string): string | null {
  let dir = path.resolve(cwd);
  const home = path.resolve(os.homedir());
  if (dir === home) return null;
  let root: string | null = null;
  while (true) {
    if (fs.existsSync(path.join(dir, ".git")) || fs.existsSync(path.join(dir, "package.json"))) {
      root = dir;
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir || parent === home) break;
    dir = parent;
  }
  const base = path.basename(root ?? path.resolve(cwd));
  if (!base || base === path.basename(home)) return null;
  return (
    base
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || null
  );
}

/** Read ~/.llm-memory/config.json merged over defaults; missing/corrupt → defaults. */
export function loadConfig(): StoreConfig {
  const file = path.join(globalStoreDir(), "config.json");
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return { ...DEFAULT_CONFIG, ...raw };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function memoriesDir(storeDir: string): string {
  return path.join(storeDir, "memories");
}

/** Load every memory in one store; unparseable files are skipped with a warning. */
export function listMemories(storeDir: string, scope: Scope): StoreEntry[] {
  const entries: StoreEntry[] = [];
  for (const type of MEMORY_TYPES) {
    const dir = path.join(memoriesDir(storeDir), type);
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".md"));
    } catch {
      continue;
    }
    for (const file of files) {
      const filePath = path.join(dir, file);
      try {
        const memory = parseMemory(fs.readFileSync(filePath, "utf8"), file.replace(/\.md$/, ""));
        memory.type = type; // directory is authoritative for type
        entries.push({ memory, scope, filePath });
      } catch (err) {
        process.stderr.write(`llm-memory: skipping unparseable ${filePath}: ${err}\n`);
      }
    }
  }
  return entries;
}

/** Load both tiers: all global memories plus the project store for this cwd. */
export function loadAll(cwd: string): StoreEntry[] {
  const entries = listMemories(globalStoreDir(), "global");
  const project = projectStoreDir(cwd);
  if (project) entries.push(...listMemories(project, "project"));
  return entries;
}

/** Find one memory by id across both stores. */
export function getMemory(cwd: string, id: string): StoreEntry | undefined {
  return loadAll(cwd).find((e) => e.memory.id === id);
}

/** Write a memory file (memories/<type>/<id>.md), creating dirs as needed. */
export function writeMemory(storeDir: string, memory: Memory): string {
  const dir = path.join(memoriesDir(storeDir), memory.type);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${memory.id}.md`);
  fs.writeFileSync(filePath, serializeMemory(memory));
  return filePath;
}

/** Allocate an id that doesn't collide with any existing memory in either store. */
export function uniqueId(desired: string, taken: Set<string>): string {
  if (!taken.has(desired)) return desired;
  for (let i = 2; ; i++) {
    const candidate = `${desired}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Create a new memory in a store, de-colliding its id against both stores. */
export function addMemory(storeDir: string, scope: Scope, memory: Memory, cwd: string): StoreEntry {
  const taken = new Set(loadAll(cwd).map((e) => e.memory.id));
  memory.id = uniqueId(memory.id, taken);
  const filePath = writeMemory(storeDir, memory);
  return { memory, scope, filePath };
}

/** Persist changes to an already-loaded entry (handles type moves). */
export function saveEntry(entry: StoreEntry): void {
  const storeDir = path.resolve(entry.filePath, "..", "..", "..");
  const expected = path.join(memoriesDir(storeDir), entry.memory.type, `${entry.memory.id}.md`);
  if (path.resolve(expected) !== path.resolve(entry.filePath)) {
    fs.mkdirSync(path.dirname(expected), { recursive: true });
    fs.rmSync(entry.filePath, { force: true });
    entry.filePath = expected;
  }
  fs.writeFileSync(entry.filePath, serializeMemory(entry.memory));
}

const TYPE_HEADINGS: Record<MemoryType, string> = {
  preference: "Preferences",
  lesson: "Lessons",
  fact: "Facts",
  procedure: "Procedures",
  personality: "Personality",
  improvement: "Improvement Suggestions",
  reference: "Reference",
};

/**
 * Rebuild <store>/index.md — the always-injected tier-1 view. Files are the
 * source of truth; this is derived and budgeted.
 */
export function rebuildIndex(storeDir: string, scope: Scope, budgetLines?: number): string {
  const budget = budgetLines ?? loadConfig().indexBudgetLines;
  const now = new Date();
  const eligible = listMemories(storeDir, scope)
    .filter((e) => isIndexEligible(e.memory, now))
    .sort(
      (a, b) =>
        b.memory.importance * recencyFactor(b.memory, now) -
        a.memory.importance * recencyFactor(a.memory, now),
    );

  const kept = eligible.slice(0, Math.max(1, budget - 12)); // leave room for headings
  const omitted = eligible.length - kept.length;

  const lines: string[] = [
    "<!-- Generated by llm-memory. Do not edit: edit files under memories/ instead. -->",
    `# Memory Index (${scope})`,
    "",
  ];
  for (const type of MEMORY_TYPES) {
    const group = kept.filter((e) => e.memory.type === type);
    if (group.length === 0) continue;
    lines.push(`## ${TYPE_HEADINGS[type]}`);
    for (const { memory } of group) {
      // [[wikilink]] ids: clickable when the store is opened as an Obsidian vault
      lines.push(`- [[${memory.id}]] ${summaryOf(memory)} (i${memory.importance} ×${memory.confirmations})`);
    }
    lines.push("");
  }
  if (omitted > 0) lines.push(`+${omitted} more memories not shown — use memory_recall.`);

  const text = lines.join("\n").trimEnd() + "\n";
  fs.mkdirSync(storeDir, { recursive: true });
  fs.writeFileSync(path.join(storeDir, "index.md"), text);
  return text;
}

/** Read a store's generated index.md, or null when absent. */
export function readIndex(storeDir: string | null): string | null {
  if (!storeDir) return null;
  try {
    return fs.readFileSync(path.join(storeDir, "index.md"), "utf8");
  } catch {
    return null;
  }
}

/** Regenerate index.md for every store that has memories (derived data, cheap). */
export function rebuildAllIndexes(cwd: string): void {
  const budget = loadConfig().indexBudgetLines;
  if (fs.existsSync(memoriesDir(globalStoreDir()))) {
    rebuildIndex(globalStoreDir(), "global", budget);
  }
  const project = projectStoreDir(cwd);
  if (project && fs.existsSync(memoriesDir(project))) {
    rebuildIndex(project, "project", budget);
  }
}

/** Count of active (non-superseded, non-invalidated) memories across both stores. */
export function activeCount(cwd: string): number {
  return loadAll(cwd).filter((e) => e.memory.supersededBy === null && e.memory.invalidatedAt === null).length;
}
