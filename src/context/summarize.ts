import type { ProviderMessage } from "../providers/types.js";
import type { SessionEvent } from "../types.js";
import {
  estimateJsonTokens,
  estimateMessagesTokens,
  estimateTextTokens,
  estimateToolsTokens,
  isContextOverflowError,
} from "./budget.js";
import { extractLedger } from "./ledger.js";
import {
  projectMessagesWithCompaction,
  repairToolCallPairs,
} from "./replay.js";
import type {
  ContextBudget,
  ContextCompactedEventData,
  ContextDecision,
  ContextLedger,
  ContextRejectedApproach,
  ContextRuntimeDependencies,
  ContextSummary,
  ContextTriggerReason,
  StubbedToolCallRecord,
} from "./types.js";

const COMPACTION_XML_TEMPLATE = `<overview>
One or two concise sentences describing what this conversation is about — the user's overall goal, active topic(s), or situation.
</overview>
<preferences_and_constraints>
- Explicit user preferences, rules, policies, tone/format requirements, or hard constraints (one per line)
</preferences_and_constraints>
<topics_and_progress>
- Key topics discussed, completed steps, or outcomes reached so far (max 10 concise lines)
</topics_and_progress>
<decisions>
- [ACTIVE] Decision, conclusion, or agreed choice | why: Rationale
- [SUPERSEDED] Earlier choice that changed | why: Why it changed
</decisions>
<avoid>
- Ruled-out options, failed attempts, or dead ends not to repeat | why: Reason
</avoid>
<important_facts>
- Important concrete facts, entities, names, dates, numbers, IDs, errors, or findings established in the conversation (max 12 concise lines)
</important_facts>
<open_items>
- Unanswered questions, pending follow-ups, or next steps
</open_items>`;

export interface SummarizeCompactionParams {
  events: SessionEvent[];
  currentRun: number;
  previousCompaction?: ContextCompactedEventData;
  stubbedToolCalls: Record<string, StubbedToolCallRecord>;
  frozenThroughRun: number;
  bytesOffloaded: number;
  tokensBefore: number;
  budget: ContextBudget;
  triggerReason: ContextTriggerReason;
  deps: ContextRuntimeDependencies;
  focus?: string;
  forceCut?: boolean;
}

export interface SummarizeCompactionOutcome {
  compaction: ContextCompactedEventData;
  messages: ProviderMessage[];
}

/**
 * Finds the highest safe event sequence we can compact while preserving at
 * least `preserveRecentBudget` tokens of recent conversation (and never
 * splitting a `tool_call` / `tool_result` pair or cutting the active user turn
 * when avoidable).
 */
export function findSafeSummaryCutSequence(
  events: readonly SessionEvent[],
  previousSummaryThroughSequence: number,
  preserveRecentBudget: number,
  forceCut = false,
): number {
  const candidates = collectSafeCutCandidates(
    events,
    previousSummaryThroughSequence,
  );
  if (candidates.length === 0) {
    return previousSummaryThroughSequence;
  }

  // Accumulate message token cost from the end backwards until we hit preserveRecentBudget.
  let tailTokens = 0;
  let cutIndex = -1;

  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const seg = candidates[i];
    if (tailTokens + seg.tokens > preserveRecentBudget) {
      cutIndex = i;
      break;
    }
    tailTokens += seg.tokens;
  }

  // If forceCut (manual compact or emergency overflow) and even the budget check
  // kept everything, cut all but the single latest safe segment (or all if >= 2).
  if (cutIndex < 0 && forceCut && candidates.length >= 2) {
    cutIndex = candidates.length - 2;
  }

  if (cutIndex < 0) {
    return previousSummaryThroughSequence;
  }

  return candidates[cutIndex].endSequence;
}

/**
 * Stage 2 (Same-Model Structured Delta State-Merge) + Stage 3 (Validation,
 * Retry & Boundary-Drop Fallback).
 *
 * Anti-drift design:
 * 1. Never nests prose summaries — merges structured `ContextSummary` JSON
 *    delta against `previousCompaction.summary` using only NEW events since
 *    `previousSummaryThroughSequence`.
 * 2. Code-extracted `ContextLedger` (originalGoal, identifiers, unresolvedErrors,
 *    activeSkills) is immutable and never left to LLM memory.
 * 3. Oversized slices (> 50% usable window) are split at safe turn boundaries
 *    and merged chunk-by-chunk sequentially.
 * 4. Strict P0 -> P4 priority eviction keeps the merged summary within
 *    `config.summaryBudgetTokens` across Compaction #2, #3, #4+.
 */
export async function summarizeAndCompact(
  params: SummarizeCompactionParams,
): Promise<SummarizeCompactionOutcome | undefined> {
  const {
    events,
    currentRun,
    previousCompaction,
    stubbedToolCalls,
    frozenThroughRun,
    bytesOffloaded,
    tokensBefore,
    budget,
    triggerReason,
    deps,
    focus,
    forceCut,
  } = params;

  const prevCutoff = previousCompaction?.summaryThroughSequence ?? 0;
  const cutSequence = findSafeSummaryCutSequence(
    events,
    prevCutoff,
    budget.preserveRecentBudget,
    forceCut,
  );

  if (cutSequence <= prevCutoff) {
    return undefined;
  }

  const ledger = extractLedger(
    events,
    previousCompaction?.ledger,
    cutSequence,
  );
  const activeSkills = [...ledger.activeSkills];

  // Collect all replayable messages strictly within (prevCutoff, cutSequence].
  const sliceEvents = events.filter(
    (e) =>
      (e.sequence > prevCutoff && e.sequence <= cutSequence) ||
      e.type === "run.completed" ||
      e.type === "run.paused",
  );
  const previewCompactionForSlice: ContextCompactedEventData = {
    compactionNumber: (previousCompaction?.compactionNumber ?? 0) + 1,
    strategy: "summarize",
    summaryThroughSequence: 0,
    frozenThroughRun,
    stubbedToolCalls,
    ledger,
    activeSkills,
    tokensBefore,
    tokensAfter: tokensBefore,
    bytesOffloaded,
    triggerReason,
  };
  const rawSliceMessages = projectMessagesWithCompaction(
    sliceEvents.filter(
      (e) =>
        e.type !== "message.created" ||
        (e.sequence > prevCutoff && e.sequence <= cutSequence),
    ),
    previewCompactionForSlice,
    currentRun,
  );

  // Split into safe chunks reserving headroom for systemPrompt + tool definitions
  // + compaction prompt + output tokens so no provider (including 200k Claude)
  // ever rejects the summarization request for exceeding its context window.
  const overheadTokens =
    estimateTextTokens(deps.systemPrompt) +
    estimateToolsTokens(deps.tools) +
    4_096;
  const maxChunkTokens = Math.max(
    4_096,
    Math.floor(Math.max(8_192, budget.usableWindow - overheadTokens) * 0.65),
  );
  const chunks = chunkMessagesSafely(rawSliceMessages, maxChunkTokens);

  let mergedSummary: ContextSummary | undefined = previousCompaction?.summary;
  let strategy: "summarize" | "fallback" = "summarize";

  if (
    deps.generateProviderResponse &&
    deps.providerConfiguration &&
    chunks.length > 0
  ) {
    // Prefix cache optimization: for single-chunk compaction, replay the exact
    // active prefix (systemPrompt + tools + existing checkpoint + new messages)
    // so Anthropic/Bedrock/OpenAI/Gemini hit the warm prompt cache instead of
    // re-prefilling 150k+ tokens from scratch.
    let ok = true;
    for (let c = 0; c < chunks.length; c += 1) {
      const chunk = chunks[c];
      const useWarmPrefix = c === 0 && chunks.length === 1;
      const prefixMessages: ProviderMessage[] =
        useWarmPrefix && previousCompaction
          ? projectMessagesWithCompaction(
              events.filter(
                (e) =>
                  e.sequence <= cutSequence ||
                  e.type === "run.completed" ||
                  e.type === "run.paused",
              ),
              previousCompaction,
              currentRun,
            )
          : chunk;

      const result = await runStructuredStateMerge({
        prefixMessages,
        previousSummary: mergedSummary,
        ledger,
        focus,
        deps,
        preserveWarmToolCache: useWarmPrefix,
      });

      if (!result) {
        ok = false;
        break;
      }
      mergedSummary = enforceSummaryBudget(
        result,
        deps.config.summaryBudgetTokens,
      );
    }

    if (!ok) {
      strategy = "fallback";
      mergedSummary = previousCompaction?.summary
        ? enforceSummaryBudget(
            previousCompaction.summary,
            deps.config.summaryBudgetTokens,
          )
        : undefined;
    }
  } else {
    strategy = "fallback";
  }

  const compactionDraft: ContextCompactedEventData = {
    compactionNumber: (previousCompaction?.compactionNumber ?? 0) + 1,
    strategy,
    summaryThroughSequence: cutSequence,
    frozenThroughRun,
    stubbedToolCalls,
    ...(mergedSummary ? { summary: mergedSummary } : {}),
    ledger,
    activeSkills,
    tokensBefore,
    tokensAfter: 0,
    bytesOffloaded,
    triggerReason,
  };

  const projectedMessages = projectMessagesWithCompaction(
    events,
    compactionDraft,
    currentRun,
  );
  compactionDraft.tokensAfter = estimateMessagesTokens(
    projectedMessages,
    deps.systemPrompt,
    deps.tools,
  );

  return {
    compaction: compactionDraft,
    messages: projectedMessages,
  };
}

/**
 * Enforces P0 -> P4 priority-ordered budget eviction so repeated compactions
 * stay bounded within `maxTokens` without losing critical context:
 *
 * - P0 (Never dropped): goal, constraints, open (core tasks)
 * - P1 (Kept while relevant): active decisions, rejected approaches
 * - P2 (Compressed / capped): progress milestones, keyFacts
 * - P3 (Dropped first): superseded decisions, oldest progress items
 */
export function enforceSummaryBudget(
  summary: ContextSummary,
  maxTokens: number,
): ContextSummary {
  const next: ContextSummary = {
    goal: summary.goal.trim(),
    constraints: dedupeStrings(summary.constraints),
    progress: dedupeStrings(summary.progress),
    decisions: dedupeDecisions(summary.decisions),
    rejected: dedupeRejected(summary.rejected),
    keyFacts: dedupeStrings(summary.keyFacts),
    open: dedupeStrings(summary.open),
  };

  const overBudget = () => estimateJsonTokens(next) > maxTokens;
  if (!overBudget()) {
    return next;
  }

  // Step 1 (P3): Drop superseded decisions first.
  next.decisions = next.decisions.filter((d) => !d.superseded);
  if (!overBudget()) {
    return next;
  }

  // Step 2 (P2): Trim oldest progress items (keeping newest 10).
  while (overBudget() && next.progress.length > 10) {
    next.progress.shift();
  }
  if (!overBudget()) {
    return next;
  }

  // Step 3 (P2): Trim oldest keyFacts (keeping newest 12).
  while (overBudget() && next.keyFacts.length > 12) {
    next.keyFacts.shift();
  }
  if (!overBudget()) {
    return next;
  }

  // Step 4 (P1): Trim oldest decisions and rejected entries (keeping newest 8 each).
  while (overBudget() && next.decisions.length > 8) {
    next.decisions.shift();
  }
  while (overBudget() && next.rejected.length > 8) {
    next.rejected.shift();
  }
  if (!overBudget()) {
    return next;
  }

  // Step 5 (Final safety cap): Trim progress/keyFacts down to 4 items if still huge.
  while (overBudget() && next.progress.length > 4) {
    next.progress.shift();
  }
  while (overBudget() && next.keyFacts.length > 4) {
    next.keyFacts.shift();
  }

  return next;
}

async function runStructuredStateMerge(params: {
  prefixMessages: ProviderMessage[];
  previousSummary?: ContextSummary;
  ledger: ContextLedger;
  focus?: string;
  deps: ContextRuntimeDependencies;
  preserveWarmToolCache: boolean;
}): Promise<ContextSummary | undefined> {
  const {
    prefixMessages,
    previousSummary,
    ledger,
    focus,
    deps,
    preserveWarmToolCache,
  } = params;
  if (!deps.generateProviderResponse || !deps.providerConfiguration) {
    return undefined;
  }

  const instruction = buildStateMergePrompt(previousSummary, ledger, focus);
  const repairedPrefix = repairToolCallPairs(prefixMessages);
  const lastMessage = repairedPrefix[repairedPrefix.length - 1];
  const messages: ProviderMessage[] = [
    ...repairedPrefix,
    // Keep strict user/assistant alternation (Anthropic, Bedrock, Gemini)
    // when the cut sequence lands on a user OR tool message (providers
    // serialize tool results inside a `user` turn).
    ...(lastMessage?.role === "user" || lastMessage?.role === "tool"
      ? [
          {
            role: "assistant" as const,
            content: [{ type: "text" as const, text: "Acknowledged." }],
          },
        ]
      : []),
    {
      role: "user",
      content: instruction,
    },
  ];

  // Attempt 0 preserves the exact `systemPrompt` + `deps.tools` prefix and uses
  // `outputType: "text"` so NO provider adapter (Anthropic, Bedrock, OpenAI,
  // Gemini, DeepSeek, or Amarsia Model Gateway) mutates `systemPrompt` or runs
  // multi-attempt schema retry loops — giving a 95-99% prompt cache hit!
  // Attempt 1 retries with `tools: []` only if the model emitted a tool call or
  // unparseable text. Overflow errors fail fast without wasting a retry.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const useTools =
      attempt === 0 && preserveWarmToolCache && Boolean(deps.tools?.length);
    const attemptMessages = useTools
      ? messages
      : flattenToolMessagesToText(messages);
    try {
      const response = await deps.generateProviderResponse(
        deps.providerName,
        deps.providerConfiguration,
        {
          model: deps.model,
          region: deps.region,
          maxTokens: Math.min(2_048, deps.maxOutputTokens ?? 2_048),
          outputType: "text",
          systemPrompt: deps.systemPrompt,
          messages: attemptMessages,
          tools: useTools && deps.tools ? [...deps.tools] : [],
          signal: deps.signal,
          trace: {
            agentExternalId: deps.agentKey,
            sessionId: deps.sessionId,
          },
        },
      );
      const parsed = parseContextSummary(response.output);
      if (parsed) {
        return parsed;
      }
    } catch (error) {
      if (isContextOverflowError(error)) {
        return undefined;
      }
      // Retry once without tools on transient / tool-call / parse failure.
    }
  }

  return undefined;
}

/**
 * Converts `tool_call` and `tool` messages into plain text turns when calling
 * a provider with `tools: []` (for example multi-chunk compaction or Attempt 1
 * fallback). Providers like AWS Bedrock reject `toolUse`/`toolResult` blocks
 * whenever `toolConfig` is omitted.
 */
function flattenToolMessagesToText(
  messages: readonly ProviderMessage[],
): ProviderMessage[] {
  const result: ProviderMessage[] = [];
  const pushUserText = (text: string): void => {
    const prev = result[result.length - 1];
    if (prev && prev.role === "user" && typeof prev.content === "string") {
      prev.content = `${prev.content}\n\n${text}`;
      return;
    }
    if (prev && prev.role === "user" && Array.isArray(prev.content)) {
      prev.content = [...prev.content, { type: "text", text }];
      return;
    }
    result.push({ role: "user", content: text });
  };

  for (const msg of messages) {
    if (msg.role === "tool") {
      const text = msg.results
        .map((r) => {
          const prefix = r.isError ? "[Tool error]" : "[Tool result]";
          return `${prefix} ${JSON.stringify(r.output ?? null)}`;
        })
        .join("\n");
      pushUserText(text || "[Tool result]");
      continue;
    }
    if (msg.role === "user") {
      const prev = result[result.length - 1];
      if (prev && prev.role === "user") {
        if (typeof msg.content === "string") {
          pushUserText(msg.content);
          continue;
        }
      }
      result.push(msg);
      continue;
    }
    if (msg.role === "assistant") {
      const hasToolCall = msg.content.some((b) => b.type === "tool_call");
      const content = hasToolCall
        ? [
            {
              type: "text" as const,
              text:
                msg.content
                  .map((block) => {
                    if (block.type === "text" && block.text) {
                      return block.text;
                    }
                    if (block.type === "tool_call") {
                      return `[Tool call: ${block.name}(${JSON.stringify(block.arguments ?? {})})]`;
                    }
                    return "";
                  })
                  .filter(Boolean)
                  .join("\n") || "Acknowledged.",
            },
          ]
        : msg.content;
      const prev = result[result.length - 1];
      if (prev && prev.role === "assistant") {
        prev.content = [...prev.content, ...content];
      } else {
        result.push({ role: "assistant", content });
      }
    }
  }
  return result;
}

function buildStateMergePrompt(
  previousSummary: ContextSummary | undefined,
  ledger: ContextLedger,
  focus?: string,
): string {
  const lines: string[] = [
    "CONTEXT COMPACTION TASK — DO NOT CALL ANY TOOLS AND DO NOT CONTINUE THE CONVERSATION.",
    "Summarize the updated conversation state using ONLY the exact XML sections below.",
    "Use concise single-line bullets (`- ...`) inside list sections, or leave a section empty if not applicable.",
    "",
    "Required format:",
    COMPACTION_XML_TEMPLATE,
    "",
    "Rules:",
    "1. Preserve the user's intent/topics, ALL explicit preferences, rules, and constraints, concrete facts (names, numbers, IDs, dates, findings, or errors), and any open follow-ups.",
    "2. Record key decisions or conclusions (`- [ACTIVE] what | why: reason` or `- [SUPERSEDED] what | why: reason`) and ruled-out options (`- option | why: reason`) if any exist.",
    "3. Keep the entire response compact (under ~700 tokens total; short single-line bullets; do NOT paste raw transcripts, documents, or large dumps).",
  ];

  if (focus && focus.trim()) {
    lines.push("", `Priority focus requested by user/developer: ${focus.trim()}`);
  }

  if (ledger.originalGoal) {
    lines.push("", `Initial user request (immutable): ${ledger.originalGoal}`);
  }

  if (previousSummary) {
    lines.push(
      "",
      "Previous state to update/merge with the new turns above:",
      formatSummaryAsXml(previousSummary),
    );
  }

  if (ledger.unresolvedErrors.length > 0) {
    lines.push(
      "",
      "Unresolved errors (already tracked in code ledger):",
      ...ledger.unresolvedErrors.map((e) => `- ${e}`),
    );
  }

  return lines.join("\n");
}

function formatSummaryAsXml(summary: ContextSummary): string {
  const sections: string[] = [
    `<overview>\n${summary.goal}\n</overview>`,
    `<preferences_and_constraints>\n${summary.constraints.map((c) => `- ${c}`).join("\n")}\n</preferences_and_constraints>`,
    `<topics_and_progress>\n${summary.progress.map((p) => `- ${p}`).join("\n")}\n</topics_and_progress>`,
    `<decisions>\n${summary.decisions
      .map(
        (d) =>
          `- [${d.superseded ? "SUPERSEDED" : "ACTIVE"}] ${d.what} | why: ${d.why}`,
      )
      .join("\n")}\n</decisions>`,
    `<avoid>\n${summary.rejected
      .map((r) => `- ${r.approach} | why: ${r.why}`)
      .join("\n")}\n</avoid>`,
    `<important_facts>\n${summary.keyFacts.map((f) => `- ${f}`).join("\n")}\n</important_facts>`,
    `<open_items>\n${summary.open.map((o) => `- ${o}`).join("\n")}\n</open_items>`,
  ];
  return sections.join("\n");
}

const COMPACTION_XML_TAG_UNION =
  "overview|goal|preferences_and_constraints|constraints|topics_and_progress|progress|decisions|avoid|rejected|important_facts|key_facts|open_items|open";

function extractXmlSection(
  text: string,
  tags: string | readonly string[],
): string | undefined {
  const tagList = typeof tags === "string" ? [tags] : tags;
  for (const tag of tagList) {
    const closed = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i").exec(text);
    if (closed) {
      return closed[1].trim();
    }
    // Resilience for partial truncation: capture up to the next section tag or EOF.
    const openOnly = new RegExp(
      `<${tag}>([\\s\\S]*?)(?=<(?:${COMPACTION_XML_TAG_UNION})>|$)`,
      "i",
    ).exec(text);
    if (openOnly) {
      return openOnly[1].trim();
    }
  }
  return undefined;
}

function parseBulletLines(section: string | undefined): string[] {
  if (!section) {
    return [];
  }
  const results: string[] = [];
  for (const rawLine of section.split(/\r?\n/)) {
    const cleaned = rawLine
      .trim()
      .replace(/^(?:[-*•]|\d+[.)])\s+/, "")
      .trim();
    if (!cleaned || /^(?:none|n\/a|-)$/i.test(cleaned)) {
      continue;
    }
    results.push(cleaned);
  }
  return results;
}

function parseXmlDecisions(section: string | undefined): ContextDecision[] {
  const out: ContextDecision[] = [];
  for (const line of parseBulletLines(section)) {
    const superseded = /^\[SUPERSEDED\]\s*/i.test(line);
    const body = line.replace(/^\[(?:ACTIVE|SUPERSEDED)\]\s*/i, "").trim();
    const match = body.match(/^(.*?)\s*\|\s*(?:why\s*:\s*)?(.*)$/i);
    const what = (match ? match[1] : body).trim();
    const why = (match ? match[2] : "").trim();
    if (what) {
      out.push({ what, why, superseded });
    }
  }
  return out;
}

function parseXmlRejected(
  section: string | undefined,
): ContextRejectedApproach[] {
  const out: ContextRejectedApproach[] = [];
  for (const line of parseBulletLines(section)) {
    const match = line.match(/^(.*?)\s*\|\s*(?:why\s*:\s*)?(.*)$/i);
    const approach = (match ? match[1] : line).trim();
    const why = (match ? match[2] : "").trim();
    if (approach) {
      out.push({ approach, why });
    }
  }
  return out;
}

function parseXmlContextSummary(text: string): ContextSummary | undefined {
  const goalRaw = extractXmlSection(text, ["overview", "goal"]);
  if (!goalRaw) {
    return undefined;
  }
  const goal = goalRaw.replace(/\s+/g, " ").trim();
  if (!goal) {
    return undefined;
  }
  return {
    goal,
    constraints: parseBulletLines(
      extractXmlSection(text, ["preferences_and_constraints", "constraints"]),
    ),
    progress: parseBulletLines(
      extractXmlSection(text, ["topics_and_progress", "progress"]),
    ),
    decisions: parseXmlDecisions(extractXmlSection(text, "decisions")),
    rejected: parseXmlRejected(extractXmlSection(text, ["avoid", "rejected"])),
    keyFacts: parseBulletLines(
      extractXmlSection(text, ["important_facts", "key_facts"]),
    ),
    open: parseBulletLines(extractXmlSection(text, ["open_items", "open"])),
  };
}

function extractBalancedJsonObject(text: string): string | undefined {
  const start = text.indexOf("{");
  if (start < 0) {
    return undefined;
  }
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }
  return undefined;
}

export function parseContextSummary(raw: unknown): ContextSummary | undefined {
  if (typeof raw === "string") {
    const xmlParsed = parseXmlContextSummary(raw);
    if (xmlParsed) {
      return xmlParsed;
    }
  }
  let obj: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1].trim() : trimmed;
    try {
      obj = JSON.parse(candidate);
    } catch {
      const balanced = extractBalancedJsonObject(candidate);
      if (!balanced) {
        return undefined;
      }
      try {
        obj = JSON.parse(balanced);
      } catch {
        return undefined;
      }
    }
  }
  if (!isRecord(obj)) {
    return undefined;
  }
  const goal = typeof obj.goal === "string" ? obj.goal.trim() : "";
  if (!goal) {
    return undefined;
  }
  return {
    goal,
    constraints: toStringArray(obj.constraints),
    progress: toStringArray(obj.progress),
    decisions: toDecisionArray(obj.decisions),
    rejected: toRejectedArray(obj.rejected),
    keyFacts: toStringArray(obj.keyFacts),
    open: toStringArray(obj.open),
  };
}

interface SafeCutSegment {
  endSequence: number;
  tokens: number;
}

/**
 * Groups events after `afterSequence` into atomic, non-splittable turn segments:
 * - A standalone `user` message
 * - An `assistant` text-only message
 * - An `assistant(tool_call)` + matching `tool(results)` atomic pair
 */
function collectSafeCutCandidates(
  events: readonly SessionEvent[],
  afterSequence: number,
): SafeCutSegment[] {
  const segments: SafeCutSegment[] = [];
  let pendingToolPair: { tokens: number } | undefined;

  for (const event of events) {
    if (event.sequence <= afterSequence) {
      continue;
    }
    if (event.type !== "message.created") {
      continue;
    }
    const role = event.data.role;
    const approxTokens = Math.max(16, estimateJsonTokens(event.data.content));

    if (role === "assistant") {
      const blocks = Array.isArray(event.data.llmContent)
        ? event.data.llmContent
        : Array.isArray(event.data.content)
          ? event.data.content
          : [];
      const hasToolCall = blocks.some(
        (b) => isRecord(b) && b.type === "tool_call",
      );
      if (hasToolCall) {
        pendingToolPair = { tokens: approxTokens };
      } else {
        pendingToolPair = undefined;
        segments.push({
          endSequence: event.sequence,
          tokens: approxTokens,
        });
      }
      continue;
    }

    if (role === "tool") {
      const pairTokens = (pendingToolPair?.tokens ?? 0) + approxTokens;
      pendingToolPair = undefined;
      segments.push({
        endSequence: event.sequence,
        tokens: pairTokens,
      });
      continue;
    }

    if (role === "user") {
      pendingToolPair = undefined;
      segments.push({
        endSequence: event.sequence,
        tokens: approxTokens,
      });
    }
  }

  return segments;
}

/**
 * Splits a `ProviderMessage[]` slice into chunks <= `maxChunkTokens` without
 * ever separating an `assistant(tool_call)` from its following `tool` message.
 */
function chunkMessagesSafely(
  messages: ProviderMessage[],
  maxChunkTokens: number,
): ProviderMessage[][] {
  if (messages.length === 0) {
    return [];
  }
  const chunks: ProviderMessage[][] = [];
  let current: ProviderMessage[] = [];
  let currentTokens = 0;

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    const next = messages[i + 1];
    const isToolPair =
      msg.role === "assistant" &&
      msg.content.some((b) => b.type === "tool_call") &&
      next?.role === "tool";

    const unit = isToolPair ? [msg, next] : [msg];
    if (isToolPair) {
      i += 1;
    }

    const unitTokens = unit.reduce(
      (sum, item) => sum + estimateTextTokens(JSON.stringify(item)),
      0,
    );

    if (current.length > 0 && currentTokens + unitTokens > maxChunkTokens) {
      chunks.push(current);
      current = [];
      currentTokens = 0;
    }
    current.push(...unit);
    currentTokens += unitTokens;
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

function toDecisionArray(value: unknown): ContextDecision[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const out: ContextDecision[] = [];
  for (const item of value) {
    if (
      isRecord(item) &&
      typeof item.what === "string" &&
      typeof item.why === "string"
    ) {
      const what = item.what.trim();
      const why = item.why.trim();
      if (what && why) {
        out.push({
          what,
          why,
          ...(item.superseded === true ? { superseded: true } : {}),
        });
      }
    }
  }
  return out;
}

function toRejectedArray(value: unknown): ContextRejectedApproach[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const out: ContextRejectedApproach[] = [];
  for (const item of value) {
    if (
      isRecord(item) &&
      typeof item.approach === "string" &&
      typeof item.why === "string"
    ) {
      const approach = item.approach.trim();
      const why = item.why.trim();
      if (approach && why) {
        out.push({ approach, why });
      }
    }
  }
  return out;
}

function dedupeStrings(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    const key = trimmed.toLowerCase();
    if (trimmed && !seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

function dedupeDecisions(items: ContextDecision[]): ContextDecision[] {
  const map = new Map<string, ContextDecision>();
  for (const item of items) {
    map.set(item.what.toLowerCase(), item);
  }
  return [...map.values()];
}

function dedupeRejected(
  items: ContextRejectedApproach[],
): ContextRejectedApproach[] {
  const map = new Map<string, ContextRejectedApproach>();
  for (const item of items) {
    map.set(item.approach.toLowerCase(), item);
  }
  return [...map.values()];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
