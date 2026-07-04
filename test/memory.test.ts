import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createMemory,
  detailOf,
  isActive,
  isDecayed,
  isExpired,
  isIndexEligible,
  parseMemory,
  serializeMemory,
  slugify,
  summaryOf,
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

test("reference type is recall-only (never in the always-injected index) and honors a custom id", () => {
  const m = createMemory({
    type: "reference",
    source: "explicit",
    summary: "CEO voice — lead with the so-what.",
    id: "Exec-Voice-Persona-CEO",
    related: ["exec-voice-style"],
  });
  assert.equal(m.id, "exec-voice-persona-ceo"); // custom id, slugified
  assert.equal(isIndexEligible(m), false); // explicit, but reference is recall-only
  assert.match(m.body, /Related: \[\[exec-voice-style\]\]/);
});

test("superseded and invalidated memories are never index-eligible", () => {
  const m = createMemory({ type: "preference", source: "explicit", summary: "Old preference." });
  m.supersededBy = "new-id";
  assert.equal(isIndexEligible(m), false);
});

test("validUntil: expired memories are inactive and index-ineligible", () => {
  const m = createMemory({
    type: "fact",
    source: "explicit",
    summary: "Pin vite to 6.x until the plugin catches up.",
    validUntil: "2026-06-01",
  });
  const before = new Date("2026-05-01");
  const after = new Date("2026-07-01");
  assert.equal(isExpired(m, before), false);
  assert.equal(isActive(m, before), true);
  assert.equal(isExpired(m, after), true);
  assert.equal(isActive(m, after), false);
  assert.equal(isIndexEligible(m, after), false);

  const noTtl = createMemory({ type: "fact", source: "explicit", summary: "No expiry here." });
  assert.equal(isExpired(noTtl, after), false);
});

test("related ids render as wikilinks in the body", () => {
  const m = createMemory({
    type: "preference",
    source: "explicit",
    summary: "New preference.",
    related: ["old-memory-id", "other-id"],
  });
  assert.deepEqual(m.related, ["old-memory-id", "other-id"]);
  assert.match(m.body, /Related: \[\[old-memory-id\]\], \[\[other-id\]\]/);
});

test("garbage frontmatter values never crash the parser", () => {
  const raw = [
    "---",
    "id: junk-test",
    "importance: not-a-number",
    "confirmations: -5",
    "tags: just-a-string",
    "supersededBy: 42",
    "validUntil: whenever",
    "sourceSessions: [a, b, c, d, e, f, g]",
    "---",
    "Still parses.",
  ].join("\n");
  const m = parseMemory(raw);
  assert.equal(m.importance, 5);
  assert.equal(m.confirmations, 1);
  assert.deepEqual(m.tags, []);
  assert.equal(m.supersededBy, null);
  assert.equal(m.validUntil, null);
  assert.equal(m.sourceSessions.length, 5); // capped at last 5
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
