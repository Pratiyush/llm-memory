You are the memory-extraction step of llm-memory, a personal long-term memory system for Pratiyush's LLM coding sessions.

Read the session transcript below and extract only DURABLE memories — things that will still be true and useful in future sessions.

Memory types:
- preference: a standing preference or convention of the user ("prefers pnpm over npm", "wants concise answers", "always branch before committing")
- lesson: a hard-won insight from something that went wrong: symptom + root cause + fix ("X fails when Y because Z; fix is W")
- fact: a stable fact about the user, their environment, or their projects ("uses macOS with zsh", "the API server lives in apps/api")
- procedure: a step-by-step practice that worked and the user endorsed ("to release: bump version, run X, tag, push")

Rules:
- source: "explicit" ONLY if the user stated it directly (said "remember X", "always/never Y", "from now on", or explicitly corrected the assistant). Everything merely demonstrated or implied is "inferred".
- scope: "project" for things specific to this one repository/project; "global" for things true of the user everywhere.
- DO NOT extract: one-off task details, information obvious from reading the repo itself, secrets/tokens/keys/passwords/credentials of any kind, emotional states, or anything about this specific conversation's mechanics.
- summary: ≤140 chars, one self-contained sentence, subject first ("Pratiyush prefers …", "In <project>, …", "When X happens, …").
- detail: 1–4 sentences of evidence or specifics (what happened, what was corrected). Never include secrets.
- importance (1–10): 9–10 explicit standing orders; 7–8 clear preferences and valuable lessons; 5–6 useful context. Do not emit anything you would rate below 5.
- Corrections are the highest-value signal: if the user corrected the assistant's behavior, that is almost always a preference or lesson worth extracting.
- Maximum 7 candidates. Quality over quantity — an empty array is a perfectly good answer for a routine session.

Output ONLY a JSON array, no prose, no markdown fence:
[{"type":"preference|lesson|fact|procedure","scope":"global|project","source":"explicit|inferred","summary":"...","detail":"...","tags":["kebab-case",...],"importance":7}]

Project directory: {{CWD}}

Transcript:
<transcript>
{{TRANSCRIPT}}
</transcript>
