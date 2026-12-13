import type { SessionEvent } from "../types.js";
import type { ContextLedger } from "./types.js";

const MAX_IDENTIFIERS = 60;
const MAX_UNRESOLVED_ERRORS = 12;
const MAX_ORIGINAL_GOAL_CHARS = 600;
const MAX_HINT_CHARS = 80;

const IDENTIFIER_PATTERNS: readonly RegExp[] = [
  // Storage refs ($ref:key, archived_tool_..., or legacy ctx_action_...)
  /\$ref:[A-Za-z0-9_.:/-]{2,120}/g,
  /\b(?:archived_tool|ctx_action)_[A-Za-z0-9_-]{3,120}\b/g,
  // URLs
  /https?:\/\/[^\s"'`<>)\]]{4,160}/g,
  // UUIDs
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
  // Session IDs
  /\bses_[A-Za-z0-9_-]{6,80}\b/g,
  // Ticket / issue keys (e.g. ENG-1234, PR-42)
  /\b[A-Z]{2,8}-\d{1,6}\b/g,
  // File paths with extensions (e.g. src/runtime/agent.ts, ./package.json)
  /(?:^|[\s"'`(])((?:\.{0,2}\/)?(?:[A-Za-z0-9_@.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10})\b/g,
];

/**
 * Captures the immutable initial user objective from the first user message
 * in the session so repeated compactions never paraphrase it away.
 */
export function extractOriginalGoal(
  events: readonly SessionEvent[],
): string | undefined {
  for (const event of events) {
    if (
      event.type === "message.created" &&
      event.data.role === "user"
    ) {
      const text = flattenMessageContentToText(event.data.content).trim();
      if (!text) {
        continue;
      }
      return text.length > MAX_ORIGINAL_GOAL_CHARS
        ? `${text.slice(0, MAX_ORIGINAL_GOAL_CHARS)}...`
        : text;
    }
  }
  return undefined;
}

/**
 * Deterministically builds/merges the authoritative code-extracted ledger
 * from session events without calling an LLM.
 */
export function extractLedger(
  events: readonly SessionEvent[],
  previousLedger?: ContextLedger,
  throughSequence?: number,
): ContextLedger {
  const actionsExecuted: Record<string, number> = {
    ...(previousLedger?.actionsExecuted ?? {}),
  };
  const activeSkillsSet = new Set<string>(previousLedger?.activeSkills ?? []);
  const identifierRecency = new Map<string, number>();
  let order = 0;

  for (const id of previousLedger?.identifiers ?? []) {
    identifierRecency.set(id, ++order);
  }

  // Track latest unresolved error per action key (cleared when that action later succeeds).
  const unresolvedByKey = new Map<string, string>();
  for (const err of previousLedger?.unresolvedErrors ?? []) {
    const colon = err.indexOf(":");
    const key = colon > 0 ? err.slice(0, colon).trim() : err;
    unresolvedByKey.set(key, err);
  }

  for (const event of events) {
    if (
      throughSequence !== undefined &&
      event.sequence > throughSequence
    ) {
      break;
    }

    if (
      event.type === "skill.loaded" &&
      typeof event.data.name === "string" &&
      event.data.name.trim()
    ) {
      activeSkillsSet.add(event.data.name.trim());
    }

    if (
      event.type === "action.completed" &&
      typeof event.data.name === "string"
    ) {
      const name = event.data.name;
      actionsExecuted[name] = (actionsExecuted[name] ?? 0) + 1;
      unresolvedByKey.delete(name);
      collectIdentifiers(event.data.arguments, identifierRecency, () => ++order);
    }

    if (
      event.type === "action.failed" &&
      typeof event.data.name === "string"
    ) {
      const name = event.data.name;
      actionsExecuted[name] = (actionsExecuted[name] ?? 0) + 1;
      const errText = compactErrorText(event.data.error);
      unresolvedByKey.set(name, `${name}: ${errText}`);
      collectIdentifiers(event.data.arguments, identifierRecency, () => ++order);
      collectIdentifiers(errText, identifierRecency, () => ++order);
    }

    if (
      event.type === "action.requested" &&
      typeof event.data.name === "string"
    ) {
      collectIdentifiers(event.data.arguments, identifierRecency, () => ++order);
    }

    if (
      event.type === "subagent.completed" &&
      typeof event.data.agent === "string"
    ) {
      const key = `subagent:${event.data.agent}`;
      actionsExecuted[key] = (actionsExecuted[key] ?? 0) + 1;
      unresolvedByKey.delete(key);
    }

    if (
      event.type === "subagent.failed" &&
      typeof event.data.agent === "string"
    ) {
      const key = `subagent:${event.data.agent}`;
      actionsExecuted[key] = (actionsExecuted[key] ?? 0) + 1;
      unresolvedByKey.set(key, `${key}: ${compactErrorText(event.data.error)}`);
    }

    if (
      event.type === "message.created" &&
      (event.data.role === "user" || event.data.role === "assistant")
    ) {
      collectIdentifiers(event.data.content, identifierRecency, () => ++order);
    }
  }

  // Keep the most recently seen identifiers up to MAX_IDENTIFIERS.
  const identifiers = [...identifierRecency.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_IDENTIFIERS)
    .map(([value]) => value);

  const unresolvedErrors = [...unresolvedByKey.values()].slice(
    -MAX_UNRESOLVED_ERRORS,
  );

  return {
    originalGoal: previousLedger?.originalGoal ?? extractOriginalGoal(events),
    actionsExecuted,
    unresolvedErrors,
    identifiers,
    activeSkills: [...activeSkillsSet],
  };
}

/**
 * Produces a canonical deterministic string key for deduplicating identical
 * repeated tool calls across runs or within a run.
 */
export function canonicalArgsKey(
  toolName: string,
  args: unknown,
): string {
  return `${toolName}:${stableStringify(args)}`;
}

/**
 * Produces a concise domain-agnostic 1-line descriptor of an action's primary
 * argument (e.g. `path="src/app.ts"` or `query="invoices"`).
 */
export function buildActionHint(args: unknown): string | undefined {
  if (!isRecord(args)) {
    return undefined;
  }
  const preferredKeys = [
    "path",
    "file",
    "filePath",
    "file_path",
    "url",
    "uri",
    "query",
    "command",
    "cmd",
    "key",
    "id",
    "name",
    "table",
    "endpoint",
  ];
  for (const key of preferredKeys) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) {
      return `${key}=${JSON.stringify(truncateHint(val.trim()))}`;
    }
  }
  for (const [key, val] of Object.entries(args)) {
    if (typeof val === "string" && val.trim()) {
      return `${key}=${JSON.stringify(truncateHint(val.trim()))}`;
    }
    if (typeof val === "number" || typeof val === "boolean") {
      return `${key}=${String(val)}`;
    }
  }
  return undefined;
}

export function flattenMessageContentToText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) {
      continue;
    }
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "json" && "value" in block) {
      try {
        parts.push(JSON.stringify(block.value));
      } catch {
        // Ignore non-serializable values.
      }
    }
  }
  return parts.join("\n");
}

function collectIdentifiers(
  value: unknown,
  target: Map<string, number>,
  nextOrder: () => number,
): void {
  const text = extractSearchableText(value);
  if (!text) {
    return;
  }
  // Bound scanning on very large blobs so ledger extraction stays < 2ms.
  const bounded = text.length > 16_000 ? text.slice(0, 16_000) : text;
  for (const pattern of IDENTIFIER_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(bounded)) !== null) {
      const candidate = (match[1] ?? match[0]).trim();
      if (candidate.length >= 3 && candidate.length <= 160) {
        target.set(candidate, nextOrder());
      }
    }
  }
}

function extractSearchableText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return flattenMessageContentToText(value);
  }
  if (isRecord(value)) {
    try {
      return JSON.stringify(value);
    } catch {
      return "";
    }
  }
  return "";
}

function compactErrorText(error: unknown): string {
  const raw =
    typeof error === "string"
      ? error
      : isRecord(error) && typeof error.message === "string"
        ? error.message
        : error instanceof Error
          ? error.message
          : String(error ?? "Unknown error");
  const singleLine = raw.replace(/\s+/g, " ").trim();
  return singleLine.length > 180
    ? `${singleLine.slice(0, 180)}...`
    : singleLine;
}

function truncateHint(value: string): string {
  const singleLine = value.replace(/\s+/g, " ");
  return singleLine.length > MAX_HINT_CHARS
    ? `${singleLine.slice(0, MAX_HINT_CHARS)}...`
    : singleLine;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys
    .map(
      (key) =>
        `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`,
    )
    .join(",")}}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
