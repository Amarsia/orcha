import type { ProviderMessage } from "../providers/types.js";
import type {
  ContextCompactOptions,
  ContextCompactionResult,
  SessionEvent,
} from "../types.js";
import {
  computeContextBreakdown,
  computeContextBudget,
  estimateMessagesTokens,
  estimateToolsTokens,
  isContextOverflowError,
  projectContextTokens,
  resolveContextConfig,
} from "./budget.js";
export type { ContextUsageBreakdown } from "./budget.js";
import {
  freezePastRuns,
  microCompactToolOutputs,
} from "./freeze.js";
import { extractLedger } from "./ledger.js";
import {
  buildContextMessages,
  hasSummarizedContext,
  latestCompactionEvent,
  projectMessagesWithCompaction,
} from "./replay.js";
import {
  executeSessionHistorySearch,
  SESSION_HISTORY_SEARCH_TOOL_NAME,
  sessionHistorySearchToolDefinition,
} from "./search.js";
import { summarizeAndCompact } from "./summarize.js";
import { CTX_ACTION_KEY_PREFIX } from "./types.js";
import type {
  ContextCompactedEventData,
  ContextPreparationResult,
  ContextRuntimeDependencies,
} from "./types.js";

export {
  buildContextMessages,
  computeContextBreakdown,
  computeContextBudget,
  CTX_ACTION_KEY_PREFIX,
  estimateToolsTokens,
  executeSessionHistorySearch,
  hasSummarizedContext,
  isContextOverflowError,
  latestCompactionEvent,
  projectContextTokens,
  resolveContextConfig,
  SESSION_HISTORY_SEARCH_TOOL_NAME,
  sessionHistorySearchToolDefinition,
};

export type {
  ContextBudget,
  ContextCompactedEventData,
  ContextCompactionStrategy,
  ContextDecision,
  ContextLedger,
  ContextPreparationResult,
  ContextRejectedApproach,
  ContextRuntimeDependencies,
  ContextSummary,
  ContextTriggerReason,
  ResolvedContextConfig,
  StubbedToolCallRecord,
} from "./types.js";

/**
 * Hook 1 — Run Start (Stage 0: Proactive Past-Run `$ref` Freezing).
 *
 * Called once when a new run `N` starts on an existing session:
 * - Freezes bulky tool results from completed runs `<= N - 2` into SessionDataStore
 * - Also freezes run `N - 1` if it is bulky (`>= previousRunInlineCapBytes`) OR idle
 *   longer than `idleCacheTtlMs` (so prompt cache is already expired).
 * - Leaves light run `N - 1` untouched within cache TTL for maximum prefix cache hit rate.
 */
export async function prepareContextForRun(
  events: SessionEvent[],
  currentRun: number,
  deps: ContextRuntimeDependencies,
  nowMs = Date.now(),
): Promise<ContextPreparationResult> {
  if (deps.config.strategy === "off") {
    return {
      events,
      messages: buildContextMessages(events, currentRun),
      compacted: false,
    };
  }

  const prev = latestCompactionEvent(events)?.data;
  const baselineMessages = buildContextMessages(events, currentRun);
  const tokensBefore = estimateMessagesTokens(
    baselineMessages,
    deps.systemPrompt,
    deps.tools,
  );

  const freezeResult = await freezePastRuns(
    events,
    currentRun,
    prev,
    deps.config,
    deps.dataHandle,
    nowMs,
  );

  if (!freezeResult.changed) {
    return {
      events,
      messages: baselineMessages,
      compacted: false,
    };
  }

  const ledger = extractLedger(events, prev?.ledger);
  const compactionData: ContextCompactedEventData = {
    compactionNumber: (prev?.compactionNumber ?? 0) + 1,
    strategy: "proactive_refs",
    summaryThroughSequence: prev?.summaryThroughSequence ?? 0,
    frozenThroughRun: freezeResult.frozenThroughRun,
    stubbedToolCalls: freezeResult.stubbedToolCalls,
    ...(prev?.summary ? { summary: prev.summary } : {}),
    ledger,
    activeSkills: ledger.activeSkills,
    tokensBefore,
    tokensAfter: 0,
    bytesOffloaded: freezeResult.bytesOffloaded,
    triggerReason: freezeResult.reason ?? "proactive_past_run",
  };

  const nextMessages = projectMessagesWithCompaction(
    events,
    compactionData,
    currentRun,
  );
  compactionData.tokensAfter = estimateMessagesTokens(
    nextMessages,
    deps.systemPrompt,
    deps.tools,
  );

  const compactionEvent = deps.writer.create(
    "context.compacted",
    compactionData as unknown as Record<string, unknown>,
  );
  await deps.appendEvents([compactionEvent]);

  return {
    events: [...events, compactionEvent],
    messages: nextMessages,
    compacted: true,
    compaction: compactionData,
  };
}

/**
 * Hook 2 — Before Every Provider Call (Budget Check -> Stage 1 -> Stage 2 -> Stage 3).
 *
 * Zero-cost fast path when projected tokens are below `triggerThreshold`.
 * When above threshold:
 * 1. Runs Stage 1 deterministic micro-compaction (offloads bulky/duplicate older tool outputs).
 * 2. If still above threshold AND `strategy === "auto"`, runs Stage 2 same-model structured
 *    delta state-merge (with Stage 3 fallback on failure).
 */
export async function prepareContextForModelCall(
  events: SessionEvent[],
  currentMessages: ProviderMessage[],
  currentRun: number,
  deps: ContextRuntimeDependencies,
): Promise<ContextPreparationResult> {
  if (deps.config.strategy === "off") {
    return {
      events,
      messages: currentMessages,
      compacted: false,
    };
  }

  const budget = computeContextBudget(
    deps.model,
    deps.maxOutputTokens,
    deps.config,
  );
  const projectedTokens = projectContextTokens(
    events,
    currentMessages,
    deps.systemPrompt,
    deps.tools,
    deps.providerName,
  );

  if (projectedTokens < budget.triggerThreshold) {
    return {
      events,
      messages: currentMessages,
      compacted: false,
    };
  }

  const prev = latestCompactionEvent(events)?.data;

  // Stage 1: Deterministic micro-compaction (zero LLM cost).
  const micro = await microCompactToolOutputs(
    events,
    currentRun,
    prev,
    deps.config,
    deps.dataHandle,
  );

  const ledgerNow = extractLedger(events, prev?.ledger);
  let activeEvents = events;
  let activeMessages = currentMessages;
  let activeCompaction = prev;

  if (micro.changed) {
    const pruneData: ContextCompactedEventData = {
      compactionNumber: (prev?.compactionNumber ?? 0) + 1,
      strategy: "prune",
      summaryThroughSequence: prev?.summaryThroughSequence ?? 0,
      frozenThroughRun: micro.frozenThroughRun,
      stubbedToolCalls: micro.stubbedToolCalls,
      ...(prev?.summary ? { summary: prev.summary } : {}),
      ledger: ledgerNow,
      activeSkills: ledgerNow.activeSkills,
      tokensBefore: projectedTokens,
      tokensAfter: 0,
      bytesOffloaded: micro.bytesOffloaded,
      triggerReason: "mid_run_threshold",
    };

    const prunedMessages = projectMessagesWithCompaction(
      events,
      pruneData,
      currentRun,
    );
    pruneData.tokensAfter = estimateMessagesTokens(
      prunedMessages,
      deps.systemPrompt,
      deps.tools,
    );

    if (
      pruneData.tokensAfter < budget.triggerThreshold ||
      deps.config.strategy === "prune"
    ) {
      const pruneEvent = deps.writer.create(
        "context.compacted",
        pruneData as unknown as Record<string, unknown>,
      );
      await deps.appendEvents([pruneEvent]);
      return {
        events: [...events, pruneEvent],
        messages: prunedMessages,
        compacted: true,
        compaction: pruneData,
      };
    }

    activeCompaction = pruneData;
    activeMessages = prunedMessages;
  } else if (deps.config.strategy === "prune") {
    return {
      events,
      messages: currentMessages,
      compacted: false,
    };
  }

  // Stage 2 + Stage 3: Same-model structured delta state-merge (or fallback).
  const outcome = await summarizeAndCompact({
    events: activeEvents,
    currentRun,
    previousCompaction: activeCompaction,
    stubbedToolCalls: micro.stubbedToolCalls,
    frozenThroughRun: micro.frozenThroughRun,
    bytesOffloaded: micro.bytesOffloaded,
    tokensBefore: projectedTokens,
    budget,
    triggerReason: "threshold",
    deps,
  });

  if (!outcome) {
    // Nothing safe to summarize further; if Stage 1 reclaimed bytes, persist Stage 1!
    if (micro.changed && activeCompaction) {
      const pruneEvent = deps.writer.create(
        "context.compacted",
        activeCompaction as unknown as Record<string, unknown>,
      );
      await deps.appendEvents([pruneEvent]);
      return {
        events: [...events, pruneEvent],
        messages: activeMessages,
        compacted: true,
        compaction: activeCompaction,
      };
    }
    return {
      events,
      messages: currentMessages,
      compacted: false,
    };
  }

  const compactionEvent = deps.writer.create(
    "context.compacted",
    outcome.compaction as unknown as Record<string, unknown>,
  );
  await deps.appendEvents([compactionEvent]);

  return {
    events: [...activeEvents, compactionEvent],
    messages: outcome.messages,
    compacted: true,
    compaction: outcome.compaction,
  };
}

/**
 * Hook 3 — Emergency Provider Overflow Recovery.
 *
 * Triggered only when a provider rejects a request for exceeding context length:
 * aggressively micro-compacts (keeping only the 1 newest tool step) and runs
 * Stage 2/3 forced compaction so the agent can transparently retry once.
 */
export async function recoverFromContextOverflow(
  events: SessionEvent[],
  currentMessages: ProviderMessage[],
  currentRun: number,
  deps: ContextRuntimeDependencies,
): Promise<ContextPreparationResult> {
  if (deps.config.strategy === "off") {
    return {
      events,
      messages: currentMessages,
      compacted: false,
    };
  }

  const budget = computeContextBudget(
    deps.model,
    deps.maxOutputTokens,
    deps.config,
  );
  const tokensBefore = estimateMessagesTokens(
    currentMessages,
    deps.systemPrompt,
    deps.tools,
  );
  const prev = latestCompactionEvent(events)?.data;

  // Aggressively offload almost all tool results first (keep only latest 1).
  const micro = await microCompactToolOutputs(
    events,
    currentRun,
    prev,
    {
      ...deps.config,
      minStubBytes: 256,
    },
    deps.dataHandle,
    { protectRecentToolSteps: 1 },
  );

  // Force a deeper cut preserving half the normal recent budget.
  const emergencyBudget = {
    ...budget,
    preserveRecentBudget: Math.max(
      512,
      Math.floor(budget.preserveRecentBudget * 0.5),
    ),
  };

  if (deps.config.strategy === "auto") {
    const outcome = await summarizeAndCompact({
      events,
      currentRun,
      previousCompaction: prev,
      stubbedToolCalls: micro.stubbedToolCalls,
      frozenThroughRun: micro.frozenThroughRun,
      bytesOffloaded: micro.bytesOffloaded,
      tokensBefore,
      budget: emergencyBudget,
      triggerReason: "provider_overflow",
      deps,
      forceCut: true,
    });

    if (outcome) {
      const compactionEvent = deps.writer.create(
        "context.compacted",
        outcome.compaction as unknown as Record<string, unknown>,
      );
      await deps.appendEvents([compactionEvent]);
      return {
        events: [...events, compactionEvent],
        messages: outcome.messages,
        compacted: true,
        compaction: outcome.compaction,
      };
    }
  }

  if (micro.changed) {
    const ledger = extractLedger(events, prev?.ledger);
    const pruneData: ContextCompactedEventData = {
      compactionNumber: (prev?.compactionNumber ?? 0) + 1,
      strategy: "prune",
      summaryThroughSequence: prev?.summaryThroughSequence ?? 0,
      frozenThroughRun: micro.frozenThroughRun,
      stubbedToolCalls: micro.stubbedToolCalls,
      ...(prev?.summary ? { summary: prev.summary } : {}),
      ledger,
      activeSkills: ledger.activeSkills,
      tokensBefore,
      tokensAfter: 0,
      bytesOffloaded: micro.bytesOffloaded,
      triggerReason: "provider_overflow",
    };
    const nextMessages = projectMessagesWithCompaction(
      events,
      pruneData,
      currentRun,
    );
    pruneData.tokensAfter = estimateMessagesTokens(
      nextMessages,
      deps.systemPrompt,
      deps.tools,
    );
    const pruneEvent = deps.writer.create(
      "context.compacted",
      pruneData as unknown as Record<string, unknown>,
    );
    await deps.appendEvents([pruneEvent]);
    return {
      events: [...events, pruneEvent],
      messages: nextMessages,
      compacted: true,
      compaction: pruneData,
    };
  }

  return {
    events,
    messages: currentMessages,
    compacted: false,
  };
}

/**
 * Hook 4 — Explicit Manual Compaction (`agent.compact(sessionId, { focus? })`).
 */
export async function compactSessionManually(
  events: SessionEvent[],
  deps: ContextRuntimeDependencies,
  options?: ContextCompactOptions,
): Promise<ContextCompactionResult> {
  const prev = latestCompactionEvent(events)?.data;
  const baselineMessages = buildContextMessages(events);
  const tokensBefore = estimateMessagesTokens(
    baselineMessages,
    deps.systemPrompt,
    deps.tools,
  );
  const latestRun = Math.max(0, ...events.map((e) => e.run ?? 0));

  const micro = await microCompactToolOutputs(
    events,
    latestRun + 1,
    prev,
    deps.config,
    deps.dataHandle,
    { protectRecentToolSteps: 0 },
  );

  const budget = computeContextBudget(
    deps.model,
    deps.maxOutputTokens,
    deps.config,
  );

  const outcome = await summarizeAndCompact({
    events,
    currentRun: latestRun + 1,
    previousCompaction: prev,
    stubbedToolCalls: micro.stubbedToolCalls,
    frozenThroughRun: micro.frozenThroughRun,
    bytesOffloaded: micro.bytesOffloaded,
    tokensBefore,
    budget: {
      ...budget,
      preserveRecentBudget: Math.max(
        512,
        Math.floor(budget.preserveRecentBudget * 0.5),
      ),
    },
    triggerReason: "manual",
    deps,
    focus: options?.focus,
    forceCut: true,
  });

  if (outcome) {
    const compactionEvent = deps.writer.create(
      "context.compacted",
      outcome.compaction as unknown as Record<string, unknown>,
      "session",
    );
    await deps.appendEvents([compactionEvent]);
    return {
      sessionId: deps.sessionId,
      compacted: true,
      strategy: outcome.compaction.strategy,
      tokensBefore: outcome.compaction.tokensBefore,
      tokensAfter: outcome.compaction.tokensAfter,
      bytesOffloaded: outcome.compaction.bytesOffloaded,
      compactionNumber: outcome.compaction.compactionNumber,
    };
  }

  if (micro.changed) {
    const ledger = extractLedger(events, prev?.ledger);
    const pruneData: ContextCompactedEventData = {
      compactionNumber: (prev?.compactionNumber ?? 0) + 1,
      strategy: "prune",
      summaryThroughSequence: prev?.summaryThroughSequence ?? 0,
      frozenThroughRun: micro.frozenThroughRun,
      stubbedToolCalls: micro.stubbedToolCalls,
      ...(prev?.summary ? { summary: prev.summary } : {}),
      ledger,
      activeSkills: ledger.activeSkills,
      tokensBefore,
      tokensAfter: 0,
      bytesOffloaded: micro.bytesOffloaded,
      triggerReason: "manual",
    };
    const nextMessages = projectMessagesWithCompaction(events, pruneData);
    pruneData.tokensAfter = estimateMessagesTokens(
      nextMessages,
      deps.systemPrompt,
      deps.tools,
    );
    const pruneEvent = deps.writer.create(
      "context.compacted",
      pruneData as unknown as Record<string, unknown>,
      "session",
    );
    await deps.appendEvents([pruneEvent]);
    return {
      sessionId: deps.sessionId,
      compacted: true,
      strategy: "prune",
      tokensBefore: pruneData.tokensBefore,
      tokensAfter: pruneData.tokensAfter,
      bytesOffloaded: pruneData.bytesOffloaded,
      compactionNumber: pruneData.compactionNumber,
    };
  }

  return {
    sessionId: deps.sessionId,
    compacted: false,
    tokensBefore,
    tokensAfter: tokensBefore,
    bytesOffloaded: 0,
    compactionNumber: prev?.compactionNumber ?? 0,
  };
}
