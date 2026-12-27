import {
  isRuntimeNotice,
  toolCallIndex,
  type LoadedSession,
} from "@cooper/core";
import { createMarkdownFormatter } from "./markdown.js";
import { splitContent } from "./stream-lines.js";
import { toolDisplayOutput } from "./tool-output.js";
import type { ToolStatus, UiItem } from "./ui-types.js";

/** Context-compaction replacements are context, not something the user typed. */
const SUMMARY_STUB = /^\[Earlier conversation summary/;
const TRUNCATE_STUB = /^\[\d+ earlier messages were dropped/;

function isContextStub(content: string): boolean {
  return SUMMARY_STUB.test(content) || TRUNCATE_STUB.test(content);
}

/** Keep a resumed stub readable without dumping a whole summary into Static. */
function stubText(content: string): string {
  const lines = content.split(/\r?\n/);
  const shown = lines.slice(0, 6);
  if (lines.length > shown.length) shown.push("…");
  return shown.join("\n");
}

function reasoningPreview(text: string, maxChars = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars - 1)}…` : flat;
}

/**
 * Rebuilds the visible transcript for a resumed session. Completed-turn display
 * reasoning comes from `Message.displayReasoning` (never from continuation);
 * tool rows use the recorded display metadata, falling back to the assistant
 * call when an older record has none.
 */
export function buildResumeView(
  session: LoadedSession,
  startId: number,
  options: { showReasoning?: boolean } = {},
): { items: UiItem[]; nextId: number } {
  let id = startId;
  const items: UiItem[] = [];
  const calls = toolCallIndex(session.messages);

  for (let index = 0; index < session.messages.length; index += 1) {
    const message = session.messages[index];
    if (message === undefined) continue;

    if (message.role === "user") {
      if (isRuntimeNotice(message)) continue;
      if (isContextStub(message.content)) {
        items.push({
          id: id++,
          kind: "notice",
          tone: "info",
          text: stubText(message.content),
        });
      } else {
        items.push({ id: id++, kind: "user", text: message.content });
      }
      continue;
    }

    if (message.role === "assistant") {
      if (message.displayReasoning) {
        if (options.showReasoning) {
          for (const line of message.displayReasoning.split(/\r?\n/)) {
            if (line.trim()) items.push({ id: id++, kind: "reasoning-line", text: line });
          }
        } else {
          items.push({ id: id++, kind: "reasoning-line", text: reasoningPreview(message.displayReasoning) });
        }
      }
      if (message.content.length === 0) continue;
      const formatLine = createMarkdownFormatter();
      let first = true;
      for (const text of splitContent(message.content)) {
        const line = formatLine(text);
        if (line === null) continue;
        items.push({
          id: id++,
          kind: "assistant-line",
          line,
          first,
        });
        first = false;
      }
      continue;
    }

    // Loaded histories never contain system messages, but the Message union
    // still has to be narrowed for the compiler.
    if (message.role !== "tool") continue;

    const ui = session.toolUi.get(index);
    const call = calls.get(message.toolCallId);
    const name = ui?.toolName ?? call?.name ?? "tool";
    const summary =
      ui?.summary ??
      (call !== undefined
        ? `${call.name} ${call.arguments.replace(/\s+/g, " ").trim()}`
        : name);
    const status: ToolStatus = ui?.denied
      ? "denied"
      : (ui?.isError ?? message.isError)
        ? "error"
        : "ok";

    items.push({
      id: id++,
      kind: "tool",
      name,
      summary,
      status,
      output: toolDisplayOutput(name, message.content, status),
      durationMs: ui?.durationMs,
    });
  }

  return { items, nextId: id };
}
