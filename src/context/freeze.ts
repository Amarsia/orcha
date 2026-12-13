import type { ProviderToolResult } from "../providers/types.js";
import type { SessionDataHandle } from "../storage/session-data-store.js";
import type { SessionEvent } from "../types.js";
import { utf8ByteLength } from "./budget.js";
import { buildActionHint, canonicalArgsKey } from "./ledger.js";
import { CTX_ACTION_KEY_PREFIX } from "./types.js";
import type {
  ContextCompactedEventData,
  ResolvedContextConfig,
  StubbedToolCallRecord,
} from "./types.js";

export interface ToolCallEnvelope {
  callId: string;
  toolName: string;
  arguments: unknown;
  run: number;
  sequence: number;
  output: unknown;
  contents?: unknown[];
  isError?: boolean;
  bytes: number;
}

export interface FreezeStageResult {
  changed: boolean;
  frozenThroughRun: number;
  stubbedToolCalls: Record<string, StubbedToolCallRecord>;
  bytesOffloaded: number;
  reason?: "proactive_past_run" | "idle_cleanup" | "mid_run_threshold";
}

/**
 * Formats a deterministic, byte-stable stub for an archived tool output.
 * Because the stub is computed exclusively from immutable fields in
 * `StubbedToolCallRecord`, it NEVER drifts across turns — preserving
 * provider prompt-cache hits on frozen past runs.
 */
export function formatStubbedToolOutput(
  record: StubbedToolCallRecord,
): Record<string, unknown> {
  if (record.supersededByCallId) {
    return {
      compacted: true,
      superseded: true,
      tool: record.toolName,
      run: record.run,
      ...(record.hint ? { hint: record.hint } : {}),
      ref: `$ref:${record.sessionDataKey}`,
      note: `Earlier identical ${record.toolName} result superseded by later call; inspect with session_read("${record.sessionDataKey}") if needed.`,
    };
  }
  return {
    compacted: true,
    tool: record.toolName,
    run: record.run,
    bytes: record.bytes,
    ...(record.hint ? { hint: record.hint } : {}),
    ref: `$ref:${record.sessionDataKey}`,
    note: `Output (${formatBytes(record.bytes)}) archived in session storage. Use session_read("${record.sessionDataKey}") only if you need exact raw contents.`,
  };
}

/**
 * Stage 0 — Proactive Past-Run `$ref` Freezing (runs at start of Run N).
 *
 * Policy (cache-aware hybrid):
 * - Completed runs `<= N - 2` are always frozen (bulky tool outputs offloaded to `$ref`).
 * - Immediately previous run `N - 1` stays inline while light AND within the cache TTL,
 *   unless its inline tool outputs exceed `previousRunInlineCapBytes` OR the session
 *   was idle longer than `idleCacheTtlMs` (when cache has already expired anyway).
 */
export async function freezePastRuns(
  events: readonly SessionEvent[],
  currentRun: number,
  previousCompaction: ContextCompactedEventData | undefined,
  config: ResolvedContextConfig,
  dataHandle: SessionDataHandle,
  nowMs = Date.now(),
): Promise<FreezeStageResult> {
  const completedRuns = collectCompletedRuns(events, currentRun);
  const prevFrozenThrough = previousCompaction?.frozenThroughRun ?? 0;
  const existingStubs: Record<string, StubbedToolCallRecord> = {
    ...(previousCompaction?.stubbedToolCalls ?? {}),
  };

  if (completedRuns.length === 0) {
    return {
      changed: false,
      frozenThroughRun: prevFrozenThrough,
      stubbedToolCalls: existingStubs,
      bytesOffloaded: 0,
    };
  }

  const envelopes = extractToolCallEnvelopes(
    events,
    previousCompaction?.summaryThroughSequence ?? 0,
  );

  // Determine which completed runs should be frozen now without busting a larger
  // warm cached suffix behind a tiny older run.
  const latestCompletedRun = completedRuns[completedRuns.length - 1];
  const runsToFreeze = new Set<number>();
  let reason: "proactive_past_run" | "idle_cleanup" = "proactive_past_run";

  const idleExpired = isPreviousRunCacheExpired(
    events,
    latestCompletedRun,
    config.idleCacheTtlMs,
    nowMs,
  );

  // Immediately freeze bulky run N-1 (nothing cached after N-1 yet -> zero suffix
  // cache invalidation!) or any run when idle cache TTL has already expired.
  if (
    latestCompletedRun === currentRun - 1 &&
    latestCompletedRun > prevFrozenThrough
  ) {
    const prevRunBytes = envelopes
      .filter(
        (env) =>
          env.run === latestCompletedRun && !existingStubs[env.callId],
      )
      .reduce((sum, env) => sum + env.bytes, 0);

    if (prevRunBytes >= config.previousRunInlineCapBytes || idleExpired) {
      runsToFreeze.add(latestCompletedRun);
      if (idleExpired && prevRunBytes < config.previousRunInlineCapBytes) {
        reason = "idle_cleanup";
      }
    }
  }

  // For older completed runs (<= N-2), only freeze retroactively while the cache
  // is still warm if the reclaimable tool bytes exceed the warm cached suffix
  // that follows the earliest mutated run (net positive cache math). When cache
  // has already expired, sweep all unfrozen runs freely.
  const olderCandidateRuns = completedRuns.filter(
    (runNumber) =>
      runNumber > prevFrozenThrough && runNumber <= currentRun - 2,
  );
  if (olderCandidateRuns.length > 0) {
    if (idleExpired) {
      for (const runNumber of olderCandidateRuns) {
        runsToFreeze.add(runNumber);
      }
      if (runsToFreeze.size > 0 && reason !== "proactive_past_run") {
        reason = "idle_cleanup";
      }
    } else {
      const olderCandidateSet = new Set(olderCandidateRuns);
      let earliestMutatedRun = Infinity;
      let reclaimableBytes = 0;
      for (const env of envelopes) {
        if (
          olderCandidateSet.has(env.run) &&
          !existingStubs[env.callId] &&
          env.bytes >= config.minStubBytes
        ) {
          reclaimableBytes += env.bytes;
          if (env.run < earliestMutatedRun) {
            earliestMutatedRun = env.run;
          }
        }
      }
      if (reclaimableBytes > 0 && Number.isFinite(earliestMutatedRun)) {
        const suffixBytes = estimateRunPayloadBytesAfter(
          events,
          earliestMutatedRun,
          previousCompaction?.summaryThroughSequence ?? 0,
        );
        if (reclaimableBytes >= suffixBytes) {
          for (const runNumber of olderCandidateRuns) {
            runsToFreeze.add(runNumber);
          }
        }
      }
    }
  }

  if (runsToFreeze.size === 0) {
    return {
      changed: false,
      frozenThroughRun: prevFrozenThrough,
      stubbedToolCalls: existingStubs,
      bytesOffloaded: 0,
    };
  }

  // Deduplicate identical repeated calls within or across frozen runs first,
  // and offload any remaining bulky (>= minStubBytes) tool results in frozen runs.
  const latestCallByKey = new Map<string, ToolCallEnvelope>();
  for (const env of envelopes) {
    if (!env.isError) {
      latestCallByKey.set(canonicalArgsKey(env.toolName, env.arguments), env);
    }
  }

  let bytesOffloaded = 0;
  let newStubsCount = 0;

  for (const env of envelopes) {
    if (!runsToFreeze.has(env.run) || existingStubs[env.callId]) {
      continue;
    }
    const key = canonicalArgsKey(env.toolName, env.arguments);
    const newest = latestCallByKey.get(key);
    const isSuperseded =
      !env.isError && newest !== undefined && newest.callId !== env.callId;
    const isBulky = env.bytes >= config.minStubBytes;

    if (!isSuperseded && !isBulky) {
      continue;
    }

    const hint = buildActionHint(env.arguments);
    const existingRefKey = extractExistingSessionRefKey(env.output);
    let storageKey: string;
    if (
      existingRefKey &&
      (await dataHandle.get(existingRefKey)) !== undefined
    ) {
      storageKey = existingRefKey;
    } else {
      storageKey = buildActionStorageKey(env.toolName, hint, env.callId);
      await persistArchivedToolOutput(dataHandle, storageKey, env);
    }

    existingStubs[env.callId] = {
      toolName: env.toolName,
      run: env.run,
      bytes: env.bytes,
      sessionDataKey: storageKey,
      ...(hint ? { hint } : {}),
      ...(isSuperseded && newest
        ? { supersededByCallId: newest.callId }
        : {}),
    };
    bytesOffloaded += env.bytes;
    newStubsCount += 1;
  }

  const nextFrozenThrough = Math.max(
    prevFrozenThrough,
    ...runsToFreeze,
  );

  // Only emit a compaction event if we actually offloaded at least one tool result
  // OR advanced frozenThroughRun with actual stubs to record.
  return {
    changed: newStubsCount > 0,
    frozenThroughRun: nextFrozenThrough,
    stubbedToolCalls: existingStubs,
    bytesOffloaded,
    reason,
  };
}

/**
 * Stage 1 — Mid-Run Deterministic Micro-Compaction (Pruning + Deduplication).
 *
 * Triggered when projected context tokens cross `triggerThreshold`:
 * 1. Freezes ALL completed prior runs (including N-1).
 * 2. Inside the active run, protects the newest `keepRecentToolSteps` tool calls,
 *    deduplicates older identical calls, and offloads older bulky (`>= minStubBytes`)
 *    outputs into `SessionDataStore` with `$ref` stubs.
 */
export async function microCompactToolOutputs(
  events: readonly SessionEvent[],
  currentRun: number,
  previousCompaction: ContextCompactedEventData | undefined,
  config: ResolvedContextConfig,
  dataHandle: SessionDataHandle,
  options?: { protectRecentToolSteps?: number },
): Promise<FreezeStageResult> {
  const prevFrozenThrough = previousCompaction?.frozenThroughRun ?? 0;
  const existingStubs: Record<string, StubbedToolCallRecord> = {
    ...(previousCompaction?.stubbedToolCalls ?? {}),
  };

  const envelopes = extractToolCallEnvelopes(
    events,
    previousCompaction?.summaryThroughSequence ?? 0,
  );
  if (envelopes.length === 0) {
    return {
      changed: false,
      frozenThroughRun: prevFrozenThrough,
      stubbedToolCalls: existingStubs,
      bytesOffloaded: 0,
    };
  }

  const protectCount =
    options?.protectRecentToolSteps ?? config.keepRecentToolSteps;
  const currentRunEnvelopes = envelopes.filter((env) => env.run === currentRun);
  const protectedCallIds = new Set(
    currentRunEnvelopes
      .slice(Math.max(0, currentRunEnvelopes.length - protectCount))
      .map((env) => env.callId),
  );

  const latestCallByKey = new Map<string, ToolCallEnvelope>();
  for (const env of envelopes) {
    if (!env.isError) {
      latestCallByKey.set(canonicalArgsKey(env.toolName, env.arguments), env);
    }
  }

  let bytesOffloaded = 0;
  let newStubsCount = 0;
  let maxFrozenCompletedRun = prevFrozenThrough;

  for (const env of envelopes) {
    if (existingStubs[env.callId]) {
      continue;
    }
    if (env.run < currentRun) {
      maxFrozenCompletedRun = Math.max(maxFrozenCompletedRun, env.run);
    }
    if (protectedCallIds.has(env.callId)) {
      continue;
    }

    const key = canonicalArgsKey(env.toolName, env.arguments);
    const newest = latestCallByKey.get(key);
    const isSuperseded =
      !env.isError && newest !== undefined && newest.callId !== env.callId;
    const isBulky = env.bytes >= config.minStubBytes;

    if (!isSuperseded && !isBulky) {
      continue;
    }

    const hint = buildActionHint(env.arguments);
    const existingRefKey = extractExistingSessionRefKey(env.output);
    let storageKey: string;
    if (
      existingRefKey &&
      (await dataHandle.get(existingRefKey)) !== undefined
    ) {
      storageKey = existingRefKey;
    } else {
      storageKey = buildActionStorageKey(env.toolName, hint, env.callId);
      await persistArchivedToolOutput(dataHandle, storageKey, env);
    }

    existingStubs[env.callId] = {
      toolName: env.toolName,
      run: env.run,
      bytes: env.bytes,
      sessionDataKey: storageKey,
      ...(hint ? { hint } : {}),
      ...(isSuperseded && newest
        ? { supersededByCallId: newest.callId }
        : {}),
    };
    bytesOffloaded += env.bytes;
    newStubsCount += 1;
  }

  return {
    changed: newStubsCount > 0,
    frozenThroughRun: maxFrozenCompletedRun,
    stubbedToolCalls: existingStubs,
    bytesOffloaded,
    reason: "mid_run_threshold",
  };
}

/**
 * Extracts tool call/result envelopes after `afterSequence` from session events.
 */
export function extractToolCallEnvelopes(
  events: readonly SessionEvent[],
  afterSequence = 0,
): ToolCallEnvelope[] {
  const callMeta = new Map<
    string,
    { toolName: string; arguments: unknown; run: number }
  >();

  for (const event of events) {
    if (event.sequence <= afterSequence || typeof event.run !== "number") {
      continue;
    }
    if (
      event.type === "message.created" &&
      event.data.role === "assistant" &&
      Array.isArray(event.data.content)
    ) {
      const blocks = Array.isArray(event.data.llmContent)
        ? event.data.llmContent
        : event.data.content;
      for (const block of blocks) {
        if (
          isRecord(block) &&
          block.type === "tool_call" &&
          typeof block.callId === "string" &&
          typeof block.name === "string"
        ) {
          callMeta.set(block.callId, {
            toolName: block.name,
            arguments: block.arguments ?? {},
            run: event.run,
          });
        }
      }
    }
  }

  const envelopes: ToolCallEnvelope[] = [];
  for (const event of events) {
    if (event.sequence <= afterSequence || typeof event.run !== "number") {
      continue;
    }
    if (
      event.type === "message.created" &&
      event.data.role === "tool" &&
      Array.isArray(event.data.content)
    ) {
      for (const rawResult of event.data.content) {
        if (!isRecord(rawResult) || typeof rawResult.callId !== "string") {
          continue;
        }
        const meta = callMeta.get(rawResult.callId);
        if (!meta) {
          continue;
        }
        // Never re-stub an already-stubbed or tiny session_read/load_skill helper output
        // unless it's actually large (session_read returning 50KB of a file SHOULD be stubbed!).
        const output = rawResult.output;
        if (isRecord(output) && output.compacted === true && typeof output.ref === "string") {
          continue;
        }
        const contents = Array.isArray(rawResult.contents)
          ? rawResult.contents
          : undefined;
        const bytes = measureToolResultBytes(output, contents);
        envelopes.push({
          callId: rawResult.callId,
          toolName: meta.toolName,
          arguments: meta.arguments,
          run: event.run,
          sequence: event.sequence,
          output,
          ...(contents && contents.length > 0 ? { contents } : {}),
          ...(rawResult.isError === true ? { isError: true } : {}),
          bytes,
        });
      }
    }
  }

  return envelopes;
}

function collectCompletedRuns(
  events: readonly SessionEvent[],
  currentRun: number,
): number[] {
  const runs = new Set<number>();
  for (const event of events) {
    if (
      typeof event.run === "number" &&
      event.run < currentRun &&
      (event.type === "run.completed" ||
        (event.type === "run.paused" && event.data.status === "paused"))
    ) {
      runs.add(event.run);
    }
  }
  return [...runs].sort((a, b) => a - b);
}

function estimateRunPayloadBytesAfter(
  events: readonly SessionEvent[],
  afterRun: number,
  afterSequence: number,
): number {
  let bytes = 0;
  for (const event of events) {
    if (event.sequence <= afterSequence) {
      continue;
    }
    if (event.run === undefined || event.run <= afterRun) {
      continue;
    }
    if (event.type === "message.created") {
      try {
        bytes += utf8ByteLength(JSON.stringify(event.data.content ?? ""));
      } catch {
        // Ignore unserializable metadata.
      }
    }
  }
  return bytes;
}

function isPreviousRunCacheExpired(
  events: readonly SessionEvent[],
  runNumber: number,
  idleCacheTtlMs: number,
  nowMs: number,
): boolean {
  if (idleCacheTtlMs <= 0) {
    return true;
  }
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (
      event.run === runNumber &&
      (event.type === "run.completed" || event.type === "run.paused")
    ) {
      const endedMs = Date.parse(event.timestamp);
      if (Number.isFinite(endedMs)) {
        return nowMs - endedMs >= idleCacheTtlMs;
      }
      return false;
    }
  }
  return false;
}

async function persistArchivedToolOutput(
  dataHandle: SessionDataHandle,
  storageKey: string,
  env: ToolCallEnvelope,
): Promise<void> {
  const payload =
    env.contents && env.contents.length > 0
      ? {
          tool: env.toolName,
          run: env.run,
          callId: env.callId,
          arguments: env.arguments,
          output: env.output,
          contents: env.contents,
        }
      : {
          tool: env.toolName,
          run: env.run,
          callId: env.callId,
          arguments: env.arguments,
          output: env.output,
        };
  await dataHandle.set(storageKey, payload);
}

function extractExistingSessionRefKey(output: unknown): string | undefined {
  if (!output || typeof output !== "object" || Array.isArray(output)) {
    return undefined;
  }
  const ref = (output as Record<string, unknown>)._sessionRef;
  if (typeof ref !== "string" || !ref.startsWith("session://")) {
    return undefined;
  }
  const key = ref.slice("session://".length).split("#")[0]?.trim();
  return key || undefined;
}

function buildActionStorageKey(
  toolName: string,
  hint: string | undefined,
  callId: string,
): string {
  const safeTool = sanitizeKeyPart(toolName).slice(0, 32) || "tool";
  const targetSlug = extractHintSlug(hint);
  const shortId = sanitizeKeyPart(callId).slice(-6) || "id";
  return targetSlug
    ? `${CTX_ACTION_KEY_PREFIX}${safeTool}_${targetSlug}_${shortId}`
    : `${CTX_ACTION_KEY_PREFIX}${safeTool}_${shortId}`;
}

function extractHintSlug(hint: string | undefined): string {
  if (!hint) {
    return "";
  }
  // `hint` is formatted like `path="src/billing/checkout.ts"` or `service="billing-api"`.
  const valueMatch = hint.match(/=\s*"([^"]+)"/);
  const raw = valueMatch ? valueMatch[1] : hint;
  return sanitizeKeyPart(raw).slice(0, 48);
}

function sanitizeKeyPart(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
}

function measureToolResultBytes(
  output: unknown,
  contents?: unknown[],
): number {
  let total = 0;
  try {
    total += utf8ByteLength(
      typeof output === "string" ? output : JSON.stringify(output ?? null),
    );
  } catch {
    total += 64;
  }
  if (contents && contents.length > 0) {
    try {
      total += utf8ByteLength(JSON.stringify(contents));
    } catch {
      total += 1_024;
    }
  }
  return total;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${bytes} B`;
}

export function applyStubToToolResult(
  result: ProviderToolResult,
  stubbedToolCalls: Record<string, StubbedToolCallRecord>,
): ProviderToolResult {
  const stub = stubbedToolCalls[result.callId];
  if (!stub) {
    return result;
  }
  return {
    callId: result.callId,
    output: formatStubbedToolOutput(stub),
    ...(result.isError ? { isError: true } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
