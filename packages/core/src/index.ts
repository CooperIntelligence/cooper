import type { Tool } from "./tools/tool.js";
import { fileTools } from "./tools/fs.js";
import { createRunCommandTool, runCommandTool, type CommandShell } from "./tools/shell.js";
import { jobTools } from "./tools/job.js";
import { webFetchTool } from "./tools/web-fetch.js";
import { viewImageTool } from "./tools/image.js";

export * from "./types.js";
export * from "./agent.js";
export * from "./jobs.js";
export * from "./metrics.js";
export * from "./permission/action.js";
export * from "./permission/ask.js";
export * from "./permission/config.js";
export * from "./permission/files.js";
export * from "./permission/grants.js";
export * from "./permission/mode.js";
export * from "./permission/preset.js";
export * from "./permission/rules.js";
export * from "./permission/decide.js";
export * from "./permission/contain.js";
export * from "./reviewer.js";
export * from "./runtime-notice.js";
export * from "./model-selection.js";
export * from "./provider/types.js";
export * from "./provider/model-request.js";
export * from "./provider/openai-compatible.js";
export * from "./provider/openai-responses.js";
export * from "./provider/anthropic.js";
export * from "./tools/tool.js";
export * from "./tools/paths.js";
export * from "./tools/fs.js";
export * from "./tools/image.js";
export * from "./attachments.js";
export * from "./tools/shell.js";
export * from "./tools/job.js";
export * from "./tools/skill.js";
export * from "./tools/web-fetch.js";
export * from "./tools/web-search.js";
export * from "./context/estimator.js";
export * from "./context/groups.js";
export * from "./context/prune.js";
export * from "./context/summarize.js";
export * from "./session-title.js";
export * from "./context/budget.js";
export * from "./context/window.js";
export * from "./home.js";
export * from "./instructions.js";
export * from "./skills.js";
export * from "./session.js";
export { hasSessionLocks, sessionWriterBusy, SessionBusyError, SessionUnavailableError } from "./session-lock.js";
export { formatRunErrorDetail, RUN_ERROR_DETAIL_MAX_CHARS } from "./session-run.js";
export type { RunEnd, RunPhase, RunReason, RunStatus, SessionRun, StopCause } from "./session-run.js";
export * from "./mcp/config.js";
export * from "./mcp/resources.js";
export * from "./mcp/tool.js";
export * from "./mcp/client.js";
export * from "./diff.js";

/** Tools available without optional service credentials. */
export const allTools: Tool[] = [...fileTools, viewImageTool, runCommandTool, ...jobTools, webFetchTool];

export function createBuiltinTools(shell: CommandShell): Tool[] {
  return [...fileTools, viewImageTool, createRunCommandTool(shell), ...jobTools, webFetchTool];
}
