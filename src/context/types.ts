import type {
  ProviderMessage,
  ProviderResponseGenerator,
  ProviderToolDefinition,
} from "../providers/types.js";
import type { SessionDataHandle } from "../storage/session-data-store.js";
import type {
  ContextCompactOptions,
  ContextCompactionResult,
  ContextManagementConfiguration,
  ProviderConfiguration,
  ProviderName,
  SessionEvent,
} from "../types.js";
import type { SessionEventWriter } from "../runtime/session-events.js";

export type {
  ContextCompactOptions,
  ContextCompactionResult,
  ContextManagementConfiguration,
};

/** Reserved SessionDataStore key prefix for archived compacted tool outputs. */
export const CTX_ACTION_KEY_PREFIX = "archived_tool_";

export type ContextCompactionStrategy =
  | "proactive_refs"
  | "prune"
  | "summarize"
  | "fallback";

export type ContextTriggerReason =
  | "proactive_past_run"
  | "idle_cleanup"
  | "threshold"
  | "mid_run_threshold"
  | "provider_overflow"
  | "manual";

export interface ContextDecision {
  what: string;
  why: string;
  superseded?: boolean;
}

export interface ContextRejectedApproach {
  approach: string;
  why: string;
}

/**
 * Structured state snapshot maintained across compactions via delta merge
 * (never nested prose re-summarization).
 */
export interface ContextSummary {
  goal: string;
  constraints: string[];
  progress: string[];
  decisions: ContextDecision[];
  rejected: ContextRejectedApproach[];
  keyFacts: string[];
  open: string[];
}

/**
 * Deterministic, code-extracted facts carried forward verbatim across
 * compactions so the LLM never has to re-type or remember exact strings.
 */
export interface ContextLedger {
  /** Immutable anchor captured once from the session's initial user objective. */
  originalGoal?: string;
  /** Compact action execution counts across compacted history. */
  actionsExecuted: Record<string, number>;
  /** Unresolved error summaries not yet followed by a later success. */
  unresolvedErrors: string[];
  /** Exact paths, URLs, UUIDs, ticket IDs, and $ref keys extracted by code. */
  identifiers: string[];
  /** Active loaded skill names preserved across every compaction. */
  activeSkills: string[];
}

export interface StubbedToolCallRecord {
  toolName: string;
  run: number;
  bytes: number;
  sessionDataKey: string;
  hint?: string;
  supersededByCallId?: string;
}

export interface ContextCompactedEventData {
  compactionNumber: number;
  strategy: ContextCompactionStrategy;
  /**
   * Highest event sequence replaced by `summary` + `ledger` (0 when only
   * deterministic `$ref` freezing / pruning has occurred).
   */
  summaryThroughSequence: number;
  /** Highest completed run whose bulky tool outputs have been frozen to `$ref`. */
  frozenThroughRun: number;
  /** Cumulative map of toolCallId -> deterministic stub metadata. */
  stubbedToolCalls: Record<string, StubbedToolCallRecord>;
  summary?: ContextSummary;
  ledger: ContextLedger;
  activeSkills: string[];
  tokensBefore: number;
  tokensAfter: number;
  bytesOffloaded: number;
  triggerReason: ContextTriggerReason;
}

export interface ResolvedContextConfig {
  strategy: "auto" | "prune" | "off";
  maxTokens?: number;
  triggerPercent: number;
  triggerTokenCap: number;
  preserveRecentRatio: number;
  previousRunInlineCapBytes: number;
  minStubBytes: number;
  idleCacheTtlMs: number;
  keepRecentToolSteps: number;
  summaryBudgetTokens: number;
}

export interface ContextBudget {
  contextWindow: number;
  usableWindow: number;
  triggerThreshold: number;
  targetAfterCompaction: number;
  preserveRecentBudget: number;
}

/**
 * Narrow runtime interface injected by RuntimeAgent into `src/context/`.
 * Keeps the context subsystem completely decoupled from agent internals.
 */
export interface ContextRuntimeDependencies {
  sessionId: string;
  agentKey: string;
  providerName: ProviderName;
  providerConfiguration?: ProviderConfiguration;
  model: string;
  region?: string;
  maxOutputTokens?: number;
  systemPrompt: string;
  /** Full provider tool definitions (actions, MCP, skills, subagents, session storage, history search). */
  tools?: readonly ProviderToolDefinition[];
  config: ResolvedContextConfig;
  dataHandle: SessionDataHandle;
  writer: SessionEventWriter;
  appendEvents: (events: SessionEvent[]) => Promise<void>;
  generateProviderResponse?: ProviderResponseGenerator;
  signal?: AbortSignal;
}

export interface ContextPreparationResult {
  events: SessionEvent[];
  messages: ProviderMessage[];
  compacted: boolean;
  compaction?: ContextCompactedEventData;
}
