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

const UNRECOGNIZED_KEYS_LIST = /Unrecognized keys?:\s[\s\S]*?(?=;\s|$)/g;
const UNKNOWN_AUX_CONNECTION = /unknown auxiliary connection ".*?"\. Define it in auxiliary\.connections\./g;

function scrubBareShortSecrets(text: string, shortSecrets: readonly string[]): string {
  let output = text;
  for (const secret of shortSecrets) {
    output = output.split(secret).join("[redacted]");
  }
  return output;
}

/**
 * Masks a <8 secret when it appears as the dynamic connection name immediately
 * after `auxiliary.connections.`, keeping the trailing `.field` or `: detail`.
 * Only that record-key segment is inspected, so fixed paths like
 * `modelTiers.fast` are never touched. Cursor always advances past the marker.
 */
function redactAuxConnSegments(text: string, shortSecrets: readonly string[]): string {
  const marker = "auxiliary.connections.";
  if (!text.includes(marker)) return text;
  const sortedShort = [...shortSecrets].sort((a, b) => b.length - a.length);

  let result = "";
  let cursor = 0;
  for (;;) {
    const idx = text.indexOf(marker, cursor);
    if (idx === -1) {
      result += text.slice(cursor);
      break;
    }
    result += text.slice(cursor, idx + marker.length);
    const after = text.slice(idx + marker.length);
    let end = after.length;
    for (const sep of [": ", ";", " ", '"']) {
      const pos = after.indexOf(sep);
      if (pos !== -1 && pos < end) end = pos;
    }
    const head = after.slice(0, end);
    const hit = head ? sortedShort.find((s) => head === s || head.startsWith(s + ".")) : undefined;
    result += hit ? `[redacted]${head.slice(hit.length)}` : head;
    cursor = idx + marker.length + head.length;
  }
  return result;
}

/**
 * Scrubs host/zod validation error or path text without masking short enum/type
 * words:
 * - secrets >= 8 chars: bare substring replacement everywhere;
 * - secrets < 8 chars: bare replacement inside `Unrecognized key(s): ...` key-list
 *   spans (zod interpolates raw "${key}" without JSON escaping), inside the fixed
 *   `unknown auxiliary connection "..."` detail, and as the exact connection-name
 *   segment right after `auxiliary.connections.`.
 */
export function redactValidationErrorText(text: string, secrets: readonly string[]): string {
  const shortSecrets = secrets.filter((s) => s && s.length < 8);
  let output = redactConfigSecrets(text, secrets);
  if (shortSecrets.length === 0) return output;

  output = output.replace(UNRECOGNIZED_KEYS_LIST, (span) => {
    const colon = span.indexOf(":");
    if (colon < 0) return scrubBareShortSecrets(span, shortSecrets);
    // Preserve the "Unrecognized key: " label itself even if a short secret is "key".
    const labelEnd = colon + 1 < span.length && span[colon + 1] === " " ? colon + 2 : colon + 1;
    return span.slice(0, labelEnd) + scrubBareShortSecrets(span.slice(labelEnd), shortSecrets);
  });
  output = output.replace(UNKNOWN_AUX_CONNECTION, (span) => scrubBareShortSecrets(span, shortSecrets));
  return redactAuxConnSegments(output, shortSecrets);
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
    const path = redactValidationErrorText(match ? match[1]! : "", secrets);
    const message = redactValidationErrorText(match ? match[2]! : trimmed, secrets).slice(0, 500);
    issues.push({ path: path.slice(0, 200), message });
    if (issues.length >= 50) break;
  }
  return issues.length > 0 ? issues : [{ path: "", message: "Invalid configuration settings." }];
}
