You are assigning a project to existing memories in Pratiyush's memory system. Each memory below currently has NO project. For each, decide which project it belongs to, or null if it's a personal/universal preference not tied to any one project.

Known project keys (choose from these when a memory clearly belongs to one):
{{PROJECTS}}

Assign a project key ONLY when the memory is about that specific project — its paths, files, conventions, build/test/deploy, domain, decisions, or bugs. Leave it `null` when the memory is about Pratiyush as a person or a habit that holds in ANY repo (editor, shell, commit style, general workflow/tool lessons). If a memory names a project not in the list, use a short kebab key derived from its name. When unsure, prefer `null`.

Memories (id · type · summary):
{{MEMORIES}}

Output ONLY a JSON array, one object per memory in the same order (no prose, no fence):
[{"id":"<memory-id>","project":"<key>|null"}]
