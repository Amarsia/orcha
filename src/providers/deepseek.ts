import { createProviderHttpError, OrchaError } from "../errors.js";
import {
  hasLocalFileAttachment,
  prepareLocalFileForProvider,
} from "../file-parser.js";
import { resolveProviderStructuredOutput } from "../runtime/structured-output.js";
import type {
  MessageContent,
  ProviderConfiguration,
  Usage,
} from "../types.js";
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
  ProviderToolCall,
} from "./types.js";

interface DeepSeekStreamChunk {
  id?: string;
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: DeepSeekUsage | null;
  error?: {
    message?: string;
  };
}

interface DeepSeekUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_cache_hit_tokens?: number;
  completion_tokens_details?: {
    reasoning_tokens?: number;
  };
}

interface PartialToolCall {
  id?: string;
  name: string;
  arguments: string;
}

interface CollectedDeepSeekResponse {
  id?: string;
  content: string;
  reasoningContent: string;
  toolCalls: PartialToolCall[];
  finishReason?: string | null;
  usage?: DeepSeekUsage;
}

const deepSeekMessageCache = new WeakMap<ProviderMessage, unknown[]>();

export const deepSeekProvider: ProviderAdapter = {
  name: "deepseek",
  generate: generateDeepSeek,
};

async function generateDeepSeek(
  configuration: ProviderConfiguration,
  request: ProviderRequest,
): Promise<ProviderResponse> {
  if (!configuration.apiKey?.trim()) {
    throw new Error(
      'Missing DeepSeek API key in orcha.init({ providers: { deepseek: "..." } }).',
    );
  }
  if (request.outputType === "image" || request.outputType === "audio") {
    throw new OrchaError(
      "unsupported_provider_capability",
      `DeepSeek does not support "${request.outputType}" agent output.`,
    );
  }

  const body: Record<string, unknown> = {
    model: request.model,
    messages: [
      {
        role: "system",
        content: systemPrompt(request),
      },
      ...(await toDeepSeekMessages(
        request.messages,
        request.parsedFileContext,
      )),
      ...(request.sessionWorkspaceIndex
        ? [{ role: "user", content: request.sessionWorkspaceIndex }]
        : []),
    ],
    stream: true,
    stream_options: {
      include_usage: true,
    },
    ...(request.maxTokens ? { max_tokens: request.maxTokens } : {}),
  };
  if (request.tools.length > 0) {
    body.tools = request.tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));
  }
  if (request.outputType === "json") {
    body.response_format = { type: "json_object" };
  }
  if (request.reasoningLevel) {
    body.thinking = { type: "enabled" };
    body.reasoning_effort = request.reasoningLevel;
  }

  const timeout = createProviderTimeout({
    provider: "DeepSeek",
    model: request.model,
    signal: request.signal,
  });

  try {
    const response = await fetch(
      `${configuration.baseUrl ?? "https://api.deepseek.com"}/chat/completions`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${configuration.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: timeout.signal,
      },
    );

    if (!response.ok) {
      throw await createProviderHttpError(response, "DeepSeek");
    }

    timeout.reset("stream");
    const collected = await collectDeepSeekStream(
      timeout.iterateStream(readServerSentEvents(response)),
      request.publishOutput,
    );
    return toProviderResponse(request, collected);
  } catch (error) {
    if (timeout.didTimeout()) {
      throw timeout.createTimeoutError();
    }
    throw error;
  } finally {
    timeout.cleanup();
  }
}

function systemPrompt(request: ProviderRequest): string {
  if (request.outputType !== "json") {
    return request.systemPrompt;
  }
  return `${request.systemPrompt}\n\nReturn only valid JSON matching this JSON Schema:\n${JSON.stringify(request.outputSchema ?? {})}`;
}

async function toDeepSeekMessages(
  messages: ProviderMessage[],
  parsedFileContext?: ParsedFileStorageContext,
): Promise<unknown[]> {
  const output: unknown[] = [];

  for (const message of messages) {
    const cached = deepSeekMessageCache.get(message);
    if (cached) {
      output.push(...cached);
      continue;
    }

    const converted: unknown[] = [];
    if (message.role === "user") {
      converted.push({
        role: "user",
        content:
          typeof message.content === "string"
            ? message.content
            : await textOnlyContent(message.content, parsedFileContext),
      });
    } else if (message.role === "tool") {
      for (const result of message.results) {
        let text = JSON.stringify(result.output ?? null);
        if (result.contents && result.contents.length > 0) {
          const extraText = await textOnlyContent(
            result.contents,
            parsedFileContext,
          );
          if (extraText) {
            text = `${text}\n${extraText}`;
          }
        }
        converted.push({
          role: "tool",
          tool_call_id: result.callId,
          content: text,
        });
      }
    } else {
      const text: string[] = [];
      const reasoning: string[] = [];
      const toolCalls: unknown[] = [];
      for (const block of message.content) {
        if (block.type === "text") {
          text.push(block.text);
        } else if (block.type === "reasoning") {
          if (message.provider === "deepseek") {
            reasoning.push(block.text);
          } else if (block.text) {
            text.push(block.text);
          }
        } else {
          toolCalls.push({
            id: block.callId,
            type: "function",
            function: {
              name: block.name,
              arguments: JSON.stringify(block.arguments),
            },
          });
        }
      }
      converted.push({
        role: "assistant",
        content: text.join(""),
        ...(reasoning.length > 0
          ? { reasoning_content: reasoning.join("") }
          : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
    }

    if (!hasLocalFileAttachment(message)) {
      deepSeekMessageCache.set(message, converted);
    }
    output.push(...converted);
  }

  return output;
}

async function textOnlyContent(
  content: MessageContent[],
  parsedFileContext?: ParsedFileStorageContext,
): Promise<string> {
  const text: string[] = [];
  for (const block of content) {
    if (block.type === "text") {
      text.push(block.text);
      continue;
    }
    if (block.type === "file") {
      const prepared = await prepareLocalFileForProvider(
        block,
        "deepseek",
        parsedFileContext,
      );
      if (prepared.mode === "missing") {
        text.push(prepared.text);
        continue;
      }
      if (prepared.mode === "parsed_text") {
        const suffix =
          prepared.document.images.length > 0
            ? `\n\n[Note: ${prepared.document.images.length} embedded image${prepared.document.images.length === 1 ? "" : "s"} in this file were omitted because DeepSeek is text-only.]`
            : "";
        text.push(`${prepared.document.formattedText}${suffix}`);
        continue;
      }
    }
    throw new OrchaError(
      "unsupported_content_type",
      `DeepSeek does not support multimodal content (received "${block.type}"). DeepSeek is text-only and cannot accept images, PDFs, or other binary attachments.`,
    );
  }
  return text.join("\n\n");
}

async function collectDeepSeekStream(
  events: AsyncIterable<Record<string, unknown>>,
  publishOutput?: (output: string) => void,
): Promise<CollectedDeepSeekResponse> {
  const collected: CollectedDeepSeekResponse = {
    content: "",
    reasoningContent: "",
    toolCalls: [],
  };

  for await (const event of events) {
    const chunk = event as DeepSeekStreamChunk;
    if (chunk.error) {
      throw new Error(
        chunk.error.message ?? "DeepSeek streaming request failed.",
      );
    }
    collected.id = chunk.id ?? collected.id;
    collected.usage = chunk.usage ?? collected.usage;
    const choice = chunk.choices?.[0];
    collected.finishReason =
      choice?.finish_reason ?? collected.finishReason;
    const delta = choice?.delta;

    if (typeof delta?.reasoning_content === "string") {
      collected.reasoningContent += delta.reasoning_content;
    }
    if (typeof delta?.content === "string") {
      collected.content += delta.content;
      publishOutput?.(collected.content);
    }
    for (const toolCall of delta?.tool_calls ?? []) {
      const index = toolCall.index;
      if (index === undefined) {
        throw new Error(
          "DeepSeek streamed a tool call without an index.",
        );
      }
      const partial = collected.toolCalls[index] ?? {
        name: "",
        arguments: "",
      };
      partial.id = toolCall.id ?? partial.id;
      partial.name += toolCall.function?.name ?? "";
      partial.arguments += toolCall.function?.arguments ?? "";
      collected.toolCalls[index] = partial;
    }
  }

  if (collected.finishReason === "insufficient_system_resource") {
    throw new Error(
      "DeepSeek stopped because inference capacity was unavailable.",
    );
  }
  return collected;
}

function toProviderResponse(
  request: ProviderRequest,
  response: CollectedDeepSeekResponse,
): ProviderResponse {
  const content: ProviderAssistantBlock[] = [];
  if (response.reasoningContent) {
    content.push({
      type: "reasoning",
      text: response.reasoningContent,
    });
  }
  if (response.content) {
    content.push({
      type: "text",
      text: response.content,
    });
  }

  const stopReason = normalizeStopReason(
    response.finishReason,
    response.toolCalls.length > 0,
  );
  const returnedCalls =
    stopReason === "max_tokens" || stopReason === "content_filter"
      ? []
      : response.toolCalls;
  for (const call of returnedCalls) {
    if (!call.id || !call.name) {
      throw new Error(
        "DeepSeek returned an incomplete function call.",
      );
    }
    content.push({
      type: "tool_call",
      callId: call.id,
      name: call.name,
      arguments: parseToolArguments(call.arguments, call.name),
    });
  }

  const toolCalls = content.filter(
    (block): block is ProviderToolCall => block.type === "tool_call",
  );
  return resolveProviderStructuredOutput(
    request,
    {
      output: response.content,
      responseId: response.id,
      stopReason,
      content,
      toolCalls,
      usage: normalizeUsage(response.usage),
    },
    response.content,
  );
}

function parseToolArguments(
  value: string,
  toolName: string,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value || "{}");
  } catch (error) {
    throw new Error(
      `DeepSeek returned invalid arguments for tool "${toolName}".`,
      { cause: error },
    );
  }
  if (!isRecord(parsed)) {
    throw new Error(
      `DeepSeek returned non-object arguments for tool "${toolName}".`,
    );
  }
  return parsed;
}

function normalizeStopReason(
  reason: string | null | undefined,
  hasToolCalls: boolean,
): ProviderStopReason | undefined {
  if (reason === "length") {
    return "max_tokens";
  }
  if (reason === "content_filter") {
    return "content_filter";
  }
  if (hasToolCalls || reason === "tool_calls") {
    return "tool_call";
  }
  if (reason === "stop") {
    return "end_turn";
  }
  return reason === undefined || reason === null ? undefined : "unknown";
}

function normalizeUsage(usage: DeepSeekUsage | undefined): Usage {
  return {
    inputTokens: usage?.prompt_tokens ?? 0,
    outputTokens: usage?.completion_tokens ?? 0,
    reasoningTokens:
      usage?.completion_tokens_details?.reasoning_tokens ?? null,
    cacheReadTokens: usage?.prompt_cache_hit_tokens ?? 0,
    cacheWriteTokens: 0,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
