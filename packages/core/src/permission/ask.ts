import type { ProviderCost, TokenUsage } from "../provider/types.js";
import type { ToolPreview, ToolContext } from "../tools/tool.js";
import type { Message } from "../types.js";
import type { Action } from "./action.js";

export type AskVerdict = "allow" | "deny" | "ask";

/** What the approval surface may answer. */
export type ApprovalOutcome = "allow" | "allow-session" | "deny";

/**
 * Accounting for one resolver call. The verdict is the decision; this is what
 * the ledger needs to bill the model call that produced it.
 */
export type ReviewCall = {
  model: string;
  durationMs: number;
  usage?: TokenUsage;
  /** Cost exactly as the provider reported it, when the body carried one. */
  cost?: ProviderCost;
};

export type AskReview = {
  decision: AskVerdict;
  reason: string;
  /** Present when a model call actually produced this verdict. */
  call?: ReviewCall;
};

/**
 * Answers an `ask` decision on the user's behalf.
 *
 * It only ever sees one proposed action plus the evidence needed to judge it;
 * it cannot see the conversation's intent beyond recent user messages, and it
 * cannot turn a `deny` from `decide()` into an allow. `ask` means "I cannot
 * decide" and Auto treats it as a denial, never as a prompt to the user.
 */
export type AskResolver = (input: AskResolverInput) => Promise<AskReview>;

export type AskResolverInput = {
  callId: string;
  toolName: string;
  /** Human-readable description produced by the tool's summarize(). */
  summary: string;
  /** Parsed tool input, capped before it reaches the reviewer. */
  input: unknown;
  action: Action;
  preview?: ToolPreview;
  messages: readonly Message[];
  context: ToolContext;
};
