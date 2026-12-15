import type { ToolStatus } from "./ui-types.js";
import { webFetchOutput } from "./web-fetch-view.js";

/**
 * Successful reads are already visible in the approval summary and their
 * bodies only compete with state-changing results in the transcript. Keep
 * failures visible, and leave every other tool's outcome untouched.
 */
const READ_TOOL_NAMES = new Set(["read", "read_file"]);

export function toolDisplayOutput(
  name: string,
  output: string,
  status: ToolStatus,
): string | undefined {
  if (status === "ok" && READ_TOOL_NAMES.has(name)) return undefined;
  return webFetchOutput(name, output);
}
