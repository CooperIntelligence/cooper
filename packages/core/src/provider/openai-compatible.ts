import { createHash } from "node:crypto";
import OpenAI from "openai";
import type {
  ChatCompletionAssistantMessageParam,
  ChatCompletionContentPart,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import type { Message, ToolCall } from "../types.js";
import { appendImagePlaceholders, imageAttachmentDataUrl, imagePlaceholder } from "../attachments.js";
import { estimateImageTokens, estimateTextTokens, estimateToolSpecTokens } from "../context/estimator.js";
import { modelOptionsForRequest } from "./types.js";
import type {
  ChatRequest,
  ModelRequestOptions,
  Provider,
  ProviderCost,
  ProviderEvent,
  TokenUsage,
} from "./types.js";
import {
  hashAssistantFields,
  type Continuation,
  type ContinuationOwner,
} from "./continuation.js";

export type OpenAICompatibleOptions = {
  apiKey: string;
  /** Base URL without the /chat/completions suffix. */
  baseURL?: string;
  headers?: Record<string, string>;
  modelOptions?: ModelRequestOptions;
  /** Route declares image input support (`imageInput: true`). */
  imageInput?: boolean;
  attachmentHome?: string;
};

type OpenAIReasoningPayload = {
  field?: "reasoning_content" | "reasoning";
  reasoningContent?: string;
  reasoningDetails?: unknown[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type OpenAIMessageOptions = {
  /** Route declares image input support. Text-only routes keep placeholders. */
  imageInput?: boolean;
  /** False during token estimation: omit base64 parts and count image tokens separately. */
  includeImages?: boolean;
  attachmentHome?: string;
};

function toOpenAIAssistant(
  message: Extract<Message, { role: "assistant" }>,
  owner?: ContinuationOwner,
): ChatCompletionAssistantMessageParam {
  const result: ChatCompletionAssistantMessageParam = {
    role: "assistant",
    content: message.content || null,
  };
  if (message.toolCalls?.length) {
    result.tool_calls = message.toolCalls.map((call) => ({
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: call.arguments },
    }));
  }

  const continuation = message.continuation;
  if (
    owner !== undefined &&
    continuation !== undefined &&
    continuation.stale !== true &&
    continuation.protocol === "openai-chat" &&
    continuation.endpoint === owner.endpoint &&
    continuation.model === owner.model &&
    continuation.messageAnchor ===
      hashAssistantFields(message.content, message.toolCalls)
  ) {
    const payload = isRecord(continuation.payload)
      ? (continuation.payload as OpenAIReasoningPayload)
      : undefined;
    if (typeof payload?.reasoningContent === "string" && payload.reasoningContent.length > 0) {
      const field =
        payload.field === "reasoning" ? "reasoning" : "reasoning_content";
      (result as unknown as Record<string, unknown>)[field] =
        payload.reasoningContent;
    }
    if (
      Array.isArray(payload?.reasoningDetails) &&
      payload.reasoningDetails.length > 0
    ) {
      (result as unknown as Record<string, unknown>).reasoning_details =
        payload.reasoningDetails;
    }
  }
  return result;
}

/**
 * Builds the wire messages without mutating `messages`. An assistant message
 * replays its continuation only when the protocol, endpoint, model, and visible
 * message still match. Tool results stay contiguous after their assistant call;
 * when `imageInput` is true their images follow the whole tool group in one
 * synthesized user message instead of `role: "tool"`. During token estimation
 * (`includeImages: false`) no attachment bytes are read and image tokens come
 * from `estimateImageTokens`.
 */
export function toOpenAIMessages(
  messages: Message[],
  owner?: ContinuationOwner,
  options: OpenAIMessageOptions = {},
): ChatCompletionMessageParam[] {
  return projectOpenAIMessages(messages, owner, options).wire;
}

function projectOpenAIMessages(
  messages: Message[],
  owner?: ContinuationOwner,
  options: OpenAIMessageOptions = {},
): { wire: ChatCompletionMessageParam[]; imageTokens: number } {
  const sendImages = options.imageInput === true;
  const withDataUrls = options.includeImages !== false;
  const attachmentOptions = {
    ...(options.attachmentHome === undefined ? {} : { home: options.attachmentHome }),
  };
  const wire: ChatCompletionMessageParam[] = [];
  let imageTokens = 0;
  let callOrder = new Map<string, number>();

  for (let index = 0; index < messages.length;) {
    const message = messages[index]!;
    if (message.role !== "tool") {
      if (message.role === "system") wire.push({ role: "system", content: message.content });
      else if (message.role === "user") wire.push({ role: "user", content: message.content });
      else {
        if (message.toolCalls?.length) {
          callOrder = new Map(message.toolCalls.map((call, position) => [call.id, position]));
        }
        wire.push(toOpenAIAssistant(message, owner));
      }
      index += 1;
      continue;
    }

    const group: { message: Extract<Message, { role: "tool" }>; position: number }[] = [];
    while (index < messages.length && messages[index]!.role === "tool") {
      group.push({ message: messages[index] as Extract<Message, { role: "tool" }>, position: index });
      index += 1;
    }

    for (const { message: toolMessage } of group) {
      wire.push({
        role: "tool",
        tool_call_id: toolMessage.toolCallId,
        content:
          sendImages || toolMessage.images === undefined
            ? toolMessage.content
            : appendImagePlaceholders(
                toolMessage.content,
                toolMessage.images,
                "not sent: this protocol cannot attach images to tool results",
              ),
      });
    }

    if (!sendImages) continue;
    const withImages = group
      .filter(({ message }) => (message.images?.length ?? 0) > 0)
      .sort(
        (left, right) =>
          (callOrder.get(left.message.toolCallId) ?? Number.MAX_SAFE_INTEGER) -
            (callOrder.get(right.message.toolCallId) ?? Number.MAX_SAFE_INTEGER) ||
          left.position - right.position,
      );
    if (withImages.length === 0) continue;

    const content: ChatCompletionContentPart[] = [];
    for (const { message: toolMessage } of withImages) {
      const images = toolMessage.images!;
      content.push({
        type: "text",
        text:
          `Images returned by tool call ${toolMessage.toolCallId}:\n` +
          images.map((image) => `- ${imagePlaceholder(image)}`).join("\n"),
      });
      for (const image of images) {
        imageTokens += estimateImageTokens(image);
        if (withDataUrls) {
          content.push({
            type: "image_url",
            image_url: { url: imageAttachmentDataUrl(image.ref, attachmentOptions) },
          });
        }
      }
    }
    wire.push({ role: "user", content });
  }

  return { wire, imageTokens };
}

/** Some OpenAI-compatible endpoints reject unknown request fields. */
function rejectsStreamOptions(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = (error as { status?: number }).status;
  if (status !== undefined && status !== 400 && status !== 422) return false;
  return /stream_options|include_usage/i.test(error.message);
}

/**
 * OpenRouter and some gateways send structured reasoning as an array of
 * blocks. Streaming deltas may carry an `index`; merge by index when present,
 * otherwise append. The array is replayed verbatim, so preserving its order is
 * required.
 */
function mergeReasoningDetails(target: unknown[], incoming: unknown): void {
  if (!Array.isArray(incoming)) return;
  for (const part of incoming) {
    if (isRecord(part) && typeof part.index === "number") {
      const index = part.index;
      const existing = target[index];
      target[index] =
        isRecord(existing) && isRecord(part)
          ? { ...existing, ...part }
          : part;
    } else {
      target.push(part);
    }
  }
}

/**
 * Works with OpenAI and any endpoint that implements the OpenAI chat
 * completions streaming protocol (DeepSeek, Moonshot, GLM, OpenRouter...).
 */
export class OpenAICompatibleProvider implements Provider {
  private readonly client: OpenAI;
  private readonly endpoint: string;
  private usageSupported = true;

  constructor(private readonly options: OpenAICompatibleOptions) {
    this.client = new OpenAI({
      apiKey: options.apiKey,
      baseURL: options.baseURL,
      defaultHeaders: options.headers,
      maxRetries: 0,
    });
    this.endpoint = createHash("sha256")
      .update(options.baseURL ?? "https://api.openai.com/v1")
      .digest("hex");
  }

  private projectMessages(request: ChatRequest, includeImages: boolean) {
    return projectOpenAIMessages(
      request.messages,
      {
        protocol: "openai-chat",
        endpoint: this.endpoint,
        model: request.model,
      },
      {
        imageInput: this.options.imageInput === true,
        includeImages,
        ...(this.options.attachmentHome === undefined ? {} : { attachmentHome: this.options.attachmentHome }),
      },
    );
  }

  private wireMessages(request: ChatRequest) {
    return this.projectMessages(request, true).wire;
  }

  estimateInputTokens(request: ChatRequest): number {
    const { wire, imageTokens } = this.projectMessages(request, false);
    return estimateTextTokens(JSON.stringify(wire)) + estimateToolSpecTokens(request.tools) + imageTokens;
  }

  private create(request: ChatRequest, includeUsage: boolean) {
    const model = modelOptionsForRequest(request, this.options.modelOptions);
    const effort = model?.reasoningEffort;
    return this.client.chat.completions.create(
      {
        model: request.model,
        messages: this.wireMessages(request),
        tools:
          request.tools.length > 0
            ? request.tools.map((tool) => ({
                type: "function" as const,
                function: {
                  name: tool.name,
                  description: tool.description,
                  parameters: tool.parameters,
                },
              }))
            : undefined,
        stream: true,
        ...(model?.maxOutputTokens === undefined ? {} : { max_completion_tokens: model.maxOutputTokens }),
        ...(effort === undefined ? {} : { reasoning_effort: effort }),
        ...(includeUsage ? { stream_options: { include_usage: true } } : {}),
      },
      { signal: request.signal },
    );
  }

  async *stream(request: ChatRequest): AsyncIterable<ProviderEvent> {
    let stream;
    try {
      stream = await this.create(request, this.usageSupported);
    } catch (error) {
      // Usage reporting is a nicety (it calibrates estimates); never let an
      // endpoint that does not understand stream_options break the agent.
      if (!this.usageSupported || !rejectsStreamOptions(error)) throw error;
      this.usageSupported = false;
      stream = await this.create(request, false);
    }

    const pending = new Map<number, { id: string; name: string; arguments?: string }>();
    const reasoningDetails: unknown[] = [];
    let content = "";
    let reasoningContent = "";
    let reasoningField: "reasoning_content" | "reasoning" | undefined;
    let finishReason: string | null = null;
    let usage: TokenUsage | undefined;
    let cost: ProviderCost | undefined;

    for await (const chunk of stream) {
      if (chunk.usage) {
        const cached = chunk.usage.prompt_tokens_details?.cached_tokens ?? 0;
        const cacheWrite = chunk.usage.prompt_tokens_details?.cache_write_tokens ?? 0;
        usage = {
          // `prompt_tokens` is the total prompt; the cache buckets are subsets.
          inputTokens: Math.max(0, chunk.usage.prompt_tokens - cached - cacheWrite),
          ...(cached > 0 ? { cacheReadTokens: cached } : {}),
          ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
          outputTokens: chunk.usage.completion_tokens,
          ...(chunk.usage.completion_tokens_details?.reasoning_tokens === undefined
            ? {}
            : { reasoningTokens: chunk.usage.completion_tokens_details.reasoning_tokens }),
          totalTokens: chunk.usage.total_tokens,
        };
        // Gateways such as OpenRouter extend `usage` with a cost. Record only
        // what the body carries: no unit guessing, no request changes.
        const reported = (chunk.usage as { cost?: unknown }).cost;
        if (typeof reported === "number" && Number.isFinite(reported)) {
          cost = { amount: reported, unit: null, source: "usage.cost" };
        }
      }

      const choice = chunk.choices[0];
      if (!choice) continue;

      const delta = choice.delta;
      // Non-standard fields: DeepSeek/Kimi/Qwen use `reasoning_content`,
      // OpenRouter normalizes to `reasoning` plus `reasoning_details`. None of
      // these are in the OpenAI SDK types.
      const reasoningDelta = delta as
        | {
            reasoning_content?: string;
            reasoning?: string;
            reasoning_details?: unknown;
          }
        | undefined;

      if (
        typeof reasoningDelta?.reasoning_content === "string" &&
        reasoningDelta.reasoning_content.length > 0
      ) {
        reasoningField = "reasoning_content";
        reasoningContent += reasoningDelta.reasoning_content;
        yield { type: "reasoning", delta: reasoningDelta.reasoning_content };
      } else if (
        typeof reasoningDelta?.reasoning === "string" &&
        reasoningDelta.reasoning.length > 0
      ) {
        reasoningField = "reasoning";
        reasoningContent += reasoningDelta.reasoning;
        yield { type: "reasoning", delta: reasoningDelta.reasoning };
      }
      if (reasoningDelta?.reasoning_details !== undefined) {
        mergeReasoningDetails(reasoningDetails, reasoningDelta.reasoning_details);
      }

      if (typeof delta?.content === "string" && delta.content.length > 0) {
        content += delta.content;
        yield { type: "text", delta: delta.content };
      }

      for (const toolDelta of delta?.tool_calls ?? []) {
        const index = toolDelta.index ?? 0;
        const current = pending.get(index) ?? { id: "", name: "" };
        if (toolDelta.id) current.id = current.id || toolDelta.id;
        if (toolDelta.function?.name) current.name += toolDelta.function.name;
        const fragment = toolDelta.function?.arguments;
        if (typeof fragment === "string") {
          current.arguments = (current.arguments ?? "") + fragment;
        }
        pending.set(index, current);
      }

      if (choice.finish_reason) finishReason = choice.finish_reason;
    }

    if (finishReason === null) {
      throw new Error("OpenAI Chat stream ended without a finish_reason.");
    }
    if ((finishReason === "tool_calls") !== (pending.size > 0)) {
      throw new Error(`OpenAI Chat returned inconsistent tool calls (finish_reason: ${finishReason}).`);
    }
    const ids = new Set<string>();
    const toolCalls = [...pending.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, { id, name, arguments: args }]): ToolCall => {
        if (!id.trim() || !name.trim() || args === undefined || ids.has(id)) {
          throw new Error("OpenAI Chat returned an incomplete or duplicate tool call.");
        }
        ids.add(id);
        // An empty first fragment can still be followed by a complete JSON object.
        return { id, name, arguments: args.trim() ? args : "{}" };
      });

    const payload: OpenAIReasoningPayload = {
      ...(reasoningField !== undefined ? { field: reasoningField } : {}),
      ...(reasoningContent.length > 0 ? { reasoningContent } : {}),
      ...(reasoningDetails.length > 0 ? { reasoningDetails } : {}),
    };
    const continuation: Continuation | undefined =
      reasoningContent.length > 0 || reasoningDetails.length > 0
        ? {
            protocol: "openai-chat",
            endpoint: this.endpoint,
            model: request.model,
            scope: "message",
            messageAnchor: hashAssistantFields(content, toolCalls),
            payload,
          }
        : undefined;

    yield {
      type: "done",
      message: {
        content,
        toolCalls,
        ...(continuation !== undefined ? { continuation } : {}),
      },
      finishReason,
      usage,
      ...(cost === undefined ? {} : { cost }),
    };
  }
}
