import fs from "node:fs";
import {
  DEFAULT_TITLE_TIMEOUT_MS,
  buildTitleMessages,
  parseTitleCompletion,
  readSessionTitle,
  writeSessionTitle,
  type ProviderCost,
  type SessionTitleRecord,
  type TokenUsage,
} from "@cooper/core";
import type { ResolvedAuxiliaryTarget } from "./auxiliary.js";

export type SessionTitleOutcome =
  | { status: "written"; title: string; record: SessionTitleRecord }
  | {
      status: "fallback";
      reason: "already-titled" | "unavailable" | "empty" | "pinned" | "session-missing";
    };

type TitleTarget = Pick<ResolvedAuxiliaryTarget, "provider" | "model" | "reasoningEffort" | "maxOutputTokens">;

/**
 * Generate one experimental session title via a resolved `title` slot target.
 *
 * Never blocks or mutates the main conversation: uses `purpose: "title"`, `tools: []`,
 * reads only `done.message.content`, and writes only `<id>.title.json` after checking
 * that `<id>.jsonl` exists and is not user-pinned. On timeout, abort, provider error,
 * or empty/unusable output it returns `"fallback"` (caller keeps `preview`) and NEVER
 * retries on another model or provider.
 */
export async function generateSessionTitle(
  target: TitleTarget,
  sessionFile: string,
  firstUserText: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<SessionTitleOutcome> {
  if (!firstUserText.trim() || !fs.existsSync(sessionFile)) {
    return { status: "fallback", reason: "session-missing" };
  }
  const existing = readSessionTitle(sessionFile);
  if (existing && (existing.source === "user" || existing.source === "model")) {
    return { status: "fallback", reason: "already-titled" };
  }

  const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TITLE_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

  let content = "";
  let finishReason: string | null = null;
  let toolCallsCount = 0;
  let usage: TokenUsage | undefined;
  let cost: ProviderCost | undefined;
  let completed = false;

  try {
    for await (const event of target.provider.stream({
      model: target.model,
      messages: buildTitleMessages(firstUserText),
      tools: [],
      purpose: "title",
      reasoningEffort: target.reasoningEffort,
      maxOutputTokens: target.maxOutputTokens,
      signal,
    })) {
      signal.throwIfAborted();
      if (event.type !== "done") continue;
      completed = true;
      content = event.message.content;
      finishReason = event.finishReason;
      toolCallsCount = event.message.toolCalls?.length ?? 0;
      usage = event.usage;
      cost = event.cost;
    }
  } catch {
    return { status: "fallback", reason: "unavailable" };
  }

  if (!completed || signal.aborted) return { status: "fallback", reason: "unavailable" };
  const clean = parseTitleCompletion({ content, finishReason, toolCallsCount });
  if (!clean) return { status: "fallback", reason: "empty" };

  const pinned = readSessionTitle(sessionFile);
  if (pinned?.source === "user") return { status: "fallback", reason: "pinned" };

  try {
    const record = writeSessionTitle(sessionFile, {
      title: clean,
      source: "model",
      model: target.model,
      ...(usage !== undefined ? { usage } : {}),
      ...(cost !== undefined ? { cost } : {}),
    });
    if (!record) return { status: "fallback", reason: "session-missing" };
    if (record.source === "user") return { status: "fallback", reason: "pinned" };
    return { status: "written", title: record.title, record };
  } catch {
    return { status: "fallback", reason: "unavailable" };
  }
}
