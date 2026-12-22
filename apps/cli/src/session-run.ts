import { randomUUID } from "node:crypto";
import { isDurableSessionVersion, loadSession, type AgentEvent, type LoadedSession, type Message, type RunPhase, type SessionWriter, type ToolCall } from "@cooper/core";

export function requireReadySession(session: LoadedSession): void {
  if (!isDurableSessionVersion(session.header.version)) return;
  const submission = [...session.submissions.values()].at(-1);
  const latest = session.runs.findLast(({ turnId }) => turnId === submission?.turnId);
  if (session.damaged || session.needsReview || (submission && (latest?.end?.status !== "completed" || latest.reviewOnly))) {
    throw new Error("Open this conversation in Cooper Desktop to recover its last turn.");
  }
}

export function persistRunRecord(error: Error | null): void {
  if (error) throw error;
}

/** v2 CLI runs use the same journal and dispatch barrier as Desktop. */
export class CliSessionRun {
  readonly runId: string;
  private phase: RunPhase = "model";
  private stopped = false;

  constructor(private readonly writer: SessionWriter, messages: Message[], runId?: string) {
    const turnId = randomUUID();
    for (const message of messages.slice(0, -1)) persistRunRecord(writer.appendMessage(message));
    persistRunRecord(writer.appendMessage(messages.at(-1)!, undefined, undefined,
      { kind: "submission", requestId: randomUUID(), turnId }));
    this.runId = writer.startRun(turnId, runId === undefined ? {} : { runId });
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

  finish(failed: boolean): Error | null {
    if (this.stopped) return this.writer.endRun("stopped", "user-stop", this.phase);
    if (!failed) return null;
    const reason = this.phase === "storage" ? "storage-error" : this.phase === "tool" ? "tool-error" : "provider-error";
    return this.writer.endRun("failed", reason, this.phase);
  }
}

export function reloadReadySession(writer: SessionWriter): LoadedSession {
  const current = loadSession(writer.file);
  requireReadySession(current);
  return current;
}
