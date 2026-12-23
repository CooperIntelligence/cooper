import { randomUUID } from "node:crypto";
import { isDurableSessionVersion, loadSession, type AgentEvent, type LoadedSession, type Message, type RunPhase, type SessionWriter, type ToolCall } from "@cooper/core";

export function requireReadySession(session: LoadedSession): void {
  if (!isDurableSessionVersion(session.header.version)) return;
  const submission = [...session.submissions.values()].at(-1);
  const latest = session.runs.findLast(({ turnId }) => turnId === submission?.turnId);
  const end = latest?.end;
  // A headless run cannot answer an interactive recovery review. TUI uses
  // prepareCliSession() and recovers its own interrupted runs instead.
  const settled = end?.status === "completed" ||
    (end?.source === "observed" && end.phase !== undefined && end.phase !== "storage" &&
      (end.status === "stopped" || end.status === "limit-reached" || end.status === "failed"));
  if (session.damaged || session.needsReview ||
      (submission && (!settled || latest?.reviewOnly === true))) {
    throw new Error("This session needs an interactive recovery review in the Cooper CLI.");
  }
}

export function persistRunRecord(error: Error | null): void {
  if (error) throw error;
}

export type CliRecoveryState = "ready" | "review" | "reviewed" | "blocked";
export type PreparedCliSession = {
  session: LoadedSession;
  state: CliRecoveryState;
  /** The interrupted logical turn a review run must continue. */
  reviewTurnId?: string;
  message?: string;
};

function latestSubmissionRun(session: LoadedSession) {
  const submission = [...session.submissions.values()].at(-1);
  return {
    submission,
    latest: session.runs.findLast(({ turnId }) => turnId === submission?.turnId),
  };
}

/** What the next CLI turn may do with a loaded durable session. */
export function recoveryStateOf(session: LoadedSession): CliRecoveryState {
  if (!isDurableSessionVersion(session.header.version)) return "ready";
  if (session.damaged) return "blocked";
  if (!session.needsReview) return "ready";
  const { latest } = latestSubmissionRun(session);
  return latest?.reviewOnly === true && latest.end?.status === "completed" ? "reviewed" : "review";
}

/**
 * Loads a durable session under its writer lock and takes ownership of the
 * interrupted state: ends runs the previous process left open and writes the
 * recovery checkpoint. Returns whether the next turn is ordinary, must first
 * run a read-only review, is the explicit confirmation after that review, or
 * cannot proceed in this CLI.
 */
export function prepareCliSession(writer: SessionWriter): PreparedCliSession {
  let session = loadSession(writer.file);
  if (writer.hasWriteAccess && (session.recoveryNeeded || session.runs.some(({ end }) => !end))) {
    persistRunRecord(writer.recover(session));
    session = loadSession(writer.file);
  }
  const state = recoveryStateOf(session);
  if (state === "blocked") {
    return { session, state, message: "This session log is damaged. Start a new conversation with /clear or resume another session." };
  }
  if (state === "ready") return { session, state };
  const { submission } = latestSubmissionRun(session);
  return { session, state, ...(submission === undefined ? {} : { reviewTurnId: submission.turnId }) };
}

export type CliSessionRunOptions =
  | string
  | {
      runId?: string;
      /** Continue this logical turn instead of recording a new submission. */
      turnId?: string;
      reviewOnly?: boolean;
      reviewConfirmed?: boolean;
    };

/** v2 CLI runs use the same journal and dispatch barrier as Desktop. */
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
      // A recovery review extends the interrupted turn; it must not record
      // the synthetic runtime message as a fresh user submission.
      for (const message of messages) persistRunRecord(writer.appendMessage(message));
    }
    this.runId = writer.startRun(turnId, {
      ...(settings.runId === undefined ? {} : { runId: settings.runId }),
      ...(settings.reviewOnly === undefined ? {} : { reviewOnly: settings.reviewOnly }),
      ...(settings.reviewConfirmed === undefined ? {} : { reviewConfirmed: settings.reviewConfirmed }),
    });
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
  const prepared = prepareCliSession(writer);
  if (prepared.state === "blocked") throw new Error(prepared.message ?? "This session cannot be continued.");
  if (prepared.state !== "ready") {
    throw new Error("This session needs an interactive recovery review in the Cooper CLI. Run cooper without -p and send a message to review it, or start a new session.");
  }
  return prepared.session;
}
