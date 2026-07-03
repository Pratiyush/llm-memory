/**
 * Guardrails: the safety layer every write passes through.
 *
 * Design decision — secrets are NEVER stored, not even in a separate file.
 * Memory files are plaintext markdown that get injected into every future
 * session's context and echoed into audit logs; a ".secrets" store would be a
 * credential honeypot readable by any process and exfiltratable via prompt
 * injection. Credentials belong in the OS keychain or env vars. Instead of
 * storing secrets we do the opposite: detect and redact them at write time.
 */

/** Hard content limits applied to every memory before it touches disk. */
export const LIMITS = {
  summaryChars: 200,
  bodyChars: 4000,
  maxTags: 8,
  /** Above this many active memories, file a dogfood entry suggesting a prune. */
  storeWarnCount: 500,
} as const;

interface SecretPattern {
  kind: string;
  pattern: RegExp;
}

/**
 * Ordered secret detectors. Specific token formats first, then PEM blocks,
 * then contextual assignments (key = value), then credentials inside URLs.
 * Kept deliberately high-precision: a false redaction corrupts a memory, so
 * generic high-entropy matching is intentionally absent.
 */
const SECRET_PATTERNS: SecretPattern[] = [
  { kind: "aws-key", pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: "github-token", pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { kind: "api-key", pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/g },
  { kind: "slack-token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { kind: "google-key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: "npm-token", pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { kind: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  {
    kind: "private-key",
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  },
  {
    kind: "credential-assignment",
    // api_key=..., password: '...', Authorization: Bearer ... — redact the value only
    pattern:
      /\b(api[_-]?key|secret[_-]?key|secret|token|password|passwd|pwd|authorization|bearer)(\s*[:=]\s*|\s+)(["']?)([A-Za-z0-9_\-./+=]{8,})\3/gi,
  },
  {
    kind: "url-credentials",
    // scheme://user:password@host — redact the password
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+):([^@\s/]{4,})@/gi,
  },
];

export interface RedactionResult {
  text: string;
  /** Kinds of secrets that were redacted, e.g. ["github-token"]. Empty = clean. */
  redactions: string[];
}

/** Replace anything that looks like a credential with a `[REDACTED:kind]` marker. */
export function redactSecrets(text: string): RedactionResult {
  let out = text;
  const redactions: string[] = [];
  for (const { kind, pattern } of SECRET_PATTERNS) {
    out = out.replace(pattern, (...args) => {
      redactions.push(kind);
      if (kind === "credential-assignment") {
        const [, key, sep, quote] = args as string[];
        return `${key}${sep}${quote}[REDACTED:${kind}]${quote}`;
      }
      if (kind === "url-credentials") {
        const [, prefix] = args as string[];
        return `${prefix}:[REDACTED:${kind}]@`;
      }
      return `[REDACTED:${kind}]`;
    });
  }
  return { text: out, redactions };
}

/** Thrown when a write violates a guardrail and must not proceed. */
export class GuardrailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuardrailError";
  }
}

/** Truncate at a word boundary, appending an ellipsis when content was cut. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const slice = text.slice(0, max - 1);
  const cut = slice.lastIndexOf(" ");
  return `${(cut > max * 0.6 ? slice.slice(0, cut) : slice).trimEnd()}…`;
}

export interface SanitizedContent {
  summary: string;
  detail: string;
  redactions: string[];
}

/**
 * The single choke point for memory content: redact secrets, then enforce
 * size limits. Throws GuardrailError when the summary is mostly secret
 * material — a memory that exists only to carry a credential must be dropped,
 * not stored redacted.
 */
export function sanitizeContent(summary: string, detail = ""): SanitizedContent {
  const s = redactSecrets(summary.trim());
  const d = redactSecrets(detail.trim());

  const meaningful = s.text
    .replace(/\[REDACTED:[a-z-]+\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (s.redactions.length > 0 && meaningful.length < 20) {
    throw new GuardrailError(
      `refusing to save: memory summary is mostly secret material (${s.redactions.join(", ")})`,
    );
  }

  return {
    summary: truncate(s.text, LIMITS.summaryChars),
    detail: truncate(d.text, LIMITS.bodyChars - LIMITS.summaryChars),
    redactions: [...new Set([...s.redactions, ...d.redactions])],
  };
}

/** Returns a warning when the store has grown past the point of usefulness. */
export function storeHealthWarning(activeCount: number): string | null {
  if (activeCount <= LIMITS.storeWarnCount) return null;
  return `store has ${activeCount} active memories (>${LIMITS.storeWarnCount}) — recall quality degrades; run \`llm-memory prune\` or raise decay aggressiveness`;
}
