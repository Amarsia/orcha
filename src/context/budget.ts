import type {
  ProviderAssistantBlock,
  ProviderMessage,
  ProviderToolDefinition,
  ProviderToolResult,
} from "../providers/types.js";
import type {
  ContextManagementConfiguration,
  MessageContent,
  ProviderName,
  SessionEvent,
} from "../types.js";
import type {
  ContextBudget,
  ResolvedContextConfig,
} from "./types.js";

const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_BASE_TOKEN_CAP = 200_000;
const DEFAULT_TRIGGER_PERCENT = 0.8;
const DEFAULT_PRESERVE_RECENT_RATIO = 0.2;
const DEFAULT_PREVIOUS_RUN_INLINE_CAP_BYTES = 8_192;
const DEFAULT_MIN_STUB_BYTES = 1_024;
const DEFAULT_IDLE_CACHE_TTL_MS = 270_000;
const DEFAULT_RESERVED_OUTPUT_TOKENS = 8_192;
const MIN_USABLE_WINDOW = 8_192;
const IMAGE_TOKEN_WEIGHT = 1_600;
const MIN_BINARY_DOC_TOKENS = 1_500;
const PER_TOOL_SCHEMA_OVERHEAD_TOKENS = 24;

const MODEL_CONTEXT_WINDOWS: ReadonlyArray<readonly [RegExp, number]> = [
  [/^claude-(?:3-5|3-7|sonnet-4|opus-4|haiku-4|4)/i, 200_000],
  [/^anthropic\.claude/i, 200_000],
  [/^us\.anthropic\.claude/i, 200_000],
  [/^eu\.anthropic\.claude/i, 200_000],
  [/^apac\.anthropic\.claude/i, 200_000],
  [/^global\.anthropic\.claude/i, 200_000],
  [/^gemini-(?:1\.5|2|2\.5|3)/i, 1_000_000],
  [/^gpt-5/i, 400_000],
  [/^gpt-4\.1/i, 1_000_000],
  [/^gpt-4o/i, 128_000],
  [/^o[134](?:-|$)/i, 200_000],
  [/^deepseek-/i, 128_000],
  [/^amazon\.nova/i, 300_000],
  [/^meta\.llama/i, 128_000],
];

const textEncoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

export function estimateTextTokens(value: string): number {
  if (!value) {
    return 0;
  }
  const bytes = utf8ByteLength(value);
  // Fast O(1) density check on a bounded sample so code/JSON/logs (which
  // tokenize at ~2.8-3.1 bytes/token) are not underestimated by prose ratios.
  const sampleLen = Math.min(value.length, 2_048);
  let symbols = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    const code = value.charCodeAt(i);
    if (
      (code >= 33 && code <= 47) ||
      (code >= 58 && code <= 64) ||
      (code >= 91 && code <= 96) ||
      (code >= 123 && code <= 126)
    ) {
      symbols += 1;
    }
  }
  const symbolRatio = sampleLen > 0 ? symbols / sampleLen : 0;
  const bytesPerToken =
    symbolRatio >= 0.14 ? 3.0 : symbolRatio >= 0.08 ? 3.3 : 3.7;
  return Math.ceil(bytes / bytesPerToken);
}

export function estimateJsonTokens(value: unknown): number {
  if (value === undefined || value === null) {
    return 1;
  }
  if (typeof value === "string") {
    return estimateTextTokens(value);
  }
  try {
    return Math.ceil(utf8ByteLength(JSON.stringify(value)) / 3.1);
  } catch {
    return 32;
  }
}

export function resolveContextConfig(
  globalConfig?: ContextManagementConfiguration,
  agentConfig?: ContextManagementConfiguration,
): ResolvedContextConfig {
  const merged: ContextManagementConfiguration = {
    ...globalConfig,
    ...agentConfig,
  };
  const summary = merged.summary ?? "auto";
  const maxTokens =
    typeof merged.maxTokens === "number" &&
    Number.isFinite(merged.maxTokens) &&
    merged.maxTokens >= 4_096
      ? Math.floor(merged.maxTokens)
      : undefined;

  return {
    strategy: summary === "disabled" ? "off" : "auto",
    maxTokens,
    triggerPercent: DEFAULT_TRIGGER_PERCENT,
    triggerTokenCap: maxTokens ?? DEFAULT_BASE_TOKEN_CAP,
    preserveRecentRatio: DEFAULT_PRESERVE_RECENT_RATIO,
    previousRunInlineCapBytes: DEFAULT_PREVIOUS_RUN_INLINE_CAP_BYTES,
    minStubBytes: DEFAULT_MIN_STUB_BYTES,
    idleCacheTtlMs: DEFAULT_IDLE_CACHE_TTL_MS,
    keepRecentToolSteps: 4,
    summaryBudgetTokens: 4_000,
  };
}

export function resolveModelContextWindow(
  model: string,
  overrideMaxTokens?: number,
): number {
  const normalized = model.trim();
  let detected = DEFAULT_CONTEXT_WINDOW;
  for (const [pattern, windowTokens] of MODEL_CONTEXT_WINDOWS) {
    if (pattern.test(normalized)) {
      detected = windowTokens;
      break;
    }
  }
  if (
    typeof overrideMaxTokens === "number" &&
    Number.isFinite(overrideMaxTokens) &&
    overrideMaxTokens >= 4_096
  ) {
    return Math.min(detected, Math.floor(overrideMaxTokens));
  }
  return detected;
}

export function computeContextBudget(
  model: string,
  maxOutputTokens: number | undefined,
  config: ResolvedContextConfig,
): ContextBudget {
  const contextWindow = resolveModelContextWindow(model, config.maxTokens);
  const reservedOutput = Math.min(
    Math.floor(contextWindow * 0.35),
    maxOutputTokens ?? DEFAULT_RESERVED_OUTPUT_TOKENS,
  );
  const usableWindow = Math.max(
    MIN_USABLE_WINDOW,
    contextWindow - reservedOutput,
  );
  const triggerThreshold = Math.min(
    Math.floor(usableWindow * config.triggerPercent),
    config.triggerTokenCap,
  );
  const targetAfterCompaction = Math.max(
    2_048,
    Math.floor(triggerThreshold * 0.55),
  );
  const preserveRecentBudget = Math.max(
    1_024,
    Math.floor(triggerThreshold * config.preserveRecentRatio),
  );
  return {
    contextWindow,
    usableWindow,
    triggerThreshold,
    targetAfterCompaction,
    preserveRecentBudget,
  };
}

export function estimateContentTokens(
  content: string | MessageContent[],
): number {
  if (typeof content === "string") {
    return estimateTextTokens(content);
  }
  let total = 0;
  for (const block of content) {
    if (block.type === "text") {
      total += estimateTextTokens(block.text);
    } else if (block.type === "image") {
      total += IMAGE_TOKEN_WEIGHT;
    } else if (block.type === "file") {
      total += MIN_BINARY_DOC_TOKENS + estimateTextTokens(block.filePath);
    } else if (block.type === "audio" || block.type === "video") {
      total += MIN_BINARY_DOC_TOKENS;
    } else if (block.type === "url") {
      total += estimateTextTokens(block.fileUri) + 64;
    } else {
      total += estimateJsonTokens(block);
    }
  }
  return total;
}

export function estimateAssistantBlockTokens(
  block: ProviderAssistantBlock,
): number {
  if (block.type === "text") {
    return estimateTextTokens(block.text);
  }
  if (block.type === "reasoning") {
    return estimateTextTokens(block.text);
  }
  if (block.type === "tool_call") {
    return (
      16 +
      estimateTextTokens(block.name) +
      estimateJsonTokens(block.arguments)
    );
  }
  return estimateJsonTokens(block);
}

export function estimateToolResultTokens(result: ProviderToolResult): number {
  let total = 12 + estimateJsonTokens(result.output);
  if (result.contents && result.contents.length > 0) {
    total += estimateContentTokens(result.contents);
  }
  return total;
}

export function estimateMessageTokens(message: ProviderMessage): number {
  if (message.role === "user") {
    return 8 + estimateContentTokens(message.content);
  }
  if (message.role === "tool") {
    let total = 8;
    for (const result of message.results) {
      total += estimateToolResultTokens(result);
    }
    return total;
  }
  let total = 8;
  for (const block of message.content) {
    total += estimateAssistantBlockTokens(block);
  }
  return total;
}

export function estimateToolsTokens(
  tools?: readonly ProviderToolDefinition[],
): number {
  if (!tools || tools.length === 0) {
    return 0;
  }
  let total = 0;
  for (const tool of tools) {
    total +=
      PER_TOOL_SCHEMA_OVERHEAD_TOKENS +
      estimateTextTokens(tool.name) +
      estimateTextTokens(tool.description) +
      estimateJsonTokens(tool.parameters);
  }
  return total;
}

export function estimateMessagesTokens(
  messages: readonly ProviderMessage[],
  systemPrompt?: string,
  tools?: readonly ProviderToolDefinition[],
): number {
  let total =
    (systemPrompt ? estimateTextTokens(systemPrompt) : 0) +
    estimateToolsTokens(tools);
  for (const message of messages) {
    total += estimateMessageTokens(message);
  }
  return total;
}

export interface ContextUsageBreakdown {
  systemPromptTokens: number;
  toolDefinitionsTokens: number;
  summaryTokens: number;
  conversationTokens: number;
  totalTokens: number;
  contextWindow: number;
  triggerThreshold: number;
  percentOfTrigger: number;
}

export function computeContextBreakdown(params: {
  systemPrompt: string;
  tools?: readonly ProviderToolDefinition[];
  messages: readonly ProviderMessage[];
  budget: ContextBudget;
}): ContextUsageBreakdown {
  const systemPromptTokens = estimateTextTokens(params.systemPrompt);
  const toolDefinitionsTokens = estimateToolsTokens(params.tools);
  let summaryTokens = 0;
  let conversationTokens = 0;

  for (const msg of params.messages) {
    const tokens = estimateMessageTokens(msg);
    if (
      msg.role === "user" &&
      typeof msg.content === "string" &&
      msg.content.startsWith('<orcha_context_checkpoint type="historical_data">')
    ) {
      summaryTokens += tokens;
    } else {
      conversationTokens += tokens;
    }
  }

  const totalTokens =
    systemPromptTokens +
    toolDefinitionsTokens +
    summaryTokens +
    conversationTokens;

  return {
    systemPromptTokens,
    toolDefinitionsTokens,
    summaryTokens,
    conversationTokens,
    totalTokens,
    contextWindow: params.budget.contextWindow,
    triggerThreshold: params.budget.triggerThreshold,
    percentOfTrigger:
      params.budget.triggerThreshold > 0
        ? Math.min(1, totalTokens / params.budget.triggerThreshold)
        : 0,
  };
}

/**
 * Estimates current projected context tokens combining the most recent
 * provider-reported usage (if recorded after the latest compaction) with
 * local delta estimation for newly appended messages, always accounting for
 * system prompt + all tool definitions (actions, MCP, skills, subagents, storage).
 */
export function projectContextTokens(
  events: readonly SessionEvent[],
  messages: readonly ProviderMessage[],
  systemPrompt: string,
  tools?: readonly ProviderToolDefinition[],
  providerName?: ProviderName,
): number {
  const localEstimate = estimateMessagesTokens(messages, systemPrompt, tools);

  let lastCompactionSeq = 0;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i].type === "context.compacted") {
      lastCompactionSeq = events[i].sequence;
      break;
    }
  }

  let measuredTokens = 0;
  let measuredSeq = 0;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event.sequence <= lastCompactionSeq) {
      break;
    }
    if (
      event.type === "message.created" &&
      event.data.role === "assistant" &&
      isRecord(event.data.usage)
    ) {
      const usage = event.data.usage;
      const input = numberOrZero(usage.inputTokens);
      const cacheRead = numberOrZero(usage.cacheReadTokens);
      const cacheWrite = numberOrZero(usage.cacheWriteTokens);
      const output = numberOrZero(usage.outputTokens);
      // Anthropic & Bedrock report `inputTokens` EXCLUDING cached tokens;
      // OpenAI, Gemini/VertexAI, and DeepSeek report `inputTokens` INCLUSIVE of
      // `cacheReadTokens`. Avoid double-counting `input + cacheRead`.
      const inputExcludesCache =
        providerName === "anthropic" ||
        providerName === "bedrock" ||
        (providerName === undefined && cacheWrite > 0);
      const promptTokens = inputExcludesCache
        ? input + cacheRead + cacheWrite
        : Math.max(input, cacheRead + cacheWrite);
      const total = promptTokens + output;
      if (total > 0) {
        measuredTokens = total;
        measuredSeq = event.sequence;
        break;
      }
    }
  }

  if (measuredTokens === 0) {
    return localEstimate;
  }

  let deltaTokens = 0;
  for (const event of events) {
    if (event.sequence <= measuredSeq) {
      continue;
    }
    if (event.type === "message.created") {
      deltaTokens += estimateJsonTokens(event.data.content);
    }
  }

  return Math.max(localEstimate, measuredTokens + deltaTokens);
}

/**
 * Detects context-window / prompt-too-long rejection errors across
 * Anthropic, OpenAI, Amazon Bedrock, Google Gemini, and DeepSeek.
 */
export function isContextOverflowError(error: unknown): boolean {
  const message = extractErrorText(error).toLowerCase();
  if (!message) {
    return false;
  }
  return (
    message.includes("context_length_exceeded") ||
    message.includes("maximum context length") ||
    message.includes("prompt is too long") ||
    message.includes("input is too long") ||
    message.includes("exceeds the context window") ||
    message.includes("context window exceeded") ||
    message.includes("exceeds maximum input") ||
    message.includes("exceeds the maximum number of tokens") ||
    message.includes("maximum token limit") ||
    message.includes("input token count") ||
    message.includes("too many tokens") ||
    message.includes("token count exceeds") ||
    message.includes("request too large")
  );
}

function extractErrorText(error: unknown): string {
  if (typeof error === "string") {
    return error;
  }
  if (error instanceof Error) {
    const cause = error.cause ? ` ${extractErrorText(error.cause)}` : "";
    return `${error.message}${cause}`;
  }
  if (isRecord(error) && typeof error.message === "string") {
    return error.message;
  }
  return "";
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
