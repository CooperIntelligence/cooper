import type { ConfigFieldIssue } from "./ipc.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Collects credential strings from a parsed config draft so host-formatted
 * validation messages and warnings can be scrubbed before crossing IPC.
 */
export function collectConfigSecrets(raw: unknown): string[] {
  if (!isRecord(raw)) return [];
  const secrets: string[] = [];
  const add = (value: unknown) => {
    if (typeof value !== "string" || value.length === 0) return;
    secrets.push(value);
    const trimmed = value.trim();
    if (trimmed && trimmed !== value) secrets.push(trimmed);
  };
  add(raw.apiKey);
  if (isRecord(raw.auxiliary) && isRecord(raw.auxiliary.connections)) {
    for (const connection of Object.values(raw.auxiliary.connections)) {
      if (isRecord(connection)) add(connection.apiKey);
    }
  }
  return [...new Set(secrets)].sort((a, b) => b.length - a.length);
}

/**
 * Replaces bare credential occurrences only for secrets >= 8 chars (so short
 * values like "pro"/"fast"/"string" never clobber enum options or type names)
 * and strips stray C0/C1 control characters.
 */
export function redactConfigSecrets(text: string, secrets: readonly string[]): string {
  let output = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 8) output = output.split(secret).join("[redacted]");
  }
  // eslint-disable-next-line no-control-regex
  return output.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "");
}

/**
 * Unified secret scrubber for every text array/string crossing IPC to the
 * renderer (issue paths/messages, prepare errors, settings/MCP/Skills warnings).
 *
 * Never splits on `; ` or spaces: it locates each `<8` secret occurrence with
 * `indexOf` and checks only its immediate neighboring characters to decide
 * whether the occurrence sits in a key-name slot (where key names are expected
 * to appear), so secrets containing `; `, spaces, quotes, or newlines are matched
 * as a whole. Secrets >= 8 chars are then scrubbed everywhere by
 * `redactConfigSecrets` along with control-character stripping.
 */
export function redactSecretsForIpc(text: string, secrets: readonly string[]): string {
  const shortSecrets = secrets.filter((s) => s && s.length < 8).sort((a, b) => b.length - a.length);
  if (shortSecrets.length > 0) {
    const intervals: [number, number][] = [];
    const overlaps = (a: number, b: number) => intervals.some(([s, e]) => a < e && s < b);

    for (const secret of shortSecrets) {
      let from = 0;
      for (;;) {
        const idx = text.indexOf(secret, from);
        if (idx === -1) break;
        from = idx + 1;
        const end = idx + secret.length;
        if (overlaps(idx, end)) continue;
        const before = text.slice(0, idx);
        const afterChar = end < text.length ? text[end]! : "";
        const beforeQuote = text[idx - 1] === '"' ? before.slice(0, -1) : null;

        const inAuxConnectionPath = before.endsWith("auxiliary.connections.") &&
          (end === text.length || afterChar === "." || afterChar === ":" || afterChar === ";" || afterChar === " " || afterChar === '"');

        let inUnrecognizedItem = false;
        if (beforeQuote !== null && afterChar === '"') {
          if (beforeQuote.endsWith("Unrecognized key: ") || beforeQuote.endsWith("Unrecognized keys: ")) {
            inUnrecognizedItem = true;
          } else if (beforeQuote.endsWith(", ")) {
            // Non-first list item: confirm the nearest preceding label is Unrecognized key(s),
            // not an enum candidate list or an auxiliary connection reference.
            const labelIdx = text.lastIndexOf("Unrecognized key", idx - 1);
            const enumIdx = text.lastIndexOf("expected one of", idx - 1);
            const auxLabelIdx = text.lastIndexOf("unknown auxiliary connection", idx - 1);
            if (labelIdx !== -1 && labelIdx > enumIdx && labelIdx > auxLabelIdx) inUnrecognizedItem = true;
          }
        }

        const inAuxRef = before.endsWith('unknown auxiliary connection "') && afterChar === '"';
        const inServerName = before.endsWith('server name "') && afterChar === '"';
        const isWarnKeyQuote = beforeQuote !== null && afterChar === '"' && (
          beforeQuote.endsWith("unknown setting ") ||
          text.slice(end).startsWith('" looks like a secret')
        );

        if (inAuxConnectionPath || inUnrecognizedItem || inAuxRef || isWarnKeyQuote || inServerName) {
          intervals.push([idx, end]);
        }
      }
    }

    intervals.sort((a, b) => a[0] - b[0]);
    let out = "";
    let cursor = 0;
    for (const [s, e] of intervals) {
      out += text.slice(cursor, s) + "[redacted]";
      cursor = e;
    }
    out += text.slice(cursor);
    return redactConfigSecrets(out, secrets);
  }
  return redactConfigSecrets(text, secrets);
}

/** @deprecated Alias for compatibility; delegates to the unified redactSecretsForIpc. */
export function redactValidationErrorText(text: string, secrets: readonly string[]): string {
  return redactSecretsForIpc(text, secrets);
}

// Zod issue lists are joined with "; ", but a few host details also contain "; ".
// Only split before a field path or a typical zod root message prefix.
const ISSUE_BOUNDARY = /; (?=(?:[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*: |Invalid |Unrecognized |Too |Expected ))/;
const FIELD_PREFIX = /^([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*):\s+([\s\S]+)$/;

/**
 * Turns `parseSettings` / `resolveConfig` errors into safe `{ path, message }`
 * field issues. Never includes the raw error object and scrubs secret strings
 * (zod v4 messages state expected types/constraints, not received string values).
 */
export function extractConfigIssues(
  error: unknown,
  file: string,
  secrets: readonly string[],
): ConfigFieldIssue[] {
  const rawMessage = redactSecretsForIpc(error instanceof Error ? error.message : String(error), secrets);
  if (/^Invalid baseURL in /.test(rawMessage)) {
    return [{ path: "baseURL", message: "must be an absolute HTTP or HTTPS URL." }];
  }

  const prefix = `Invalid settings in ${file}: `;
  let body = rawMessage;
  if (body.startsWith(prefix)) {
    body = body.slice(prefix.length);
  } else if (body.startsWith("Invalid settings in ")) {
    const separator = body.indexOf(": ");
    if (separator >= 0) body = body.slice(separator + 2);
  }

  const issues: ConfigFieldIssue[] = [];
  for (const segment of body.split(ISSUE_BOUNDARY)) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const match = FIELD_PREFIX.exec(trimmed);
    const path = redactSecretsForIpc(match ? match[1]! : "", secrets);
    const message = redactSecretsForIpc(match ? match[2]! : trimmed, secrets).slice(0, 500);
    issues.push({ path: path.slice(0, 200), message });
    if (issues.length >= 50) break;
  }
  return issues.length > 0 ? issues : [{ path: "", message: "Invalid configuration settings." }];
}
