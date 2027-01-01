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

const UNRECOGNIZED_KEYS_LIST = /Unrecognized keys?:\s+(?:"(?:[^"\\]|\\.)*"(?:,\s*)?)+/g;

/**
 * Scrubs validation error text without masking short enum/type words: bare
 * substrings for secrets >= 8 chars, plus quoted key names strictly inside zod's
 * `Unrecognized key(s): "..."` list for shorter secrets.
 */
export function redactValidationErrorText(text: string, secrets: readonly string[]): string {
  return redactConfigSecrets(text, secrets).replace(UNRECOGNIZED_KEYS_LIST, (match) => {
    let scrubbed = match;
    for (const secret of secrets) {
      if (secret && secret.length < 8) {
        scrubbed = scrubbed.split(JSON.stringify(secret)).join('"[redacted]"');
      }
    }
    return scrubbed;
  });
}

/** Redacts field paths: bare secrets >= 8 chars, plus quoted short-secret forms. */
export function redactIssuePath(path: string, secrets: readonly string[]): string {
  if (!path) return "";
  let output = redactConfigSecrets(path, secrets);
  for (const secret of secrets) {
    if (secret && secret.length < 8) {
      output = output.split(JSON.stringify(secret)).join('"[redacted]"');
    }
  }
  return output;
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
  const rawMessage = redactValidationErrorText(error instanceof Error ? error.message : String(error), secrets);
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
    const path = redactIssuePath(match ? match[1]! : "", secrets);
    const message = redactValidationErrorText(match ? match[2]! : trimmed, secrets).slice(0, 500);
    issues.push({ path: path.slice(0, 200), message });
    if (issues.length >= 50) break;
  }
  return issues.length > 0 ? issues : [{ path: "", message: "Invalid configuration settings." }];
}
