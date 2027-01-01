import { randomUUID } from "node:crypto";
import { formatRunErrorDetail, formatSessionRecoveryNotice, loadSession, sessionBackupFile, type AgentEvent, type LoadedSession, type Message, type RunPhase, type SessionWriter, type ToolCall } from "@cooper/core";

export function persistRunRecord(error: Error | null): void {
  if (error) throw error;
}

export type PreparedCliSession = {
  session: LoadedSession;
  /** Non-blocking summary of what recovery repaired, when anything changed. */
  notice?: string;
};

/**
 * Recovers a durable session while the caller holds its writer lock. Physical
 * tail truncation and recovery checkpoints are written here — never on a plain
 * read — and a clean session is left byte-for-byte untouched.
 */
export function prepareCliSession(writer: SessionWriter): PreparedCliSession {
  if (!writer.hasWriteAccess) {
    throw new Error("This session is not writable. Use /resume or /clear to start a new conversation.");
  }
  const before = loadSession(writer.file);
  const notice = formatSessionRecoveryNotice(before, before.integrity.cutTail ? sessionBackupFile(before.file) : undefined);
  persistRunRecord(writer.recover(before));
  return { session: loadSession(writer.file), ...(notice === undefined ? {} : { notice }) };
}

export type CliSessionRunOptions = string | {
  runId?: string;
  /** Continue this logical turn instead of recording a new submission. */
  turnId?: string;
};

/** Durable CLI runs use the same journal and dispatch barrier as Desktop. */
export class CliSessionRun {
  readonly runId: string;
  private phase: RunPhase = "model";
  private stopped = false;

  constructor(private readonly writer: SessionWriter, messages: Message[], options: CliSessionRunOptions = {}) {
    const settings = typeof options === "string" ? { runId: options } : options;
    const turnId = settings.turnId ?? randomUUID();
    if (settings.turnId === undefined) {
      for (const message of messages.slice(0, -1)) persistRunRecord(writer.appendMessage(message));
      persistRunRecord(writer.appendMessage(messages.at(-1)!, undefined, undefined,
        { kind: "submission", requestId: randomUUID(), turnId }));
    } else {
      for (const message of messages) persistRunRecord(writer.appendMessage(message));
    }
    this.runId = writer.startRun(turnId, settings.runId === undefined ? {} : { runId: settings.runId });
  }

  beforeTool = (call: ToolCall, mutable: boolean): void => {
    this.phase = "storage";
    this.writer.beforeTool(call, mutable);
    this.phase = "tool";
  };

  awaitingApproval(): void {
    this.phase = "approval";
  }

  /** The prompt was answered; the tool is executing again. */
  resumeTool(): void {
    if (this.phase === "approval") this.phase = "tool";
  }

  failureReason(): "storage-error" | "tool-error" | "provider-error" {
    return this.phase === "storage" ? "storage-error" : this.phase === "tool" ? "tool-error" : "provider-error";
  }

  record(event: AgentEvent, messages: Message[]): void {
    if (event.type === "turn-start") this.phase = "model";
    if (event.type === "max-turns") {
      persistRunRecord(this.writer.endRun("limit-reached", "limit-reached", this.phase));
    }
    const error = this.writer.recordEvent(event, messages);
    if (error) {
      this.phase = "storage";
      throw error;
    }
  }

  requestStop(): Error | null {
    this.stopped = true;
    return this.writer.stopRequested("user-stop");
  }

  finish(failed: boolean, error?: unknown, apiKey?: string): Error | null {
    if (this.stopped) return this.writer.endRun("stopped", "user-stop", this.phase);
    if (!failed) return null;
    const reason = this.phase === "storage" ? "storage-error" : this.phase === "tool" ? "tool-error" : "provider-error";
    return this.writer.endRun("failed", reason, this.phase, error === undefined ? undefined : formatRunErrorDetail(error, apiKey));
  }
}
