import type {
  MessageContent,
  ProviderConfiguration,
  Usage,
} from "../types.js";
import { createProviderHttpError, OrchaError } from "../errors.js";
import {
  hasLocalFileAttachment,
  prepareLocalFileForProvider,
} from "../file-parser.js";
import { resolveProviderStructuredOutput } from "../runtime/structured-output.js";
import { readServerSentEvents } from "./sse.js";
import { createProviderTimeout } from "./timeout.js";
import type {
  ParsedFileStorageContext,
  ProviderAdapter,
  ProviderAssistantBlock,
  ProviderMessage,
  ProviderRequest,
  ProviderResponse,
  ProviderStopReason,
  ProviderTextBlock,
  ProviderToolCall,
} from "./types.js";

export interface AnthropicContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  signature?: string;
  data?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  [key: string]: unknown;
}

interface AnthropicResponse {
  id?: string;
  stop_reason?: string | null;
  content?: AnthropicContentBlock[];
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  error?: {
    message?: string;
  };
}

const anthropicMessageCache = new WeakMap<
  ProviderMessage,
  { role: "user" | "assistant"; content: string | unknown[] }
>();
const unsupportedAnthropicAutoCacheKeys = new Set<string>();

export const anthropicProvider: ProviderAdapter = {
  name: "anthropic",
  generate: generateAnthropic,
};

async function generateAnthropic(
  provider: ProviderConfiguration,
  request: ProviderRequest,
): Promise<ProviderResponse> {
  if (!provider.apiKey?.trim()) {
    throw new Error(
      'Missing Anthropic API key in orcha.init({ providers: { anthropic: "..." } }).',
    );
  }

  if (request.outputType === "image" || request.outputType === "audio") {
    throw new OrchaError(
      "unsupported_provider_capability",
      `Anthropic does not support "${request.outputType}" agent output.`,
    );
  }

  const reasoning = getReasoningConfiguration(request);
  const systemPrompt =
    request.outputType === "json"
      ? `${request.systemPrompt}\n\nReturn only valid JSON matching this JSON Schema:\n${JSON.stringify(request.outputSchema)}`
      : request.systemPrompt;
  const cacheModelKey = `${provider.baseUrl ?? "default"}|${request.model}`;
  const useAutoCache = !unsupportedAnthropicAutoCacheKeys.has(cacheModelKey);
  const anthropicMessages = await toAnthropicMessages(
    request.messages,
    request.parsedFileContext,
  );
  // Place an explicit cache breakpoint on the last stable message block BEFORE
  // appending the ephemeral `sessionWorkspaceIndex` tail. Otherwise Anthropic's
  // top-level auto-cache puts the breakpoint AFTER `sessionWorkspaceIndex`,
  // which moves to a newer message on the next turn and busts 100% of the
  // cross-turn prompt cache.
  let usedExplicitMessageCacheControl = false;
  if (request.sessionWorkspaceIndex) {
    if (useAutoCache) {
      usedExplicitMessageCacheControl =
        applyAnthropicLastBlockCacheControl(anthropicMessages);
    }
    const last = anthropicMessages[anthropicMessages.length - 1];
    if (last && last.role === "user") {
      if (Array.isArray(last.content)) {
        last.content = [
          ...last.content,
          { type: "text", text: request.sessionWorkspaceIndex },
        ];
      } else if (typeof last.content === "string") {
        last.content = [
          { type: "text", text: last.content },
          { type: "text", text: request.sessionWorkspaceIndex },
        ];
      }
    } else {
      anthropicMessages.push({
        role: "user",
        content: [{ type: "text", text: request.sessionWorkspaceIndex }],
      });
    }
  }
  const requestBody: Record<string, unknown> = {
    model: request.model,
    max_tokens: reasoning.maxTokens,
    system: systemPrompt,
    messages: anthropicMessages,
    ...(useAutoCache && !usedExplicitMessageCacheControl
      ? { cache_control: { type: "ephemeral" } }
      : {}),
    // Always stream on Anthropic (matching Bedrock and Gemini) so large default
    // max_tokens values (e.g. 64k) never trigger Anthropic's 10-minute
    // non-streaming HTTP 400 rejection.
    stream: true,
  };
  const tools = request.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters,
  }));
  if (tools.length > 0) {
    requestBody.tools = tools;
  }

  if (reasoning.thinking) {
    requestBody.thinking = reasoning.thinking;
    if (reasoning.outputConfig) {
      requestBody.output_config = reasoning.outputConfig;
    }
  }

  const timeout = createProviderTimeout({
    provider: "Anthropic",
    model: request.model,
    signal: request.signal,
  });

  try {
    const endpoint = `${provider.baseUrl ?? "https://api.anthropic.com"}/v1/messages`;
    let response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": provider.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(requestBody),
      signal: timeout.signal,
    });

    if (!response.ok) {
      const httpError = await createProviderHttpError(response, "Anthropic");
      if (
        useAutoCache &&
        response.status === 400 &&
        /extra inputs|unknown field|unrecognized/i.test(httpError.message) &&
        /cache_control/i.test(httpError.message)
      ) {
        unsupportedAnthropicAutoCacheKeys.add(cacheModelKey);
        delete requestBody.cache_control;
        stripAnthropicMessageCacheControl(anthropicMessages);
        timeout.reset("request");
        response = await fetch(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": provider.apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify(requestBody),
          signal: timeout.signal,
        });
        if (!response.ok) {
          throw await createProviderHttpError(response, "Anthropic");
        }
      } else {
        throw httpError;
      }
    }

    timeout.reset("stream");
    const body = response.headers
      .get("content-type")
      ?.includes("text/event-stream")
      ? await readAnthropicStream(
          timeout.iterateStream(readServerSentEvents(response)),
          request.publishOutput,
        )
      : ((await response.json()) as AnthropicResponse);
    return toProviderResponse(request, body);
  } catch (error) {
    if (timeout.didTimeout()) {
      throw timeout.createTimeoutError();
    }
    throw error;
  } finally {
    timeout.cleanup();
  }
}

function toProviderResponse(
  request: ProviderRequest,
  body: AnthropicResponse,
): ProviderResponse {
  const content = (body.content ?? []).map(toProviderContentBlock);
  const textOutput = content
    .filter((item): item is ProviderTextBlock => item.type === "text")
    .map((item) => item.text)
    .join("");
  const toolCalls = content.filter(
    (item): item is ProviderToolCall => item.type === "tool_call",
  );
  const stopReason = normalizeStopReason(body.stop_reason);
  if (textOutput && request.publishOutput) {
    request.publishOutput(textOutput);
  }

  return resolveProviderStructuredOutput(
    request,
    {
      output: textOutput,
      responseId: body.id,
      stopReason,
      content,
      toolCalls,
      usage: {
        inputTokens: body.usage?.input_tokens ?? 0,
        outputTokens: body.usage?.output_tokens ?? 0,
        reasoningTokens: null,
        cacheReadTokens: body.usage?.cache_read_input_tokens ?? 0,
        cacheWriteTokens: body.usage?.cache_creation_input_tokens ?? 0,
      },
    },
    textOutput,
  );
}

function normalizeStopReason(
  reason: string | null | undefined,
): ProviderStopReason | undefined {
  if (reason === undefined || reason === null) {
    return undefined;
  }
  if (reason === "end_turn" || reason === "stop_sequence") {
    return "end_turn";
  }
  if (reason === "tool_use") {
    return "tool_call";
  }
  if (reason === "max_tokens") {
    return "max_tokens";
  }
  if (reason === "refusal") {
    return "content_filter";
  }
  return "unknown";
}

function toProviderContentBlock(
  block: AnthropicContentBlock,
): ProviderAssistantBlock {
  if (block.type === "text" && typeof block.text === "string") {
    return { type: "text", text: block.text };
  }
  if (block.type === "thinking" && typeof block.thinking === "string") {
    return {
      type: "reasoning",
      text: block.thinking,
      ...(typeof block.signature === "string"
        ? { replay: { opaqueData: block.signature } }
        : {}),
    };
  }
  if (block.type === "redacted_thinking" && typeof block.data === "string") {
    return {
      type: "reasoning",
      text: "",
      replay: {
        opaqueData: block.data,
      },
    };
  }
  if (
    block.type === "tool_use" &&
    typeof block.id === "string" &&
    typeof block.name === "string"
  ) {
    return {
      type: "tool_call",
      callId: block.id,
      name: block.name,
      arguments: block.input ?? {},
    };
  }
  throw new Error(`Anthropic returned unsupported content block "${block.type}".`);
}

async function readAnthropicStream(
  events: AsyncIterable<Record<string, unknown>>,
  publishOutput?: (output: string) => void,
): Promise<AnthropicResponse> {
  const body: AnthropicResponse = {
    content: [],
    usage: {},
  };
  const partialToolInputs = new Map<number, string>();
  let cumulativeText = "";

  for await (const event of events) {
    applyAnthropicStreamEvent(
      event,
      body,
      partialToolInputs,
      (textDelta) => {
        cumulativeText += textDelta;
        publishOutput?.(cumulativeText);
      },
    );
  }

  for (const [index, input] of partialToolInputs) {
    const block = body.content?.[index];
    if (block?.type === "tool_use") {
      if (body.stop_reason === "max_tokens") {
        try {
          block.input = input ? parseToolInput(input, block.name) : {};
        } catch {
          // Truncated tool call arguments due to max_tokens; drop the incomplete
          // block so normalizeStopReason reports "max_tokens" cleanly (matching openai.ts).
          body.content![index] = undefined as unknown as AnthropicContentBlock;
        }
      } else {
        block.input = input ? parseToolInput(input, block.name) : {};
      }
    }
  }
  if (body.content) {
    body.content = body.content.filter(Boolean);
  }
  return body;
}

function applyAnthropicStreamEvent(
  event: Record<string, unknown>,
  body: AnthropicResponse,
  partialToolInputs: Map<number, string>,
  publishTextDelta: (text: string) => void,
): void {
  if (event.type === "error") {
    const error = isRecord(event.error) ? event.error : {};
    throw new Error(
      typeof error.message === "string"
        ? error.message
        : "Anthropic streaming request failed.",
    );
  }

  if (event.type === "message_start" && isRecord(event.message)) {
    const message = event.message;
    body.id = typeof message.id === "string" ? message.id : undefined;
    if (isRecord(message.usage)) {
      body.usage = {
        input_tokens: numberOrUndefined(message.usage.input_tokens),
        output_tokens: numberOrUndefined(message.usage.output_tokens),
        cache_read_input_tokens: numberOrUndefined(
          message.usage.cache_read_input_tokens,
        ),
        cache_creation_input_tokens: numberOrUndefined(
          message.usage.cache_creation_input_tokens,
        ),
      };
    }
    return;
  }

  const index = numberOrUndefined(event.index);
  if (index === undefined) {
    if (event.type === "message_delta" && isRecord(event.delta)) {
      body.stop_reason =
        typeof event.delta.stop_reason === "string"
          ? event.delta.stop_reason
          : body.stop_reason;
      if (isRecord(event.usage)) {
        body.usage = {
          ...body.usage,
          output_tokens:
            numberOrUndefined(event.usage.output_tokens) ??
            body.usage?.output_tokens,
        };
      }
    }
    return;
  }

  if (
    event.type === "content_block_start" &&
    isRecord(event.content_block) &&
    typeof event.content_block.type === "string"
  ) {
    const block = {
      ...event.content_block,
      type: event.content_block.type,
    } as AnthropicContentBlock;
    if (block.type === "tool_use") {
      block.input = {};
      partialToolInputs.set(index, "");
    }
    if (block.type === "text" && typeof block.text === "string" && block.text) {
      publishTextDelta(block.text);
    }
    if (!body.content) {
      body.content = [];
    }
    body.content[index] = block;
    return;
  }

  if (event.type !== "content_block_delta" || !isRecord(event.delta)) {
    return;
  }
  const block = body.content?.[index];
  if (!block) {
    throw new Error(
      `Anthropic streamed a delta for unknown content block ${index}.`,
    );
  }
  const delta = event.delta;
  if (delta.type === "text_delta" && typeof delta.text === "string") {
    block.text = `${block.text ?? ""}${delta.text}`;
    publishTextDelta(delta.text);
  } else if (
    delta.type === "thinking_delta" &&
    typeof delta.thinking === "string"
  ) {
    block.thinking = `${block.thinking ?? ""}${delta.thinking}`;
  } else if (
    delta.type === "signature_delta" &&
    typeof delta.signature === "string"
  ) {
    block.signature = `${block.signature ?? ""}${delta.signature}`;
  } else if (
    delta.type === "input_json_delta" &&
    typeof delta.partial_json === "string"
  ) {
    partialToolInputs.set(
      index,
      `${partialToolInputs.get(index) ?? ""}${delta.partial_json}`,
    );
  }
}

function parseToolInput(
  input: string,
  toolName: string | undefined,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch (error) {
    throw new Error(
      `Anthropic returned invalid arguments for tool "${toolName ?? "unknown"}".`,
      { cause: error },
    );
  }
  if (!isRecord(parsed)) {
    throw new Error(
      `Anthropic returned non-object arguments for tool "${toolName ?? "unknown"}".`,
    );
  }
  return parsed;
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

async function toAnthropicMessages(
  messages: ProviderMessage[],
  parsedFileContext?: ParsedFileStorageContext,
): Promise<
  Array<{ role: "user" | "assistant"; content: string | unknown[] }>
> {
  return Promise.all(
    messages.map(async (message) => {
      const cached = anthropicMessageCache.get(message);
      if (cached) {
        // Always return a shallow copy so per-request mutations (cache_control
        // breakpoints or ephemeral sessionWorkspaceIndex tails) never leak into
        // the WeakMap cache across steps or turns.
        return {
          role: cached.role,
          content: Array.isArray(cached.content)
            ? [...cached.content]
            : cached.content,
        };
      }

      let converted: { role: "user" | "assistant"; content: string | unknown[] };
      if (message.role === "assistant") {
        converted = {
          role: "assistant",
          content: message.content.map((block) => {
            if (block.type === "text") {
              return block;
            }
            if (block.type === "reasoning") {
              if (message.provider !== "anthropic") {
                return {
                  type: "text",
                  text: block.text,
                };
              }
              return !block.text && block.replay?.opaqueData
                ? {
                    type: "redacted_thinking",
                    data: block.replay.opaqueData,
                  }
                : {
                    type: "thinking",
                    thinking: block.text,
                    signature: block.replay?.opaqueData,
                  };
            }
            return {
              type: "tool_use",
              id: block.callId,
              name: block.name,
              input: block.arguments,
            };
          }),
        };
      } else if (message.role === "tool") {
        converted = {
          role: "user",
          content: await Promise.all(
            message.results.map(async (result) => {
              const serializedOutput = JSON.stringify(result.output ?? null);
              const extraBlocks = result.contents?.length
                ? (
                    await Promise.all(
                      result.contents.map((item) =>
                        toAnthropicUserBlocks(item, parsedFileContext),
                      ),
                    )
                  ).flat()
                : [];
              return {
                type: "tool_result",
                tool_use_id: result.callId,
                content:
                  extraBlocks.length > 0
                    ? [{ type: "text", text: serializedOutput }, ...extraBlocks]
                    : serializedOutput,
                ...(result.isError ? { is_error: true } : {}),
              };
            }),
          ),
        };
      } else if (typeof message.content === "string") {
        converted = message;
      } else {
        converted = {
          role: "user",
          content: (
            await Promise.all(
              message.content.map((item) =>
                toAnthropicUserBlocks(item, parsedFileContext),
              ),
            )
          ).flat(),
        };
      }

      if (!hasLocalFileAttachment(message)) {
        anthropicMessageCache.set(message, converted);
      }
      return {
        role: converted.role,
        content: Array.isArray(converted.content)
          ? [...converted.content]
          : converted.content,
      };
    }),
  );
}

async function toAnthropicUserBlocks(
  block: MessageContent,
  parsedFileContext?: ParsedFileStorageContext,
): Promise<unknown[]> {
  if (!isRecord(block) || typeof block.type !== "string") {
    throw new OrchaError(
      "invalid_input",
      "Anthropic message content contains an invalid block.",
    );
  }
  if (block.type === "text") {
    return [block];
  }
  if (block.type === "file") {
    const prepared = await prepareLocalFileForProvider(
      block,
      "anthropic",
      parsedFileContext,
    );
    if (prepared.mode === "missing") {
      return [{ type: "text", text: prepared.text }];
    }
    if (prepared.mode === "parsed_text") {
      const blocks: unknown[] = [
        {
          type: "text",
          text: prepared.document.formattedText,
        },
      ];
      for (const img of prepared.document.images) {
        blocks.push({
          type: "image",
          source: {
            type: "base64",
            media_type: img.mimeType,
            data: img.base64,
          },
        });
      }
      return blocks;
    }
    if (prepared.kind === "image") {
      return [
        {
          type: "image",
          source: {
            type: "base64",
            media_type: prepared.mimeType,
            data: prepared.base64,
          },
        },
      ];
    }
    if (prepared.kind === "pdf") {
      return [
        {
          type: "document",
          source: {
            type: "base64",
            media_type: prepared.mimeType,
            data: prepared.base64,
          },
        },
      ];
    }
  }
  if (
    block.type === "image" &&
    typeof block.fileUri === "string"
  ) {
    return [
      {
        type: "image",
        source: {
          type: "url",
          url: block.fileUri,
        },
      },
    ];
  }
  if (
    block.type === "url" &&
    typeof block.fileUri === "string" &&
    block.mimeType === "application/pdf"
  ) {
    return [
      {
        type: "document",
        source: {
          type: "url",
          url: block.fileUri,
        },
      },
    ];
  }
  throw new OrchaError(
    "unsupported_content_type",
    `Anthropic does not support content type "${block.type}" with MIME type "${String(block.mimeType)}".`,
  );
}

function applyAnthropicLastBlockCacheControl(
  messages: Array<{ role: "user" | "assistant"; content: unknown }>,
): boolean {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (typeof msg.content === "string") {
      if (!msg.content) {
        continue;
      }
      msg.content = [
        {
          type: "text",
          text: msg.content,
          cache_control: { type: "ephemeral" },
        },
      ];
      return true;
    }
    if (Array.isArray(msg.content) && msg.content.length > 0) {
      for (let j = msg.content.length - 1; j >= 0; j -= 1) {
        const block = msg.content[j];
        if (!isRecord(block)) {
          continue;
        }
        if (block.type === "text" && !block.text) {
          continue;
        }
        if (block.type === "thinking" || block.type === "redacted_thinking") {
          continue;
        }
        const next = [...msg.content];
        next[j] = { ...block, cache_control: { type: "ephemeral" } };
        msg.content = next;
        return true;
      }
    }
  }
  return false;
}

function stripAnthropicMessageCacheControl(
  messages: Array<{ role: "user" | "assistant"; content: unknown }>,
): void {
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) {
      continue;
    }
    msg.content = msg.content.map((block) => {
      if (isRecord(block) && "cache_control" in block) {
        const copy = { ...block };
        delete copy.cache_control;
        return copy;
      }
      return block;
    });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getDefaultAnthropicMaxTokens(model: string): number {
  const lower = model.toLowerCase();
  if (/claude-3-5\b|claude-3\.5\b/.test(lower)) {
    return 8_192;
  }
  if (/claude-3-(?:opus|sonnet|haiku)\b/.test(lower)) {
    return 4_096;
  }
  if (/claude-opus-4-(?:0|1|2025)(?:\b|-)/.test(lower)) {
    return 32_000;
  }
  return 64_000;
}

function usesLegacyBudgetThinking(model: string): boolean {
  const lower = model.toLowerCase();
  return (
    /claude-3(?:[.-]|$)/.test(lower) ||
    /claude-(?:opus|sonnet|haiku)-4-(?:0|1|5)(?:\b|-)/.test(lower) ||
    /claude-(?:opus|sonnet|haiku)-4-2025/.test(lower)
  );
}

function getReasoningConfiguration(request: ProviderRequest): {
  maxTokens: number;
  thinking?: Record<string, unknown>;
  outputConfig?: Record<string, unknown>;
} {
  const baseMaxTokens =
    request.maxTokens ?? getDefaultAnthropicMaxTokens(request.model);
  if (!request.reasoningLevel) {
    return { maxTokens: baseMaxTokens };
  }
  if (!usesLegacyBudgetThinking(request.model)) {
    return {
      maxTokens: baseMaxTokens,
      thinking: { type: "adaptive" },
      outputConfig: { effort: request.reasoningLevel },
    };
  }
  const budgetTokens =
    request.reasoningLevel === "low"
      ? 1024
      : request.reasoningLevel === "medium"
        ? 4096
        : 8192;
  return {
    maxTokens: Math.max(baseMaxTokens, budgetTokens + 4096),
    thinking: { type: "enabled", budget_tokens: budgetTokens },
  };
}
