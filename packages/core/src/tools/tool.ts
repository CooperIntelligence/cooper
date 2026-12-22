import { z } from "zod";
import type { JobOwnerScope } from "../jobs.js";
import type { ToolAction } from "../permission/action.js";
import type { ImageBlock, ToolSpec } from "../types.js";

/** What a tool is capable of; a backstop, not the permission decision. */
export type ToolCapability = "read" | "write" | "execute" | "network";

/** True when the tool can change state outside its own process memory. */
export function toolHasEffects(capabilities: readonly ToolCapability[] | undefined): boolean {
  if (capabilities === undefined || capabilities.length === 0) return true;
  return capabilities.some((capability) => capability !== "read");
}

export type ToolContext = {
  /** Absolute path of the workspace the tools are allowed to touch. */
  root: string;
  /** Host policy for read-only tools that touch many workspace-relative paths. Only "allow" is readable. */
  readDecision?: (relativePath: string) => Promise<"allow" | "ask" | "deny">;
  /** Aborts in-flight work when the user interrupts or the host shuts down. */
  signal?: AbortSignal;
  /**
   * Owner-scoped background job access. The host passes a scope bound to the
   * current conversation; tools never derive ownership from model input.
   */
  jobs?: JobOwnerScope;
  /**
   * Whether the current model route accepts image input. Tools that return
   * images must fall back to a deterministic text result when false.
   */
  imageInput?: boolean;
  /** Overrides the Cooper home anchor for the attachment store; tests isolate it. */
  attachmentHome?: string;
};

export type ToolResult = {
  content: string;
  /** Image blocks shown to the model after the text, when the route allows it. */
  images?: ImageBlock[];
  isError?: boolean;
};

/**
 * A side-effect-free description of what a call will do, shown to the user
 * before they approve it. Carrying the before/after text (rather than a
 * pre-rendered diff) keeps the rendering decision in the host.
 */
export type ToolPreview =
  | {
      kind: "diff";
      path: string;
      before: string;
      after: string;
      createsFile?: boolean;
      /** Checks that the effect shown is still current before execution. */
      revalidate?: () => Promise<boolean>;
    }
  | {
      kind: "command";
      shell: string;
      executable: string;
      cwd: string;
      command: string;
      description: string;
      /**
       * Extra consequence the user must see before approving, e.g. that an
       * over-limit command keeps running as a background job.
       */
      note?: string;
      outbound?: boolean;
      /** Checks that the working directory still resolves to the previewed path. */
      revalidate?: () => Promise<boolean>;
    }
  | { kind: "text"; title: string; text: string }
  | { kind: "unavailable"; reason: string }
  | { kind: "invalid"; reason: string };

export type Tool<S extends z.ZodType = z.ZodType> = {
  name: string;
  /** Legacy names accepted by the agent dispatcher and omitted from the model's tool list. */
  aliases?: readonly string[];
  description: string;
  inputSchema: S;
  /**
   * Raw JSON Schema for tools whose schema comes from outside (MCP). When
   * present, it is sent to the model verbatim instead of deriving one from
   * `inputSchema`; `inputSchema` is then a permissive parser and the external
   * server performs authoritative validation.
   */
  jsonSchema?: Record<string, unknown>;
  /**
   * What the tool is allowed to do. Tools that include "write", "execute", or
   * "network" are approval-gated; read-only tools run without asking. The permission
   * policy treats missing capabilities as dangerous (fail closed).
   */
  capabilities: readonly ToolCapability[];
  actionOf?(input: z.infer<S>): ToolAction;
  /** Short, human-readable description of a call, shown in approvals and the UI. */
  summarize?(input: z.infer<S>): string;
  /**
   * Optional preview of the effect. Must not modify anything, and may return
   * undefined when a preview would be misleading or too expensive.
   */
  preview?(
    input: z.infer<S>,
    ctx: ToolContext,
  ): Promise<ToolPreview | undefined> | ToolPreview | undefined;
  /** The approved preview, when present, belongs to this invocation only. */
  execute(input: z.infer<S>, ctx: ToolContext, approvedPreview?: ToolPreview): Promise<ToolResult>;
};

export function toToolSpec<S extends z.ZodType>(tool: Tool<S>): ToolSpec {
  const schema: Record<string, unknown> = tool.jsonSchema
    ? { ...tool.jsonSchema }
    : (z.toJSONSchema(tool.inputSchema) as Record<string, unknown>);
  // Some providers reject unknown top-level keywords. Clone first so a raw
  // schema shared with an external server is never mutated.
  delete schema.$schema;
  return {
    name: tool.name,
    description: tool.description,
    parameters: schema,
  };
}
