import { spawn } from "node:child_process";
import { loadConfig } from "./store.js";

const TIMEOUT_MS = 240_000;

/**
 * Run one text-in/text-out LLM call. Default backend is `claude -p` (already
 * authenticated on this machine, zero key setup); set LLM_MEMORY_LLM=sdk (or
 * config.llm="sdk") plus ANTHROPIC_API_KEY to use the Anthropic SDK instead.
 */
export async function runLLM(prompt: string): Promise<string> {
  const config = loadConfig();
  const backend = process.env.LLM_MEMORY_LLM || config.llm;
  return backend === "sdk" ? runSdk(prompt, config.model) : runClaudeCli(prompt, config.model);
}

async function runClaudeCli(prompt: string, model: string): Promise<string> {
  const args = [
    "-p",
    "--model", model,
    "--output-format", "json",
    "--tools", "",
    "--strict-mcp-config",
    "--mcp-config", '{"mcpServers":{}}',
    "--no-session-persistence",
  ];
  const stdout = await run("claude", args, prompt, {
    ...process.env,
    // Guard: headless runs fire this user's hooks too; ours exit on this flag.
    LLM_MEMORY_NO_HOOK: "1",
  });
  try {
    // --output-format json emits either a single result object (older CLIs)
    // or an array of events whose last "result" element carries the reply.
    const parsed = JSON.parse(stdout);
    const wrapper = Array.isArray(parsed)
      ? parsed.findLast((e) => e?.type === "result")
      : parsed;
    if (!wrapper) throw new Error("no result event in output");
    if (wrapper.is_error || (wrapper.subtype && wrapper.subtype !== "success")) {
      throw new Error(`claude -p returned ${wrapper.subtype ?? "error"}`);
    }
    if (typeof wrapper.result !== "string") throw new Error("no result field");
    return wrapper.result;
  } catch (err) {
    throw new Error(`claude -p output was not the expected JSON wrapper: ${err}`);
  }
}

async function runSdk(prompt: string, model: string): Promise<string> {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error("LLM_MEMORY_LLM=sdk requires ANTHROPIC_API_KEY");
  }
  // Lazy import via variable specifier: @anthropic-ai/sdk is optional and not
  // in package.json — only needed if the user opts into the sdk backend.
  const specifier = "@anthropic-ai/sdk";
  const { default: Anthropic } = await import(specifier).catch(() => {
    throw new Error("install @anthropic-ai/sdk to use the sdk backend: pnpm add @anthropic-ai/sdk");
  });
  const client = new Anthropic();
  const stream = client.messages.stream({
    model,
    max_tokens: 8192,
    messages: [{ role: "user", content: prompt }],
  });
  const message = await stream.finalMessage();
  return (message.content as Array<{ type: string; text?: string }>)
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
}

function run(cmd: string, args: string[], input: string, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${cmd} timed out after ${TIMEOUT_MS / 1000}s`));
    }, TIMEOUT_MS);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`${cmd} exited ${code}: ${stderr.slice(0, 500)}`));
    });
    child.stdin.write(input);
    child.stdin.end();
  });
}

/** Extract the first JSON array from an LLM reply (handles ```json fences and prose). */
export function parseJsonArray(reply: string): unknown[] {
  const fenced = reply.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidates = [fenced?.[1], reply];
  for (const c of candidates) {
    if (!c) continue;
    const start = c.indexOf("[");
    const end = c.lastIndexOf("]");
    if (start === -1 || end <= start) continue;
    try {
      const parsed = JSON.parse(c.slice(start, end + 1));
      if (Array.isArray(parsed)) return parsed;
    } catch {
      continue;
    }
  }
  throw new Error(`LLM reply did not contain a JSON array: ${reply.slice(0, 300)}`);
}
