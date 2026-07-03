import assert from "node:assert/strict";
import { test } from "node:test";
import {
  GuardrailError,
  LIMITS,
  redactSecrets,
  sanitizeContent,
  storeHealthWarning,
  truncate,
} from "../src/guardrails.js";

// -------- redaction: bad data (every secret kind must be caught) --------

const SECRET_CASES: Array<[kind: string, text: string]> = [
  ["aws-key", "deploy uses AKIAIOSFODNN7EXAMPLE for s3"],
  ["github-token", "push with ghp_abcdefghijklmnopqrstuvwxyz123456 as auth"],
  ["api-key", "anthropic key sk-ant-api03-abcdefghij1234567890 in env"],
  ["slack-token", "bot uses xoxb-12345678901-abcdefghijklmnop"],
  ["google-key", "maps key AIzaSyA-abcdefghijklmnopqrstuvwxyz12345"],
  ["npm-token", "publish with npm_abcdefghijklmnopqrstuvwxyz1234567890"],
  ["jwt", "session eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQs"],
  ["credential-assignment", "set password = 'hunter2secret' in the config"],
  ["url-credentials", "connect to postgres://admin:supersecretpw@db.example.com/prod"],
];

for (const [kind, text] of SECRET_CASES) {
  test(`redacts ${kind}`, () => {
    const { text: out, redactions } = redactSecrets(text);
    assert.ok(redactions.includes(kind), `expected ${kind} in ${JSON.stringify(redactions)}`);
    assert.match(out, new RegExp(`\\[REDACTED:${kind}\\]`));
  });
}

test("redacts PEM private key blocks", () => {
  const pem = "key:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEow...\n-----END RSA PRIVATE KEY-----\ndone";
  const { text: out, redactions } = redactSecrets(pem);
  assert.ok(redactions.includes("private-key"));
  assert.doesNotMatch(out, /MIIEow/);
});

test("url credentials keep host, lose password", () => {
  const { text: out } = redactSecrets("db is postgres://admin:supersecretpw@db.example.com/prod");
  assert.match(out, /postgres:\/\/admin:\[REDACTED:url-credentials\]@db\.example\.com/);
});

// -------- redaction: good data (no false positives on normal content) --------

test("clean technical text is untouched", () => {
  const clean = [
    "Pratiyush prefers pnpm over npm for TypeScript projects.",
    "The parser fails on YAML dates because js-yaml returns Date objects.",
    "Use PORT=0 on CI so the OS assigns a free port.",
    "The skill file lives at ~/.claude/skills/session/SKILL.md.",
    "Set NODE_ENV=production before building.", // assignment but value too short/not secret-like
  ].join(" ");
  const { text: out, redactions } = redactSecrets(clean);
  assert.equal(out, clean);
  assert.deepEqual(redactions, []);
});

// -------- sanitizeContent --------

test("sanitizeContent enforces summary/body limits at word boundaries", () => {
  const long = "word ".repeat(200);
  const { summary, detail } = sanitizeContent(long, long.repeat(10));
  assert.ok(summary.length <= LIMITS.summaryChars);
  assert.ok(summary.endsWith("…"));
  assert.ok(detail.length <= LIMITS.bodyChars);
});

test("sanitizeContent refuses a memory that is mostly secret", () => {
  assert.throws(() => sanitizeContent("ghp_abcdefghijklmnopqrstuvwxyz123456"), GuardrailError);
});

test("sanitizeContent keeps a memory whose secret is incidental", () => {
  const { summary, redactions } = sanitizeContent(
    "The deploy script needs the token ghp_abcdefghijklmnopqrstuvwxyz123456 moved to the keychain instead of git",
  );
  assert.ok(redactions.includes("github-token"));
  assert.match(summary, /\[REDACTED:github-token\]/);
  assert.match(summary, /keychain/);
});

test("sanitizeContent passes clean content through unchanged", () => {
  const { summary, detail, redactions } = sanitizeContent("Short summary.", "Some detail.");
  assert.equal(summary, "Short summary.");
  assert.equal(detail, "Some detail.");
  assert.deepEqual(redactions, []);
});

// -------- truncate / storeHealthWarning edges --------

test("truncate: exact-length and short inputs are unchanged", () => {
  assert.equal(truncate("abc", 3), "abc");
  assert.equal(truncate("abc", 10), "abc");
});

test("storeHealthWarning fires only past the threshold", () => {
  assert.equal(storeHealthWarning(LIMITS.storeWarnCount), null);
  assert.match(storeHealthWarning(LIMITS.storeWarnCount + 1) ?? "", /prune/);
});
