import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createMemory,
  isDecayed,
  isIndexEligible,
  parseMemory,
  serializeMemory,
  slugify,
  summaryOf,
  detailOf,
} from "../src/memory.js";

test("frontmatter round-trip preserves fields", () => {
  const m = createMemory({
    type: "preference",
    source: "explicit",
    summary: "Pratiyush prefers pnpm over npm.",
    detail: "Corrected npm install → pnpm add twice.",
    tags: ["Tooling", "package manager"],
    importance: 8,
    sourceSession: "abc12345",
  });
  const parsed = parseMemory(serializeMemory(m));
  assert.equal(parsed.id, m.id);
  assert.equal(parsed.type, "preference");
  assert.equal(parsed.source, "explicit");
  assert.equal(parsed.importance, 8);
  assert.deepEqual(parsed.tags, ["tooling", "package-manager"]);
  assert.deepEqual(parsed.sourceSessions, ["abc12345"]);
  assert.equal(summaryOf(parsed), "Pratiyush prefers pnpm over npm.");
  assert.equal(detailOf(parsed), "Corrected npm install → pnpm add twice.");
});

test("YAML dates and hand-edited junk are tolerated", () => {
  const raw = [
    "---",
    "id: hand-edited",
    "type: nonsense-type",
    "created: 2026-01-15", // YAML parses this as a Date object
    "importance: 99",
    "tags: [a, 2]",
    "---",
    "Summary line.",
  ].join("\n");
  const m = parseMemory(raw);
  assert.equal(m.type, "fact"); // bad enum falls back
  assert.equal(m.created, "2026-01-15"); // Date → YYYY-MM-DD string
  assert.equal(m.importance, 5); // out-of-range falls back
  assert.deepEqual(m.tags, ["a", "2"]); // numbers coerced to strings
});

test("slugify", () => {
  assert.equal(slugify("Prefers pnpm — not npm!"), "prefers-pnpm-not-npm");
  assert.equal(slugify("   "), "memory");
});

test("promotion gating: explicit immediate, inferred lesson needs ×2", () => {
  const explicit = createMemory({ type: "lesson", source: "explicit", summary: "Explicit lesson." });
  assert.equal(isIndexEligible(explicit), true);

  const inferred = createMemory({ type: "lesson", source: "inferred", summary: "Inferred lesson." });
  assert.equal(inferred.confirmations, 1);
  assert.equal(isIndexEligible(inferred), false); // ×1 not enough for a lesson
  inferred.confirmations = 2;
  assert.equal(isIndexEligible(inferred), true);

  const fact = createMemory({ type: "fact", source: "inferred", summary: "Inferred fact." });
  assert.equal(isIndexEligible(fact), true); // facts index from first observation
});

test("superseded and invalidated memories are never index-eligible", () => {
  const m = createMemory({ type: "preference", source: "explicit", summary: "Old preference." });
  m.supersededBy = "new-id";
  assert.equal(isIndexEligible(m), false);
});

test("decay: unconfirmed inferred memories fade after 90 days", () => {
  const m = createMemory({ type: "fact", source: "inferred", summary: "Stale inferred fact." });
  m.lastConfirmed = "2026-01-01";
  const later = new Date("2026-06-01");
  assert.equal(isDecayed(m, later), true);
  assert.equal(isIndexEligible(m, later), false);

  m.source = "explicit";
  assert.equal(isDecayed(m, later), false); // explicit never decays
});
