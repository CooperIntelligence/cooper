/**
 * UI-agnostic message and tool types shared by every surface (TUI, desktop, server).
 */

import type { Continuation } from "./provider/continuation.js";

export type ToolCall = {
  id: string;
  name: string;
  /** Raw JSON string as produced by the model. */
  arguments: string;
};

/**
 * Legacy opaque per-provider continuation data. New code writes
 * `Message.continuation`; this field is read only so older session files can
 * still be resumed.
 */
export type ProviderData = Record<string, unknown>;

/**
 * Host-authored context that is model-visible but must never be presented as
 * user input. `permission-mode` carries the latest permission mode notice.
 */
export type RuntimeNoticeKind = "permission-mode" | "skill" | "recovery";

export type ImageMediaType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

/**
 * A reference to an immutable image attachment. Image bytes never live in a
 * message or session record; adapters resolve the ref when building a request.
 */
export type ImageAttachmentRef = {
  /** SHA-256 of the stored bytes; the address in the attachment store. */
  id: string;
  mediaType: ImageMediaType;
  bytes: number;
  width: number;
  height: number;
};

/** Model-visible image content block. Only tool results carry these today. */
export type ImageBlock = {
  type: "image";
  ref: ImageAttachmentRef;
  name?: string;
};

export type Message =
  | { role: "system"; content: string }
  | { role: "user"; content: string; runtime?: RuntimeNoticeKind }
  | {
      role: "assistant";
      content: string;
      toolCalls?: ToolCall[];
      /** Protocol state that must be replayed to the same provider. */
      continuation?: Continuation;
      /** Legacy continuation data read from older sessions. */
      providerData?: ProviderData;
      /**
       * Display-only reasoning from the completed attempt, persisted for session
       * transcript replay. Adapters must not send it on the wire; it never acts
       * as continuation and is not counted in wire token estimates.
       */
      displayReasoning?: string;
    }
  | {
      role: "tool";
      toolCallId: string;
      content: string;
      /** Image blocks attached to the tool result, ordered after the text. */
      images?: ImageBlock[];
      isError?: boolean;
    };

export type ToolSpec = {
  name: string;
  description: string;
  /** JSON Schema object describing the tool input. */
  parameters: Record<string, unknown>;
};
