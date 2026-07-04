import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { readDogfood } from "./dogfood.js";
import { isActive, MEMORY_TYPES, type MemoryType, summaryOf } from "./memory.js";
import { listSessionRecords } from "./sessions.js";
import { globalStoreDir, loadAll, type StoreEntry } from "./store.js";

/**
 * Dependency-free markdown → HTML for the subset memory bodies actually use:
 * paragraphs, headings, bold/italic/inline code, fenced code, lists, links,
 * and [[wikilinks]] (rendered as in-page anchors). Everything is HTML-escaped
 * first — memory content is untrusted input.
 */
export function mdToHtml(md: string): string {
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  const inline = (s: string) =>
    esc(s)
      .replace(/\[\[([^\]|]+)\]\]/g, '<a class="wiki" href="#m-$1">$1</a>')
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|\W)\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
      .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" rel="noopener">$1</a>');

  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let list = false;
  let code = false;
  let para: string[] = [];

  const flushPara = () => {
    if (para.length) {
      out.push(`<p>${para.map(inline).join("<br>")}</p>`);
      para = [];
    }
  };
  const closeList = () => {
    if (list) {
      out.push("</ul>");
      list = false;
    }
  };

  for (const line of lines) {
    if (line.startsWith("```")) {
      flushPara();
      closeList();
      out.push(code ? "</code></pre>" : "<pre><code>");
      code = !code;
      continue;
    }
    if (code) {
      out.push(esc(line));
      continue;
    }
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      flushPara();
      closeList();
      const level = heading[1]!.length + 1; // page owns h1
      out.push(`<h${level}>${inline(heading[2]!)}</h${level}>`);
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      flushPara();
      if (!list) {
        out.push("<ul>");
        list = true;
      }
      out.push(`<li>${inline(line.replace(/^\s*[-*]\s+/, ""))}</li>`);
      continue;
    }
    if (line.trim() === "") {
      flushPara();
      closeList();
      continue;
    }
    para.push(line);
  }
  flushPara();
  closeList();
  if (code) out.push("</code></pre>");
  return out.join("\n");
}

const CSS = `
:root{--bg:#f6f7f9;--panel:#ffffff;--card:#ffffff;--text:#1c2333;--dim:#5b6577;--accent:#3d6ae0;--green:#188045;--red:#c4314b;--amber:#b45309;--border:#e3e7ef;--code:#eef1f6;--oncolor:#ffffff;--shadow:0 1px 3px rgba(16,24,40,.07)}
[data-theme=dark]{--bg:#0f1117;--panel:#171a23;--card:#1d2130;--text:#e6e9f0;--dim:#9aa3b5;--accent:#7aa2f7;--green:#9ece6a;--red:#f7768e;--amber:#e0af68;--border:#2a2f42;--code:#11141d;--oncolor:#0b0e14;--shadow:none}
*{box-sizing:border-box;margin:0}
body{background:var(--bg);color:var(--text);font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;padding:0 0 4rem}
header{padding:2.2rem 2rem 1.2rem;max-width:1080px;margin:0 auto;display:flex;justify-content:space-between;align-items:flex-start;gap:1rem}
h1{font-size:1.6rem;letter-spacing:-.02em}
h1 .dot{color:var(--accent)}
.sub{color:var(--dim);margin-top:.3rem;font-size:.92rem}
#theme{background:var(--panel);border:1px solid var(--border);border-radius:999px;padding:.4rem .9rem;font:inherit;font-size:.85rem;color:var(--dim);cursor:pointer;box-shadow:var(--shadow);flex-shrink:0}
#theme:hover{color:var(--text)}
nav{display:flex;gap:.4rem;flex-wrap:wrap;padding:0 2rem;max-width:1080px;margin:1rem auto 0}
nav button{background:var(--panel);color:var(--dim);border:1px solid var(--border);border-radius:999px;padding:.42rem 1rem;font:inherit;font-size:.88rem;cursor:pointer;box-shadow:var(--shadow)}
nav button:hover{color:var(--text)}
nav button.on{background:var(--accent);border-color:var(--accent);color:var(--oncolor);font-weight:600}
nav button .n{opacity:.7;font-size:.8em;margin-left:.35em}
main{max-width:1080px;margin:1.2rem auto;padding:0 2rem}
section{display:none}section.on{display:block}
.card{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:1rem 1.2rem;margin-bottom:.9rem;box-shadow:var(--shadow)}
.card h3{font-size:1rem;margin-bottom:.35rem}
.card .meta{color:var(--dim);font-size:.78rem;display:flex;gap:.7rem;flex-wrap:wrap;margin-bottom:.5rem}
.badge{border:1px solid var(--border);border-radius:6px;padding:.05rem .45rem}
.badge.explicit{color:var(--green);border-color:var(--green)}
.badge.inferred{color:var(--amber);border-color:var(--amber)}
.badge.dead{color:var(--red);border-color:var(--red)}
.badge.scope{color:var(--accent);border-color:var(--accent)}
.badge.project{color:var(--accent);border-color:var(--accent);font-weight:600}
.proj{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:1rem 1.2rem;margin-bottom:.9rem;box-shadow:var(--shadow)}
.proj h3{font-size:1.05rem;margin-bottom:.3rem}
.proj .counts{color:var(--dim);font-size:.8rem}
.tag{color:var(--dim);font-size:.78rem;margin-right:.5rem}
.body{color:var(--text)}
.body p{margin:.4rem 0}
.body code,pre code{background:var(--code);border:1px solid var(--border);border-radius:5px;padding:.05rem .35rem;font-size:.85em}
pre{background:var(--code);border:1px solid var(--border);border-radius:8px;padding:.8rem;overflow-x:auto;margin:.5rem 0}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:.8rem;margin-bottom:1rem}
.stat{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:1rem;text-align:center;box-shadow:var(--shadow)}
.stat b{display:block;font-size:1.6rem;color:var(--accent)}
.stat span{color:var(--dim);font-size:.8rem}
.empty{color:var(--dim);padding:2rem;text-align:center}
footer{max-width:1080px;margin:2rem auto 0;padding:0 2rem;color:var(--dim);font-size:.8rem}
`;

function memoryCard(entry: StoreEntry): string {
  const m = entry.memory;
  const dead = !isActive(m);
  const badges = [
    m.project ? `<span class="badge project">▪ ${m.project}</span>` : "",
    `<span class="badge ${m.source}">${m.source}</span>`,
    dead
      ? `<span class="badge dead">${m.supersededBy ? "superseded" : m.invalidatedAt ? "invalidated" : "expired"}</span>`
      : "",
    `<span>i${m.importance}</span>`,
    `<span>×${m.confirmations}</span>`,
    m.contradictions > 0 ? `<span class="badge dead">⚑ ${m.contradictions}</span>` : "",
    `<span>${m.created}${m.lastConfirmed !== m.created ? ` → ${m.lastConfirmed}` : ""}</span>`,
    m.validUntil ? `<span>expires ${m.validUntil}</span>` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const tags = m.tags.map((t) => `<span class="tag">#${t}</span>`).join("");
  return `<div class="card" id="m-${m.id}">
<h3>${mdToHtml(summaryOf(m)).replace(/^<p>|<\/p>$/g, "")}</h3>
<div class="meta">${badges}</div>
<div class="body">${mdToHtml(m.body.split("\n").slice(1).join("\n").trim())}</div>
<div>${tags}</div>
</div>`;
}

/** Group entries by project key (unassigned excluded), most-populated first. */
function groupProjects(entries: StoreEntry[]): Array<{ key: string; items: StoreEntry[] }> {
  const map = new Map<string, StoreEntry[]>();
  for (const e of entries) {
    if (!e.memory.project) continue;
    (map.get(e.memory.project) ?? map.set(e.memory.project, []).get(e.memory.project)!).push(e);
  }
  return [...map.entries()]
    .map(([key, items]) => ({ key, items }))
    .sort((a, b) => b.items.length - a.items.length || a.key.localeCompare(b.key));
}

/** Build the whole single-file viewer: overview + projects + one tab per type + dogfood. */
export function buildViewerHtml(entries: StoreEntry[], now = new Date()): string {
  const active = entries.filter((e) => isActive(e.memory, now));
  const dogfood = readDogfood(true);

  const tabs: Array<{ id: string; label: string; count: number; body: string }> = [];

  const projects = groupProjects(entries);
  const stats = `<div class="stats">
<div class="stat"><b>${entries.length}</b><span>memories</span></div>
<div class="stat"><b>${active.length}</b><span>active</span></div>
<div class="stat"><b>${projects.length}</b><span>projects</span></div>
<div class="stat"><b>${entries.filter((e) => e.memory.source === "explicit").length}</b><span>explicit</span></div>
<div class="stat"><b>${dogfood.filter((d) => d.status === "open").length}</b><span>dogfood open</span></div>
</div>
${entries
  .slice()
  .sort((a, b) => (a.memory.lastConfirmed < b.memory.lastConfirmed ? 1 : -1))
  .slice(0, 8)
  .map(memoryCard)
  .join("\n")}`;
  tabs.push({ id: "overview", label: "Overview", count: entries.length, body: stats });

  // Projects tab: each project's standards, grouped by type
  const projectsBody = projects.length
    ? projects
        .map(({ key, items }) => {
          const byType = MEMORY_TYPES.map((t) => {
            const g = items.filter((e) => e.memory.type === t);
            return g.length ? `${t}&nbsp;${g.length}` : "";
          })
            .filter(Boolean)
            .join(" · ");
          const cards = items
            .filter((e) => isActive(e.memory, now))
            .sort((a, b) => b.memory.importance - a.memory.importance)
            .map(memoryCard)
            .join("\n");
          return `<div class="proj"><h3>▪ ${key}</h3><div class="counts">${items.length} memories · ${byType}</div></div>\n${cards}`;
        })
        .join("\n")
    : `<div class="empty">No project-tagged memories yet. Memories get a project key when extracted inside a repo.</div>`;
  tabs.push({ id: "projects", label: "Projects", count: projects.length, body: projectsBody });

  // Sessions tab: episodic notes with resume commands
  const sessions = listSessionRecords();
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const sessionsBody = sessions.length
    ? sessions
        .map((r) => {
          const flag = r.status === "in-progress" ? "● open" : r.status === "done" ? "○ done" : "○ archived";
          const detail = [r.summary, r.nextSteps && `Next: ${r.nextSteps}`].filter(Boolean).join("\n\n");
          return `<div class="card">
<h3>${esc(r.title)}</h3>
<div class="meta"><span class="badge ${r.status === "in-progress" ? "explicit" : "scope"}">${flag}</span>${r.project ? `<span class="badge project">▪ ${esc(r.project)}</span>` : ""}<span>${r.updated}</span></div>
<div class="body"><pre style="white-space:pre-wrap">${esc((detail || "_no summary_").slice(0, 600))}</pre>
<code>${esc(r.resume)}</code></div>
</div>`;
        })
        .join("\n")
    : `<div class="empty">No session notes yet. Say "save session" in a conversation, or run <code>llm-memory session migrate</code>.</div>`;
  tabs.push({ id: "sessions", label: "Sessions", count: sessions.length, body: sessionsBody });

  const labels: Record<MemoryType, string> = {
    preference: "Preferences",
    lesson: "Lessons",
    fact: "Facts",
    procedure: "Procedures",
    personality: "Personality",
    improvement: "Improvements",
    reference: "Reference",
  };
  for (const type of MEMORY_TYPES) {
    const group = entries
      .filter((e) => e.memory.type === type)
      .sort((a, b) => b.memory.importance - a.memory.importance);
    tabs.push({
      id: type,
      label: labels[type],
      count: group.length,
      body: group.length ? group.map(memoryCard).join("\n") : `<div class="empty">Nothing here yet.</div>`,
    });
  }

  tabs.push({
    id: "dogfood",
    label: "Dogfood",
    count: dogfood.filter((d) => d.status === "open").length,
    body: dogfood.length
      ? dogfood
          .map(
            (d, i) => `<div class="card">
<h3>${d.status === "done" ? "✓ " : ""}#${i} ${mdToHtml(d.title).replace(/^<p>|<\/p>$/g, "")}</h3>
<div class="meta"><span class="badge scope">${d.source}</span><span>${d.ts.slice(0, 10)}</span><span class="badge ${d.status === "open" ? "inferred" : "explicit"}">${d.status}</span></div>
${d.detail ? `<div class="body">${mdToHtml(d.detail)}</div>` : ""}
</div>`,
          )
          .join("\n")
      : `<div class="empty">The system hasn't filed anything about itself yet.</div>`,
  });

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>llm-memory — what your agent knows about you</title><style>${CSS}</style></head>
<body>
<header>
<div><h1>llm-memory<span class="dot">.</span></h1>
<div class="sub">Generated ${now.toISOString().slice(0, 16).replace("T", " ")} · files are the source of truth — edit them, not this page</div></div>
<button id="theme" title="Toggle light/dark">🌙 Dark</button>
</header>
<nav>${tabs.map((t, i) => `<button class="${i === 0 ? "on" : ""}" data-tab="${t.id}">${t.label}<span class="n">${t.count}</span></button>`).join("")}</nav>
<main>${tabs.map((t, i) => `<section id="tab-${t.id}" class="${i === 0 ? "on" : ""}">${t.body}</section>`).join("\n")}</main>
<footer>llm-memory · markdown in ~/.memory · <code>llm-memory html</code> regenerates this file</footer>
<script>
// theme: LIGHT by default; dark opt-in, remembered per browser
const themeBtn = document.getElementById("theme");
const applyTheme = (dark) => {
  if (dark) document.documentElement.dataset.theme = "dark";
  else delete document.documentElement.dataset.theme;
  themeBtn.textContent = dark ? "☀️ Light" : "🌙 Dark";
};
applyTheme(localStorage.getItem("llm-memory-theme") === "dark");
themeBtn.addEventListener("click", () => {
  const dark = document.documentElement.dataset.theme !== "dark";
  localStorage.setItem("llm-memory-theme", dark ? "dark" : "light");
  applyTheme(dark);
});
for (const b of document.querySelectorAll("nav button")) b.addEventListener("click", () => {
  document.querySelectorAll("nav button").forEach(x => x.classList.remove("on"));
  document.querySelectorAll("main section").forEach(x => x.classList.remove("on"));
  b.classList.add("on");
  document.getElementById("tab-" + b.dataset.tab).classList.add("on");
});
document.addEventListener("click", (e) => {
  const a = e.target.closest("a.wiki"); if (!a) return;
  const el = document.querySelector(a.getAttribute("href"));
  if (el) { const sec = el.closest("section"); if (sec) document.querySelector('[data-tab="' + sec.id.slice(4) + '"]').click(); el.scrollIntoView({behavior:"smooth"}); e.preventDefault(); }
});
</script>
</body></html>`;
}

export function viewerPath(): string {
  return path.join(globalStoreDir(), "site", "index.html");
}

/**
 * Keep the generated viewer in sync with the store. The viewer is a static
 * snapshot (no server behind a file:// page), so it can only reflect changes
 * if it is rewritten — this is called from every mutation/extraction path.
 * No-op until the user has opted in by running `llm-memory html` once, so we
 * never create the file for people who don't want it.
 */
export function regenerateViewerIfExists(cwd: string): void {
  const file = viewerPath();
  if (!fs.existsSync(file)) return;
  try {
    fs.writeFileSync(file, buildViewerHtml(loadAll(cwd)));
  } catch {
    // best-effort: a stale viewer must never break a memory write
  }
}

/** `llm-memory html [--open]` — write the viewer to <global store>/site/index.html. */
export async function runHtmlCli(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { open: { type: "boolean", default: false } } });
  const entries = loadAll(process.cwd());
  const outDir = path.join(globalStoreDir(), "site");
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, "index.html");
  fs.writeFileSync(file, buildViewerHtml(entries));
  console.log(`Wrote ${file} (${entries.length} memories).`);
  if (values.open) {
    const opener =
      process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
    execFile(opener, [file], () => {});
  }
}
