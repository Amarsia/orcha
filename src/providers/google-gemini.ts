import { OrchaError } from "../errors.js";
import {
  hasLocalFileAttachment,
  prepareLocalFileForProvider,
} from "../file-parser.js";
import { resolveProviderStructuredOutput } from "../runtime/structured-output.js";
import { createProviderTimeout } from "./timeout.js";
import type {
  MessageContent,
  ProviderName,
  Usage,
} from "../types.js";
import type {
  ParsedFileStorageContext,
  ProviderAssistantBlock,
  ProviderMessage,
  ProviderRequest,
  ProviderResponse,
  ProviderStopReason,
  ProviderTextBlock,
  ProviderToolCall,
} from "./types.js";

interface GooglePart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: {
    mimeType: string;
    data: string;
  };
  fileData?: {
    mimeType: string;
    fileUri: string;
  };
  functionCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
  functionResponse?: {
    id?: string;
    name: string;
    response: Record<string, unknown>;
  };
}

interface GoogleContent {
  role: string;
  parts: GooglePart[];
}

interface GoogleGenerateContentConfig {
  systemInstruction: string;
  maxOutputTokens?: number;
  tools?: Array<{
    functionDeclarations: Array<{
      name: string;
      description: string;
      parametersJsonSchema: Record<string, unknown>;
    }>;
  }>;
  responseMimeType?: string;
  responseJsonSchema?: Record<string, unknown>;
  thinkingConfig?: {
    includeThoughts: boolean;
    thinkingLevel?: string;
    thinkingBudget?: number;
  };
}

const GEMINI_25_THINKING_BUDGETS: Record<string, number> = {
  none: 0,
  off: 0,
  minimal: 256,
  low: 512,
  medium: 1024,
  high: 4096,
  max: 24576,
  xhigh: 24576,
};

const GEMINI_3_THINKING_LEVELS: Record<string, string> = {
  none: "MINIMAL",
  off: "MINIMAL",
  minimal: "MINIMAL",
  low: "LOW",
  medium: "MEDIUM",
  high: "HIGH",
  max: "HIGH",
  xhigh: "HIGH",
};

function resolveGoogleThinkingConfig(
  model: string,
  reasoningLevel?: string,
): GoogleGenerateContentConfig["thinkingConfig"] | undefined {
  const normalizedModel = model.trim().toLowerCase();
  const bareModel = normalizedModel.includes("/")
    ? (normalizedModel.split("/").pop() ?? normalizedModel)
    : normalizedModel;
  const rawLevel = reasoningLevel?.trim();
  const normalizedLevel = (rawLevel ?? "low").toLowerCase();

  // Gemini 3.x models use thinkingLevel (LOW / MEDIUM / HIGH / MINIMAL).
  if (/^gemini-3([.\-]|$)/.test(bareModel)) {
    let level = GEMINI_3_THINKING_LEVELS[normalizedLevel] ?? (rawLevel ? rawLevel.toUpperCase() : "LOW");
    // Gemini 3.0 Pro only supports LOW and HIGH (3.1+ Pro and Flash support MEDIUM/MINIMAL).
    if (/^gemini-3(\.0)?-pro/.test(bareModel) && (level === "MINIMAL" || level === "MEDIUM")) {
      level = "LOW";
    } else if (/^gemini-3\.1-pro/.test(bareModel) && level === "MINIMAL") {
      level = "LOW";
    }
    return {
      includeThoughts: true,
      thinkingLevel: level,
    };
  }

  // Gemini 2.5 models use numeric thinkingBudget tokens.
  if (/^gemini-2\.5([.\-]|$)/.test(bareModel)) {
    let budget: number;
    if (rawLevel && /^\d+$/.test(rawLevel)) {
      budget = Number.parseInt(rawLevel, 10);
    } else {
      budget = GEMINI_25_THINKING_BUDGETS[normalizedLevel] ?? 512;
    }
    // gemini-2.5-pro cannot disable thinking (minimum budget is 128).
    if (bareModel.includes("-pro") && budget >= 0 && budget < 128) {
      budget = 128;
    }
    return {
      includeThoughts: budget !== 0,
      thinkingBudget: budget,
    };
  }

  // Legacy Gemini 2.0 thinking preview supports includeThoughts only.
  if (bareModel.startsWith("gemini-2.0-flash-thinking")) {
    return { includeThoughts: true };
  }

  // Gemini 1.x, standard Gemini 2.0, and Gemma models do not support thinkingConfig.
  if (
    /^gemini-(1\.|2\.0)/.test(bareModel) ||
    bareModel.startsWith("gemma")
  ) {
    return undefined;
  }

  // Preserve pass-through behavior for unrecognized/custom model IDs.
  return {
    includeThoughts: true,
    ...(rawLevel ? { thinkingLevel: rawLevel } : {}),
  };
}

interface GoogleGenerateContentResponse {
  responseId?: string;
  candidates?: Array<{
    finishReason?: string;
    content?: {
      parts?: GooglePart[];
    };
  }>;
  promptFeedback?: {
    blockReason?: string;
  };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    cachedContentTokenCount?: number;
  };
}

export interface GoogleContentClient {
  models: {
    generateContentStream(parameters: {
      model: string;
      contents: GoogleContent[];
      config: GoogleGenerateContentConfig;
    }): Promise<AsyncGenerator<GoogleGenerateContentResponse>>;
  };
}

export function toGoogleContentClient(client: unknown): GoogleContentClient {
  if (
    typeof client !== "object" ||
    client === null ||
    !("models" in client) ||
    typeof client.models !== "object" ||
    client.models === null ||
    !("generateContentStream" in client.models) ||
    typeof client.models.generateContentStream !== "function"
  ) {
    throw new Error(
      "The installed @google/genai package does not expose a compatible client.",
    );
  }
  return client as GoogleContentClient;
}

interface CollectedGoogleResponse {
  responseId?: string;
  finishReason?: string;
  promptBlockReason?: string;
  parts: GooglePart[];
  usage?: GoogleGenerateContentResponse["usageMetadata"];
}

const googleUserMessageCache = new WeakMap<ProviderMessage, GoogleContent>();

export async function generateGoogleContent(
  client: GoogleContentClient,
  request: ProviderRequest,
  provider: "googlegenai" | "vertexai",
): Promise<ProviderResponse> {
  request.signal?.throwIfAborted();
  if (request.outputType === "image" || request.outputType === "audio") {
    throw new OrchaError(
      "unsupported_provider_capability",
      `Google Gemini does not support "${request.outputType}" as a direct agent output.`,
    );
  }

  const useInlineJsonInstruction =
    request.outputType === "json" && request.tools.length > 0;
  const systemInstruction = useInlineJsonInstruction
    ? `${request.systemPrompt}\n\nWhen producing your final non-tool response, return only valid JSON matching this JSON Schema (no markdown fences):\n${JSON.stringify(request.outputSchema ?? {})}`
    : request.systemPrompt;

  const config: GoogleGenerateContentConfig = {
    systemInstruction,
    ...(request.maxTokens
      ? { maxOutputTokens: request.maxTokens }
      : {}),
  };
  if (request.tools.length > 0) {
    config.tools = [
      {
        functionDeclarations: request.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parametersJsonSchema: tool.parameters,
        })),
      },
    ];
  }
  if (request.outputType === "json" && request.tools.length === 0) {
    config.responseMimeType = "application/json";
    config.responseJsonSchema = request.outputSchema ?? {};
  }
  const thinkingConfig = resolveGoogleThinkingConfig(
    request.model,
    request.reasoningLevel,
  );
  if (thinkingConfig) {
    config.thinkingConfig = thinkingConfig;
  }

  const timeout = createProviderTimeout({
    provider: provider === "vertexai" ? "Vertex AI" : "Google GenAI",
    model: request.model,
    signal: request.signal,
  });

  let stream: AsyncGenerator<GoogleGenerateContentResponse> | undefined;
  const abort = (): void => {
    void stream?.return(undefined);
  };
  timeout.signal.addEventListener("abort", abort, { once: true });
  const googleContents = await toGoogleContents(
    request.messages,
    provider,
    timeout.signal,
    request.parsedFileContext,
  );
  if (request.sessionWorkspaceIndex) {
    const last = googleContents[googleContents.length - 1];
    if (last && last.role === "user" && Array.isArray(last.parts)) {
      googleContents[googleContents.length - 1] = {
        ...last,
        parts: [...last.parts, { text: request.sessionWorkspaceIndex }],
      };
    } else {
      googleContents.push({
        role: "user",
        parts: [{ text: request.sessionWorkspaceIndex }],
      });
    }
  }
  try {
    stream = await client.models.generateContentStream({
      model: request.model,
      contents: googleContents,
      config,
    });
    timeout.reset("stream");
    const response = await collectGoogleStream(
      timeout.iterateStream(stream),
      request.publishOutput,
      timeout.signal,
    );
    timeout.signal.throwIfAborted();
    return toProviderResponse(request, response, provider);
  } catch (error) {
    if (timeout.didTimeout()) {
      throw timeout.createTimeoutError();
    }
    throw error;
  } finally {
    timeout.signal.removeEventListener("abort", abort);
    timeout.cleanup();
  }
}

async function collectGoogleStream(
  stream: AsyncIterable<GoogleGenerateContentResponse>,
  publishOutput?: (output: string) => void,
  signal?: AbortSignal,
): Promise<CollectedGoogleResponse> {
  const collected: CollectedGoogleResponse = { parts: [] };
  let cumulativeText = "";

  for await (const chunk of stream) {
    signal?.throwIfAborted();
    collected.responseId = chunk.responseId ?? collected.responseId;
    collected.usage = chunk.usageMetadata ?? collected.usage;
    collected.promptBlockReason =
      chunk.promptFeedback?.blockReason ?? collected.promptBlockReason;
    const candidate = chunk.candidates?.[0];
    collected.finishReason =
      candidate?.finishReason ?? collected.finishReason;

    for (const part of candidate?.content?.parts ?? []) {
      collected.parts.push(part);
      if (
        typeof part.text === "string" &&
        part.text &&
        part.thought !== true
      ) {
        cumulativeText += part.text;
        publishOutput?.(cumulativeText);
      }
    }
  }
  return collected;
}

function toProviderResponse(
  request: ProviderRequest,
  response: CollectedGoogleResponse,
  provider: "googlegenai" | "vertexai",
): ProviderResponse {
  const content: ProviderAssistantBlock[] = [];
  const stopReason = normalizeStopReason(
    response.finishReason,
    response.parts.some((part) => Boolean(part.functionCall)),
    response.promptBlockReason !== undefined,
  );
  let toolCallIndex = 0;

  for (const part of response.parts) {
    if (part.functionCall) {
      if (stopReason === "max_tokens" || stopReason === "content_filter") {
        continue;
      }
      const call = part.functionCall;
      if (!call.name) {
        throw new Error("Google Gemini returned a function call without a name.");
      }
      const providerCallId = call.id;
      content.push({
        type: "tool_call",
        callId:
          providerCallId ??
          `${response.responseId ?? crypto.randomUUID()}:${toolCallIndex}`,
        name: call.name,
        arguments: call.args ?? {},
        ...(providerCallId || part.thoughtSignature
          ? {
              replay: {
                ...(providerCallId
                  ? { providerId: providerCallId }
                  : {}),
                ...(part.thoughtSignature
                  ? { opaqueData: part.thoughtSignature }
                  : {}),
              },
            }
          : {}),
      });
      toolCallIndex += 1;
      continue;
    }
    if (typeof part.text === "string") {
      appendGoogleTextPart(content, part);
      continue;
    }
    throw new Error("Google Gemini returned an unsupported response part.");
  }

  const toolCalls = content.filter(
    (block): block is ProviderToolCall => block.type === "tool_call",
  );
  const textOutput = content
    .filter(
      (block): block is ProviderTextBlock => block.type === "text",
    )
    .map((block) => block.text)
    .join("");
  if (
    stopReason !== "content_filter" &&
    toolCalls.length === 0 &&
    textOutput.trim().length === 0 &&
    response.finishReason &&
    response.finishReason !== "STOP" &&
    response.finishReason !== "MAX_TOKENS"
  ) {
    throw new OrchaError(
      "provider_error",
      `Google Gemini terminated without output (finishReason: ${response.finishReason}).`,
      {
        retryable: response.finishReason === "MALFORMED_FUNCTION_CALL",
        details: {
          provider,
          model: request.model,
          finishReason: response.finishReason,
          responseId: response.responseId,
        },
      },
    );
  }

  return resolveProviderStructuredOutput(
    request,
    {
      output: textOutput,
      responseId: response.responseId,
      stopReason,
      content,
      toolCalls,
      usage: normalizeUsage(response.usage),
    },
    textOutput,
  );
}

function appendGoogleTextPart(
  content: ProviderAssistantBlock[],
  part: GooglePart,
): void {
  const text = part.text ?? "";
  if (part.thought === true) {
    const previous = content.at(-1);
    if (previous?.type === "reasoning") {
      previous.text += text;
      if (part.thoughtSignature) {
        previous.replay = {
          ...previous.replay,
          opaqueData: part.thoughtSignature,
        };
      }
      return;
    }
    content.push({
      type: "reasoning",
      text,
      ...(part.thoughtSignature
        ? { replay: { opaqueData: part.thoughtSignature } }
        : {}),
    });
    return;
  }

  const previous = content.at(-1);
  if (previous?.type === "text") {
    previous.text += text;
    return;
  }
  content.push({ type: "text", text });
}

async function toGoogleContents(
  messages: ProviderMessage[],
  provider: "googlegenai" | "vertexai",
  signal?: AbortSignal,
  parsedFileContext?: ParsedFileStorageContext,
): Promise<GoogleContent[]> {
  const contents: GoogleContent[] = [];
  const previousCalls = new Map<
    string,
    {
      name: string;
      providerCallId?: string;
    }
  >();

  for (const message of messages) {
    if (message.role === "user") {
      const cached = googleUserMessageCache.get(message);
      if (cached) {
        contents.push(cached);
        continue;
      }
      const converted: GoogleContent = {
        role: "user",
        parts:
          typeof message.content === "string"
            ? [{ text: message.content }]
            : (
                await Promise.all(
                  message.content.map((block) =>
                    toGoogleUserParts(
                      block,
                      provider,
                      signal,
                      parsedFileContext,
                    ),
                  ),
                )
              ).flat(),
      };
      if (!hasLocalFileAttachment(message)) {
        googleUserMessageCache.set(message, converted);
      }
      contents.push(converted);
      continue;
    }
    if (message.role === "assistant") {
      const parts = message.content.map((block) => {
        if (block.type === "tool_call") {
          previousCalls.set(block.callId, {
            name: block.name,
            providerCallId:
              message.provider === provider
                ? block.replay?.providerId
                : undefined,
          });
        }
        return toGoogleAssistantPart(
          block,
          message.provider,
          provider,
        );
      });
      contents.push({ role: "model", parts });
      continue;
    }

    const parts: GooglePart[] = [];
    for (const result of message.results) {
      const call = previousCalls.get(result.callId);
      if (!call) {
        throw new Error(
          `Google Gemini could not match tool result "${result.callId}" to a prior function call.`,
        );
      }
      parts.push({
        functionResponse: {
          name: call.name,
          ...(call.providerCallId
            ? { id: call.providerCallId }
            : {}),
          response: normalizeFunctionResponse(
            result.output,
            result.isError,
          ),
        },
      });
      if (result.contents && result.contents.length > 0) {
        parts.push(
          ...(
            await Promise.all(
              result.contents.map((block) =>
                toGoogleUserParts(block, provider, signal, parsedFileContext),
              ),
            )
          ).flat(),
        );
      }
    }
    contents.push({
      role: "user",
      parts,
    });
  }
  return contents;
}

async function toGoogleUserParts(
  content: MessageContent,
  provider: "googlegenai" | "vertexai",
  signal?: AbortSignal,
  parsedFileContext?: ParsedFileStorageContext,
): Promise<GooglePart[]> {
  if (content.type === "text") {
    return [{ text: content.text }];
  }
  if (content.type === "file") {
    const prepared = await prepareLocalFileForProvider(
      content,
      provider,
      parsedFileContext,
    );
    if (prepared.mode === "missing") {
      return [{ text: prepared.text }];
    }
    if (prepared.mode === "parsed_text") {
      const parts: GooglePart[] = [{ text: prepared.document.formattedText }];
      for (const img of prepared.document.images) {
        parts.push({
          inlineData: {
            mimeType: img.mimeType,
            data: img.base64,
          },
        });
      }
      return parts;
    }
    return [
      {
        inlineData: {
          mimeType: prepared.mimeType,
          data: prepared.base64,
        },
      },
    ];
  }
  if (
    content.type === "url" &&
    /^https?:\/\//i.test(content.fileUri) &&
    !isGoogleFileUri(content.fileUri)
  ) {
    const response = await fetch(content.fileUri, { signal });
    if (!response.ok) {
      throw new OrchaError(
        "invalid_input",
        `Could not load Google Gemini file URL: HTTP ${response.status}.`,
      );
    }
    return [
      {
        inlineData: {
          mimeType: content.mimeType,
          data: Buffer.from(await response.arrayBuffer()).toString("base64"),
        },
      },
    ];
  }
  if (!isGoogleFileUri(content.fileUri)) {
    throw new OrchaError(
      "unsupported_content_type",
      "Google Gemini requires media to use a Gemini Files API URI, a Google Cloud Storage URI, or an inline data URI.",
    );
  }
  if (content.fileUri.startsWith("data:")) {
    const parsed = parseDataUri(content.fileUri);
    return [
      {
        inlineData: {
          mimeType: parsed.mimeType || content.mimeType,
          data: parsed.data,
        },
      },
    ];
  }
  return [
    {
      fileData: {
        mimeType: content.mimeType,
        fileUri: content.fileUri,
      },
    },
  ];
}

function toGoogleAssistantPart(
  block: ProviderAssistantBlock,
  messageProvider: ProviderName | undefined,
  currentProvider: "googlegenai" | "vertexai",
): GooglePart {
  if (block.type === "text") {
    return { text: block.text };
  }
  if (block.type === "reasoning") {
    if (messageProvider !== currentProvider) {
      return { text: block.text };
    }
    return {
      text: block.text,
      thought: true,
      ...(block.replay?.opaqueData
        ? { thoughtSignature: block.replay.opaqueData }
        : {}),
    };
  }
  const replay =
    messageProvider === currentProvider ? block.replay : undefined;
  return {
    functionCall: {
      name: block.name,
      args: block.arguments,
      ...(replay?.providerId
        ? { id: replay.providerId }
        : {}),
    },
    ...(replay?.opaqueData
      ? { thoughtSignature: replay.opaqueData }
      : {}),
  };
}

function normalizeFunctionResponse(
  output: unknown,
  isError: boolean | undefined,
): Record<string, unknown> {
  if (isError) {
    return { error: output };
  }
  return isRecord(output) ? output : { output: output ?? null };
}

function normalizeStopReason(
  reason: string | undefined,
  hasToolCalls: boolean,
  promptBlocked: boolean,
): ProviderStopReason | undefined {
  if (promptBlocked) {
    return "content_filter";
  }
  if (reason === "MAX_TOKENS") {
    return "max_tokens";
  }
  if (
    reason === "SAFETY" ||
    reason === "RECITATION" ||
    reason === "BLOCKLIST" ||
    reason === "PROHIBITED_CONTENT" ||
    reason === "SPII" ||
    reason === "IMAGE_SAFETY" ||
    reason === "IMAGE_PROHIBITED_CONTENT"
  ) {
    return "content_filter";
  }
  if (hasToolCalls) {
    return "tool_call";
  }
  if (reason === "STOP") {
    return "end_turn";
  }
  return reason === undefined ? undefined : "unknown";
}

function normalizeUsage(
  usage: GoogleGenerateContentResponse["usageMetadata"],
): Usage {
  return {
    inputTokens: usage?.promptTokenCount ?? 0,
    outputTokens: usage?.candidatesTokenCount ?? 0,
    reasoningTokens: usage?.thoughtsTokenCount ?? null,
    cacheReadTokens: usage?.cachedContentTokenCount ?? 0,
    cacheWriteTokens: 0,
  };
}

function isGoogleFileUri(uri: string): boolean {
  return (
    uri.startsWith("data:") ||
    uri.startsWith("gs://") ||
    uri.startsWith("https://generativelanguage.googleapis.com/")
  );
}

function parseDataUri(uri: string): {
  mimeType: string;
  data: string;
} {
  const match = /^data:([^;,]+)?;base64,(.+)$/s.exec(uri);
  if (!match) {
    throw new OrchaError(
      "unsupported_content_type",
      "Google Gemini inline media must be a base64-encoded data URI.",
    );
  }
  return {
    mimeType: match[1] ?? "",
    data: match[2],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
