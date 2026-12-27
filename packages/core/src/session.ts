import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentEvent } from "./agent.js";
import { cooperHome } from "./home.js";
import { modelSelectionSchema, type ModelSelection } from "./model-selection.js";
import { acquireSessionLock } from "./session-lock.js";
import {
  lifecycleRecordSchema, messageMetaSchema, type LifecycleRecord, type MessageMeta,
  type RunEnd, type RunPhase, type SessionRun, type StopCause, type Submission,
} from "./session-run.js";
import { isContinuation } from "./provider/continuation.js";
import type { ImageBlock, ImageMediaType, Message, RuntimeNoticeKind, ToolCall } from "./types.js";

export { cooperHome } from "./home.js";

/**
 * Conversation persistence.
 *
 * A session is an append-only JSONL file under the Cooper home directory:
 *
 *   <home>/projects/<workspace-key>/sessions/<id>.jsonl
 *
 * Every line is one record. A `checkpoint` record is written whenever context
 * compaction rewrites the transcript, so a resumed session starts from the
 * exact message list that was sent to the model instead of paying for the
 * same summary again. Corrupt or partial trailing lines are ignored on load,
 * and an incomplete tool-call group is dropped: the chat protocol requires
 * every tool call to have its results, so replaying a half-finished group
 * would make every later request fail.
 *
 * Reasoning display text is never stored here (see AGENTS.md rule 15).
 * Protocol continuation payloads (`reasoning_content`, signed thinking blocks,
 * encrypted items) are stored so a resumed session can replay them. "Always
 * allow this tool" is deliberately not stored either: permissions are per
 * process.
 */

const LEGACY_SESSION_VERSION = 1;
/** Version 3 adds image blocks on tool messages; versions 2 and 3 share durable runs. */
const IMAGE_SESSION_VERSION = 3;
const SESSION_FILE_SUFFIX = ".jsonl";

export function isDurableSessionVersion(version: number): boolean {
  return version === 2 || version === IMAGE_SESSION_VERSION;
}

const supportsDurableRuns = isDurableSessionVersion;

const IMAGE_MEDIA_TYPES = new Set<ImageMediaType>([
  "image/png", "image/jpeg", "image/webp", "image/gif",
]);
const HEADER_PREFIX_BYTES = 64 * 1024;

export type SessionAction = "prune" | "summarize" | "truncate" | "model-switch" | "recovery";

export type SessionHeader = {
  type: "session";
  version: number;
  id: string;
  /** Absolute workspace root this session belongs to. */
  cwd: string;
  model: string;
  createdAt: string;
};

/** Display metadata for a tool result, so resumed rows look like live ones. */
export type SessionToolUi = {
  toolName: string;
  summary: string;
  isError: boolean;
  denied: boolean;
  durationMs: number;
  recovery?: "not-started" | "outcome-unknown" | "unconfirmed";
  requiresReview?: boolean;
  reviewRunId?: string;
};

export type SessionMessageRecord = {
  type: "message";
  at: string;
  message: Message;
  ui?: SessionToolUi;
  meta?: MessageMeta;
};

export type SessionCheckpointRecord = {
  type: "checkpoint";
  at: string;
  action: SessionAction;
  /** Post-compaction transcript, without the regenerated system message. */
  messages: Message[];
  /** Parallel to `messages`; null for non-tool messages. */
  ui?: (SessionToolUi | null)[];
  modelSelection?: ModelSelection;
};

export type SessionRecord =
  | SessionHeader
  | SessionMessageRecord
  | SessionCheckpointRecord
  | LifecycleRecord
  | { type: "model-selection"; at: string; selection: ModelSelection };

export type SessionSummary = {
  id: string;
  file: string;
  cwd: string;
  model: string;
  createdAt: string;
  updatedAt: string;
  /** First user message, flattened and truncated for a listing. */
  preview: string;
};

export type LoadedSession = {
  header: SessionHeader;
  file: string;
  messages: Message[];
  /** UI metadata keyed by the index in `messages`. */
  toolUi: Map<number, SessionToolUi>;
  modelSelection?: ModelSelection;
  /** Number of malformed rows and dropped messages repaired during load. */
  repaired: number;
  submissions: Map<string, Submission>;
  runs: SessionRun[];
  damaged: boolean;
  needsReview: boolean;
  recoveryNeeded: boolean;
};

export type CreateSessionOptions = {
  cwd: string;
  model: string;
  /** Overrides the `cooperHome()` anchor for an isolated state root. */
  home?: string;
  now?: Date;
  /** Explicit id for imports; generated from the timestamp otherwise. */
  id?: string;
  version?: 1 | 2 | 3;
};

export type ResumeSessionOptions = {
  cwd: string;
  id: string;
  home?: string;
};

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * A stable, inspectable directory name per workspace. Windows paths are
 * lower-cased before hashing so `D:\App` and `d:\app` share sessions.
 */
export function workspaceKey(cwd: string): string {
  const resolved = path.resolve(cwd);
  const normalized =
    process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const sanitized =
    normalized
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "workspace";
  const hash = crypto
    .createHash("sha1")
    .update(normalized)
    .digest("hex")
    .slice(0, 8);
  return `${sanitized}-${hash}`;
}

export function sessionsDir(cwd: string, home = cooperHome()): string {
  return path.join(home, "projects", workspaceKey(cwd), "sessions");
}

/**
 * The run ledger for the session stored at `sessionFile`, living beside
 * `sessions/` so `listSessions()` never mistakes it for a conversation:
 * `<...>/projects/<key>/sessions/<id>.jsonl` →
 * `<...>/projects/<key>/metrics/<id>.jsonl`.
 * Derived from the file itself so a custom home travels with the session.
 */
export function sessionMetricsFile(sessionFile: string): string {
  const id = path.basename(sessionFile, ".jsonl");
  if (!SESSION_ID_PATTERN.test(id)) throw new Error("Invalid session id.");
  return path.join(path.dirname(path.dirname(sessionFile)), "metrics", `${id}.jsonl`);
}

export function sameWorkspace(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/** Machine-readable id that also sorts naturally by creation time. */
export function newSessionId(now: Date = new Date()): string {
  const stamp = [
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`,
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`,
  ].join("-");
  return `${stamp}-${crypto.randomBytes(3).toString("hex")}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function parseToolCalls(value: unknown): ToolCall[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const calls: ToolCall[] = [];
  for (const entry of value) {
    if (
      !isRecord(entry) ||
      !isString(entry.id) ||
      !isString(entry.name) ||
      !isString(entry.arguments)
    ) {
      return null;
    }
    calls.push({
      id: entry.id,
      name: entry.name,
      arguments: entry.arguments,
    });
  }
  return calls;
}

function isRuntimeNoticeKind(value: unknown): value is RuntimeNoticeKind {
  return value === "permission-mode" || value === "skill" || value === "recovery";
}

function parseImages(value: unknown): ImageBlock[] | null {
  if (!Array.isArray(value)) return null;
  const images: ImageBlock[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || entry.type !== "image" || !isRecord(entry.ref)) return null;
    const ref = entry.ref;
    if (
      !isString(ref.id) || !/^[0-9a-f]{64}$/.test(ref.id) ||
      !isString(ref.mediaType) || !IMAGE_MEDIA_TYPES.has(ref.mediaType as ImageMediaType) ||
      typeof ref.bytes !== "number" || !Number.isInteger(ref.bytes) || ref.bytes < 0 ||
      typeof ref.width !== "number" || !Number.isInteger(ref.width) || ref.width <= 0 ||
      typeof ref.height !== "number" || !Number.isInteger(ref.height) || ref.height <= 0 ||
      (entry.name !== undefined && !isString(entry.name))
    ) {
      return null;
    }
    images.push({
      type: "image",
      ref: {
        id: ref.id,
        mediaType: ref.mediaType as ImageMediaType,
        bytes: ref.bytes,
        width: ref.width,
        height: ref.height,
      },
      ...(isString(entry.name) ? { name: entry.name } : {}),
    });
  }
  return images;
}

function parseMessage(value: unknown, allowImages = false): Message | null {
  if (!isRecord(value) || !isString(value.role)) return null;

  switch (value.role) {
    case "system":
      return isString(value.content)
        ? { role: "system", content: value.content }
        : null;

    case "user": {
      if (!isString(value.content)) return null;
      const runtime = isRuntimeNoticeKind(value.runtime)
        ? value.runtime
        : undefined;
      return {
        role: "user",
        content: value.content,
        ...(runtime !== undefined ? { runtime } : {}),
      };
    }

    case "assistant": {
      if (!isString(value.content)) return null;
      const toolCalls = parseToolCalls(value.toolCalls);
      if (toolCalls === null) return null;
      // Protocol continuation data must survive a resume: a tool loop that
      // cannot replay its reasoning is rejected by DeepSeek/Kimi/Anthropic.
      const continuation = isContinuation(value.continuation)
        ? value.continuation
        : undefined;
      // Legacy sessions stored Anthropic thinking blocks under `providerData`.
      const providerData = isRecord(value.providerData)
        ? value.providerData
        : undefined;
      const displayReasoning = isString(value.displayReasoning) && value.displayReasoning.length > 0
        ? value.displayReasoning
        : undefined;
      return {
        role: "assistant",
        content: value.content,
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        ...(continuation !== undefined ? { continuation } : {}),
        ...(providerData !== undefined ? { providerData } : {}),
        ...(displayReasoning !== undefined ? { displayReasoning } : {}),
      };
    }

    case "tool": {
      if (!isString(value.toolCallId) || !isString(value.content)) return null;
      let images: ImageBlock[] | undefined;
      if (value.images !== undefined) {
        if (!allowImages) return null;
        const parsed = parseImages(value.images);
        if (parsed === null) return null;
        if (parsed.length > 0) images = parsed;
      }
      return {
        role: "tool",
        toolCallId: value.toolCallId,
        content: value.content,
        ...(images === undefined ? {} : { images }),
        ...(typeof value.isError === "boolean" ? { isError: value.isError } : {}),
      };
    }

    default:
      return null;
  }
}

function parseMessageArray(value: unknown, allowImages = false): Message[] | null {
  if (!Array.isArray(value)) return null;
  const messages: Message[] = [];
  for (const entry of value) {
    const message = parseMessage(entry, allowImages);
    if (message === null) return null;
    // The system prompt is regenerated by the host on resume, so a stored one
    // is stale by construction.
    if (message.role !== "system") messages.push(message);
  }
  return messages;
}

function parseToolUi(value: unknown): SessionToolUi | undefined {
  if (!isRecord(value)) return undefined;
  if (!isString(value.toolName) || !isString(value.summary)) return undefined;
  return {
    toolName: value.toolName,
    summary: value.summary,
    isError: value.isError === true,
    denied: value.denied === true,
    durationMs:
      typeof value.durationMs === "number" ? value.durationMs : 0,
    ...(value.recovery === "not-started" || value.recovery === "outcome-unknown" || value.recovery === "unconfirmed"
      ? { recovery: value.recovery } : {}),
    ...(typeof value.requiresReview === "boolean" ? { requiresReview: value.requiresReview } : {}),
    ...(isString(value.reviewRunId) ? { reviewRunId: value.reviewRunId } : {}),
  };
}

function parseHeader(value: Record<string, unknown>, file: string): SessionHeader {
  if (value.type !== "session") {
    throw new Error(`Not a Cooper session file: ${file}`);
  }
  if (
    value.version !== LEGACY_SESSION_VERSION &&
    value.version !== 2 &&
    value.version !== IMAGE_SESSION_VERSION
  ) {
    throw new Error(
      `Unsupported session version ${String(value.version)} in ${file}.`,
    );
  }
  if (
    !isString(value.id) ||
    !isString(value.cwd) ||
    !isString(value.model) ||
    !isString(value.createdAt)
  ) {
    throw new Error(`Malformed session header in ${file}.`);
  }
  return {
    type: "session",
    version: value.version,
    id: value.id,
    cwd: value.cwd,
    model: value.model,
    createdAt: value.createdAt,
  };
}

type TranscriptEntry = {
  message: Message;
  ui?: SessionToolUi;
  meta?: MessageMeta;
};

/**
 * Drops orphaned tool results and any tool-call group whose results are
 * incomplete. Called on load because a process can die between recording the
 * assistant message and its tool results.
 */
function repairEntries(entries: TranscriptEntry[], recover?: (
  call: ToolCall, assistant: Extract<MessageMeta, { kind: "assistant" }>,
) => TranscriptEntry): {
  entries: TranscriptEntry[];
  dropped: number;
} {
  const out: TranscriptEntry[] = [];
  let dropped = 0;
  let index = 0;

  while (index < entries.length) {
    const entry = entries[index];
    if (entry === undefined) break;
    const { message } = entry;

    if (message.role === "assistant" && (message.toolCalls?.length ?? 0) > 0) {
      const expected = new Set(message.toolCalls?.map((call) => call.id) ?? []);
      const results: TranscriptEntry[] = [];
      let next = index + 1;

      while (next < entries.length) {
        const candidate = entries[next];
        if (candidate === undefined) break;
        if (candidate.message.role !== "tool") break;
        if (!expected.has(candidate.message.toolCallId)) break;
        if (entry.meta?.kind === "assistant" && (
          candidate.meta?.kind !== "tool" || candidate.meta.assistantId !== entry.meta.assistantId ||
          candidate.meta.runId !== entry.meta.runId || candidate.meta.callId !== candidate.message.toolCallId
        )) break;
        expected.delete(candidate.message.toolCallId);
        results.push(candidate);
        next += 1;
      }

      if (expected.size > 0) {
        if (recover && entry.meta?.kind === "assistant" &&
            new Set(message.toolCalls!.map(({ id }) => id)).size === message.toolCalls!.length) {
          const assistant = entry.meta;
          out.push(entry, ...message.toolCalls!.map((call) =>
            results.find(({ message }) => message.role === "tool" && message.toolCallId === call.id) ?? recover(call, assistant),
          ));
          index = next;
          continue;
        }
        // Incomplete group: drop the assistant call and the partial results.
        dropped += 1 + results.length;
        index = next;
        continue;
      }

      out.push(entry, ...results);
      index = next;
      continue;
    }

    if (message.role === "tool") {
      dropped += 1;
      index += 1;
      continue;
    }

    out.push(entry);
    index += 1;
  }

  return { entries: out, dropped };
}

/**
 * Reads and repairs a session file. Unknown record types and malformed JSON
 * lines are skipped (a crash can leave a partial last line), but a missing or
 * unsupported header is a hard error so we never silently resume garbage.
 */
export function loadSession(file: string): LoadedSession {
  const text = fs.readFileSync(file, "utf8");
  let header: SessionHeader | null = null;
  let modelSelection: ModelSelection | undefined;
  let skipped = 0;
  let entries: TranscriptEntry[] = [];
  const submissions = new Map<string, Submission>();
  const runs = new Map<string, SessionRun>();
  const reviewEvidence = new Set<string>();
  const dispatched = new Map<string, Extract<LifecycleRecord, { type: "tool-dispatched" }>>();

  function readToolUi(value: unknown): SessionToolUi | undefined {
    const ui = parseToolUi(value);
    if (ui?.requiresReview && ui.reviewRunId) reviewEvidence.add(ui.reviewRunId);
    return ui;
  }

  function observe(record: LifecycleRecord): boolean {
    if (record.type === "run-start") {
      if (runs.has(record.runId)) return false;
      runs.set(record.runId, { runId: record.runId, turnId: record.turnId, startedAt: record.at,
        reviewOnly: record.reviewOnly, reviewConfirmed: record.reviewConfirmed });
      return true;
    }
    const run = runs.get(record.runId);
    if (!run || run.turnId !== record.turnId || run.end) return false;
    switch (record.type) {
      case "stop-requested": run.stopRequested ??= record.reason; break;
      case "run-end": run.end = record; break;
      case "tool-dispatched": dispatched.set(JSON.stringify([record.runId, record.assistantId, record.callId]), record); break;
    }
    return true;
  }

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0) continue;

    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      skipped += 1;
      continue;
    }
    if (!isRecord(value) || !isString(value.type)) {
      skipped += 1;
      continue;
    }

    if (header === null) {
      if (value.type !== "session") {
        skipped += 1;
        continue;
      }
      header = parseHeader(value, file);
      continue;
    }

    switch (value.type) {
      case "message": {
        const message = parseMessage(value.message, header.version >= IMAGE_SESSION_VERSION);
        if (message === null || message.role === "system") {
          skipped += 1;
          continue;
        }
        const parsedMeta = supportsDurableRuns(header.version) && value.meta !== undefined ? messageMetaSchema.safeParse(value.meta) : undefined;
        if (parsedMeta && !parsedMeta.success) skipped += 1;
        const meta = parsedMeta?.data;
        if (meta?.kind === "submission" && message.role === "user" && !message.runtime) {
          if (submissions.has(meta.requestId)) {
            skipped += 1;
            continue;
          }
          submissions.set(meta.requestId, { ...meta, text: message.content });
        }
        if (meta?.kind === "assistant" && meta.final && message.role === "assistant" && !message.toolCalls?.length) {
          if (!observe({ type: "run-end", at: isString(value.at) ? value.at : header.createdAt,
            runId: meta.runId, turnId: meta.turnId, status: "completed", reason: "completed", source: "observed" })) skipped += 1;
        }
        entries.push({ message, ui: readToolUi(value.ui), meta });
        break;
      }

      case "checkpoint": {
        const messages = parseMessageArray(value.messages, header.version >= IMAGE_SESSION_VERSION);
        const selection = modelSelectionSchema.optional().safeParse(value.modelSelection);
        if (messages === null || !selection.success) {
          skipped += 1;
          continue;
        }
        const ui = Array.isArray(value.ui)
          ? value.ui.map(readToolUi)
          : [];
        entries = messages.map((message, index) => ({
          message,
          ui: ui[index] ?? undefined,
        }));
        modelSelection = selection.data ?? modelSelection;
        break;
      }

      case "model-selection": {
        const selection = modelSelectionSchema.safeParse(value.selection);
        if (selection.success) modelSelection = selection.data;
        else skipped += 1;
        break;
      }

      case "policy":
        // Legacy rows: the mode is never restored from a session, so these are
        // ignored rather than parsed.
        break;

      case "session":
        // A repeated header (e.g. from a future append) carries no new state.
        break;

      case "run-start":
      case "run-end":
      case "stop-requested":
      case "tool-dispatched": {
        const record = lifecycleRecordSchema.safeParse(value);
        if (!supportsDurableRuns(header.version) || !record.success || !observe(record.data)) skipped += 1;
        break;
      }

      default:
        skipped += 1;
        break;
    }
  }

  if (header === null) {
    throw new Error(`Not a Cooper session file: ${file}`);
  }

  const damaged = skipped > 0 || !text.endsWith("\n");
  let recoveryNeeded = false;
  const repaired = repairEntries(entries, supportsDurableRuns(header.version) ? (call, assistant) => {
    recoveryNeeded = true;
    const dispatch = dispatched.get(JSON.stringify([assistant.runId, assistant.assistantId, call.id]));
    const end = runs.get(assistant.runId)?.end;
    const recovery = dispatch ? "outcome-unknown" :
      !damaged && end?.source === "observed" && end.phase !== "storage" ? "not-started" : "unconfirmed";
    const content = recovery === "not-started"
      ? "Tool was not executed because the run ended. Check the user's intent before proposing it again."
      : "Tool outcome could not be verified after interruption. Check current state before any action that could repeat its effects.";
    const requiresReview = recovery === "unconfirmed" || (recovery === "outcome-unknown" && dispatch?.mutable !== false);
    if (requiresReview) reviewEvidence.add(assistant.runId);
    return {
      message: { role: "tool", toolCallId: call.id, content, isError: true },
      ui: { toolName: call.name, summary: `${call.name}: ${recovery}`, isError: true, denied: false, durationMs: 0, recovery,
        requiresReview, reviewRunId: assistant.runId },
    };
  } : undefined);
  const messages: Message[] = [];
  const toolUi = new Map<number, SessionToolUi>();

  for (const entry of repaired.entries) {
    const index = messages.length;
    messages.push(entry.message);
    if (entry.message.role === "tool" && entry.ui !== undefined) {
      toolUi.set(index, entry.ui);
    }
  }

  const timeline = [...runs.values()];
  const confirmation = timeline.findLastIndex(({ reviewConfirmed }) => reviewConfirmed);
  const needsReview = timeline.slice(Math.max(0, confirmation)).some(({ runId }) => reviewEvidence.has(runId));
  return {
    header,
    file,
    messages,
    toolUi,
    ...(modelSelection === undefined ? {} : { modelSelection }),
    repaired: skipped + repaired.dropped,
    submissions,
    runs: timeline,
    damaged,
    needsReview,
    recoveryNeeded,
  };
}

/**
 * Appends records to a session. Write failures are returned instead of thrown
 * so a full disk cannot take down an otherwise working conversation.
 */
export class SessionWriter {
  readonly header: SessionHeader;
  readonly file: string;
  private readonly toolUiByCall = new Map<string, SessionToolUi>();
  private separateTrailingRow = false;
  private release?: () => void;
  private activeRun?: { turnId: string; runId: string; assistantId?: string };

  private constructor(header: SessionHeader, file: string) {
    this.header = header;
    this.file = file;
  }

  get id(): string {
    return this.header.id;
  }

  get hasWriteAccess(): boolean {
    return this.header.version === 1 || this.release !== undefined;
  }

  get hasActiveRun(): boolean {
    return this.activeRun !== undefined;
  }

  static create(options: CreateSessionOptions): SessionWriter {
    const cwd = path.resolve(options.cwd);
    const now = options.now ?? new Date();
    const id = options.id ?? newSessionId(now);
    if (!SESSION_ID_PATTERN.test(id)) {
      throw new Error(`Invalid session id "${id}".`);
    }

    const dir = sessionsDir(cwd, options.home);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}${SESSION_FILE_SUFFIX}`);
    const header: SessionHeader = {
      type: "session",
      version: options.version ?? LEGACY_SESSION_VERSION,
      id,
      cwd,
      model: options.model,
      createdAt: now.toISOString(),
    };

    const writer = new SessionWriter(header, file);
    if (supportsDurableRuns(header.version)) writer.release = acquireSessionLock(file);
    try {
      fs.writeFileSync(file, `${JSON.stringify(header)}\n`, {
        encoding: "utf8", flag: "wx", mode: 0o600, flush: supportsDurableRuns(header.version),
      });
      return writer;
    } catch (error) {
      writer.close();
      throw error;
    }
  }

  /** Continues an existing session, seeding tool labels for checkpoints. */
  static from(session: LoadedSession, options: { writeV2?: boolean } = {}): SessionWriter {
    const writer = new SessionWriter(session.header, session.file);
    if (supportsDurableRuns(session.header.version)) {
      if (!options.writeV2) throw new Error("Continue this durable conversation with write access.");
      writer.release = acquireSessionLock(session.file);
    }
    try {
      const current = writer.release ? loadSession(session.file) : session;
      const fd = fs.openSync(session.file, "r");
      try {
        const size = fs.fstatSync(fd).size;
        const last = Buffer.alloc(1);
        writer.separateTrailingRow = size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10;
      } finally {
        fs.closeSync(fd);
      }
      for (const [index, ui] of current.toolUi) {
        const message = current.messages[index];
        if (message?.role === "tool") writer.toolUiByCall.set(message.toolCallId, ui);
      }
      return writer;
    } catch (error) {
      writer.close();
      throw error;
    }
  }

  close(): void {
    const release = this.release;
    this.release = undefined;
    this.activeRun = undefined;
    release?.();
  }

  private append(record: SessionRecord): Error | null {
    try {
      if (supportsDurableRuns(this.header.version) && !this.release) throw new Error("The session writer is closed.");
      const prefix = this.separateTrailingRow ? "\n" : "";
      fs.appendFileSync(this.file, `${prefix}${JSON.stringify(record)}\n`, { encoding: "utf8", flush: supportsDurableRuns(this.header.version) });
      this.separateTrailingRow = false;
      return null;
    } catch (error) {
      // The failed append may have left a partial line. Keep a later terminal
      // record readable even if the underlying storage has recovered.
      if (supportsDurableRuns(this.header.version)) this.separateTrailingRow = true;
      return error instanceof Error ? error : new Error(String(error));
    }
  }

  appendMessage(
    message: Message,
    ui?: SessionToolUi,
    now: Date = new Date(),
    meta?: MessageMeta,
  ): Error | null {
    // The system prompt is rebuilt per run (mode and instructions can change).
    if (message.role === "system") return null;

    const record: SessionMessageRecord = {
      type: "message",
      at: now.toISOString(),
      message,
      ...(supportsDurableRuns(this.header.version) && meta ? { meta } : {}),
    };
    if (message.role === "tool" && ui !== undefined) {
      record.ui = ui;
      this.toolUiByCall.set(message.toolCallId, ui);
    }
    return this.append(record);
  }

  startRun(turnId: string, options: { reviewOnly?: boolean; reviewConfirmed?: boolean; runId?: string } = {}): string {
    if (!supportsDurableRuns(this.header.version) || this.activeRun) throw new Error("Cannot start this session run.");
    const runId = options.runId ?? crypto.randomUUID();
    const error = this.append({ type: "run-start", at: new Date().toISOString(), turnId, runId,
      ...(options.reviewOnly === undefined ? {} : { reviewOnly: options.reviewOnly }),
      ...(options.reviewConfirmed === undefined ? {} : { reviewConfirmed: options.reviewConfirmed }) });
    if (error) throw error;
    this.activeRun = { turnId, runId };
    return runId;
  }

  stopRequested(reason: StopCause): Error | null {
    const run = this.activeRun;
    if (!run) return null;
    return this.append({ type: "stop-requested", at: new Date().toISOString(), turnId: run.turnId, runId: run.runId, reason });
  }

  beforeTool(call: ToolCall, mutable: boolean): void {
    const run = this.activeRun;
    if (!run?.assistantId) throw new Error("Tool dispatch has no persisted assistant call.");
    const error = this.append({ type: "tool-dispatched", at: new Date().toISOString(), turnId: run.turnId,
      runId: run.runId, assistantId: run.assistantId, callId: call.id, toolName: call.name, mutable });
    if (error) throw error;
  }

  endRun(status: RunEnd["status"], reason: RunEnd["reason"], phase?: RunPhase): Error | null {
    const run = this.activeRun;
    if (!run) return null;
    if (phase === "storage") {
      // A write can reach the journal even when reporting failure. Preserve
      // an atomically committed final answer before recording a fallback end.
      try {
        if (loadSession(this.file).runs.some(({ runId, end }) => runId === run.runId && end)) {
          this.activeRun = undefined;
          return null;
        }
      } catch { /* Attempt the terminal write if the journal could not be read. */ }
    }
    const error = this.append({ type: "run-end", at: new Date().toISOString(), turnId: run.turnId, runId: run.runId,
      status, reason, phase, source: "observed" });
    if (!error) this.activeRun = undefined;
    return error;
  }

  recover(session: LoadedSession): Error | null {
    if (!supportsDurableRuns(this.header.version) || session.file !== this.file) throw new Error("Invalid session recovery.");
    const checkpointError = session.recoveryNeeded ? this.append({ type: "checkpoint", action: "recovery", at: new Date().toISOString(),
      messages: session.messages, ui: session.messages.map((_, index) => session.toolUi.get(index) ?? null) }) : null;
    if (checkpointError) return checkpointError;
    for (const run of session.runs) {
      if (run.end) continue;
      const error = this.append({ type: "run-end", at: new Date().toISOString(), turnId: run.turnId, runId: run.runId,
        status: "interrupted", reason: "unknown", source: "recovered" });
      if (error) return error;
    }
    return null;
  }

  appendModelSelection(selection: ModelSelection): Error | null {
    return this.append({ type: "model-selection", at: new Date().toISOString(), selection });
  }

  /**
   * Snapshots the effective transcript after compaction. Earlier message
   * records stay in the file as an audit trail; loading starts from the last
   * checkpoint and replays only what follows it.
   */
  appendCheckpoint(
    action: SessionAction,
    messages: Message[],
    now: Date = new Date(),
    modelSelection?: ModelSelection,
  ): Error | null {
    const body = messages.filter((message) => message.role !== "system");
    const ui = body.map((message) =>
      message.role === "tool"
        ? (this.toolUiByCall.get(message.toolCallId) ?? null)
        : null,
    );
    return this.append({
      type: "checkpoint",
      at: now.toISOString(),
      action,
      messages: body,
      ui,
      ...(modelSelection === undefined ? {} : { modelSelection }),
    });
  }

  /**
   * Records the durable parts of an agent event. Text and reasoning deltas are
   * ephemeral; the assistant message arrives whole in `assistant-done`.
   */
  recordEvent(
    event: AgentEvent,
    messages: Message[],
    now: Date = new Date(),
  ): Error | null {
    switch (event.type) {
      case "assistant-done": {
        const message: Message =
          event.toolCalls.length > 0
            ? {
                role: "assistant",
                content: event.content,
                toolCalls: event.toolCalls,
                ...(event.continuation !== undefined
                  ? { continuation: event.continuation }
                  : event.providerData !== undefined
                    ? { providerData: event.providerData }
                    : {}),
                ...(event.displayReasoning ? { displayReasoning: event.displayReasoning } : {}),
              }
            : {
                role: "assistant",
                content: event.content,
                ...(event.continuation !== undefined
                  ? { continuation: event.continuation }
                  : event.providerData !== undefined
                    ? { providerData: event.providerData }
                    : {}),
                ...(event.displayReasoning ? { displayReasoning: event.displayReasoning } : {}),
              };
        const run = this.activeRun;
        if (!run) return this.appendMessage(message, undefined, now);
        const assistantId = crypto.randomUUID();
        const final = !event.toolCalls.length;
        const error = this.appendMessage(message, undefined, now, {
          kind: "assistant", turnId: run.turnId, runId: run.runId, assistantId, final,
        });
        if (!error) {
          run.assistantId = assistantId;
          if (final) this.activeRun = undefined;
        }
        return error;
      }

      case "tool-end": {
        const run = this.activeRun;
        return this.appendMessage(
          {
            role: "tool",
            toolCallId: event.call.id,
            content: event.result.content,
            ...(event.result.images !== undefined && event.result.images.length > 0
              ? { images: event.result.images }
              : {}),
            ...(event.isError ? { isError: true } : {}),
          },
          {
            toolName: event.call.name,
            summary: event.summary,
            isError: event.isError,
            denied: event.denied,
            durationMs: event.durationMs,
            ...(event.recovery === undefined ? {} : { recovery: event.recovery }),
            ...(run && event.requiresReview ? { requiresReview: true, reviewRunId: run.runId } : {}),
          },
          now,
          run?.assistantId ? { kind: "tool", turnId: run.turnId, runId: run.runId,
            assistantId: run.assistantId, callId: event.call.id } : undefined,
        );
      }

      case "context-compacted":
        return this.appendCheckpoint(event.action, messages, now);

      default:
        return null;
    }
  }
}

export function createSession(options: CreateSessionOptions): SessionWriter {
  return SessionWriter.create(options);
}

/**
 * Resolves an exact id or a unique prefix to a session file path.
 */
export function findSessionFile(dir: string, id: string): string {
  const trimmed = id.trim();
  if (!SESSION_ID_PATTERN.test(trimmed)) {
    throw new Error(`Invalid session id "${id}".`);
  }

  const exact = path.join(dir, `${trimmed}${SESSION_FILE_SUFFIX}`);
  if (fs.existsSync(exact)) return exact;

  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `No session matching "${id}". Run with --sessions to list sessions.`,
      );
    }
    throw error;
  }

  const matches = names.filter(
    (name) =>
      name.endsWith(SESSION_FILE_SUFFIX) &&
      name.slice(0, -SESSION_FILE_SUFFIX.length).startsWith(trimmed),
  );

  if (matches.length === 1) {
    const match = matches[0];
    if (match !== undefined) return path.join(dir, match);
  }
  if (matches.length > 1) {
    throw new Error(
      `Session id "${id}" is ambiguous: ${matches.join(", ")}. Use more characters.`,
    );
  }
  throw new Error(
    `No session matching "${id}". Run with --sessions to list sessions.`,
  );
}

export function resumeSession(options: ResumeSessionOptions): LoadedSession {
  const cwd = path.resolve(options.cwd);
  const dir = sessionsDir(cwd, options.home);
  const session = loadSession(findSessionFile(dir, options.id));
  if (!sameWorkspace(session.header.cwd, cwd)) {
    throw new Error(
      `Session ${session.header.id} belongs to ${session.header.cwd}, not ${cwd}.`,
    );
  }
  return session;
}

function readPrefix(file: string, maxBytes: number): string {
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    const bytes = fs.readSync(fd, buffer, 0, maxBytes, 0);
    const raw = buffer.subarray(0, bytes).toString("utf8");
    if (bytes < maxBytes) return raw;
    // Drop the truncated trailing line to avoid parsing half a record.
    const cut = raw.lastIndexOf("\n");
    return cut === -1 ? "" : raw.slice(0, cut);
  } finally {
    fs.closeSync(fd);
  }
}

function previewOf(text: string): string {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      !isRecord(value) ||
      value.type !== "message" ||
      !isRecord(value.message) ||
      value.message.role !== "user" ||
      !isString(value.message.content) ||
      isRuntimeNoticeKind(value.message.runtime)
    ) {
      continue;
    }
    const flat = value.message.content.replace(/\s+/g, " ").trim();
    if (flat.length > 0) {
      return flat.length > 100 ? `${flat.slice(0, 99)}…` : flat;
    }
  }
  return "(no messages)";
}

/** Session summaries for `--sessions`, newest first. */
export function listSessions(dir: string): SessionSummary[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const summaries: SessionSummary[] = [];
  for (const name of names) {
    if (!name.endsWith(SESSION_FILE_SUFFIX)) continue;
    const file = path.join(dir, name);
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) continue;
      const prefix = readPrefix(file, HEADER_PREFIX_BYTES);
      const firstLine = prefix.split(/\r?\n/, 1)[0] ?? "";
      const headerValue: unknown = JSON.parse(firstLine);
      if (!isRecord(headerValue)) continue;
      const header = parseHeader(headerValue, file);
      summaries.push({
        id: header.id,
        file,
        cwd: header.cwd,
        model: header.model,
        createdAt: header.createdAt,
        updatedAt: stat.mtime.toISOString(),
        preview: previewOf(prefix),
      });
    } catch {
      // A file that is not a valid session should not break the listing.
      continue;
    }
  }

  summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return summaries;
}
