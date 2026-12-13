import type { ProviderToolDefinition } from "../providers/types.js";
import type { SessionEvent } from "../types.js";
import { flattenMessageContentToText } from "./ledger.js";
import { latestCompactionEvent } from "./replay.js";

export const SESSION_HISTORY_SEARCH_TOOL_NAME = "session_history_search";

const DEFAULT_MAX_RESULTS = 8;
const MAX_ALLOWED_RESULTS = 20;
const SNIPPET_RADIUS = 180;

export function sessionHistorySearchToolDefinition(): ProviderToolDefinition {
  return {
    name: SESSION_HISTORY_SEARCH_TOOL_NAME,
    description:
      "Search earlier compacted session messages and action outputs by substring or regex when you need an exact detail from before context compaction. Returns matching snippets and any archived `sessionDataKey` for full lookup via `session_read`.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Case-insensitive search term or regex pattern to match against earlier session history.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_ALLOWED_RESULTS,
          description: `Maximum number of matching snippets to return (default ${DEFAULT_MAX_RESULTS}).`,
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  };
}

export interface HistorySearchHit {
  sequence: number;
  run?: number;
  source: string;
  sessionDataKey?: string;
  snippet: string;
}

export function executeSessionHistorySearch(
  events: readonly SessionEvent[],
  args: Record<string, unknown>,
  maxSequence?: number,
): { output: unknown; isError?: boolean } {
  const rawQuery = typeof args.query === "string" ? args.query.trim() : "";
  if (!rawQuery) {
    return {
      output: { error: 'session_history_search requires a non-empty "query".' },
      isError: true,
    };
  }
  const limit =
    typeof args.limit === "number" && Number.isInteger(args.limit)
      ? Math.min(MAX_ALLOWED_RESULTS, Math.max(1, args.limit))
      : DEFAULT_MAX_RESULTS;

  const stubbedByCallId = latestCompactionEvent(events)?.data.stubbedToolCalls;
  const matcher = compileMatcher(rawQuery);
  const hits: HistorySearchHit[] = [];

  for (let i = events.length - 1; i >= 0 && hits.length < limit; i -= 1) {
    const event = events[i];
    if (maxSequence !== undefined && event.sequence > maxSequence) {
      continue;
    }
    const candidate = extractEventSearchableEntry(event);
    if (!candidate) {
      continue;
    }
    const matchIndex = matcher(candidate.text);
    if (matchIndex < 0) {
      continue;
    }
    const sessionDataKey =
      candidate.callId && stubbedByCallId?.[candidate.callId]
        ? stubbedByCallId[candidate.callId].sessionDataKey
        : undefined;
    hits.push({
      sequence: event.sequence,
      ...(event.run !== undefined ? { run: event.run } : {}),
      source: candidate.source,
      ...(sessionDataKey ? { sessionDataKey } : {}),
      snippet: extractSnippet(candidate.text, matchIndex, rawQuery.length),
    });
  }

  return {
    output: {
      query: rawQuery,
      totalMatches: hits.length,
      hits: hits.reverse(),
    },
  };
}

function compileMatcher(query: string): (text: string) => number {
  const loweredQuery = query.toLowerCase();
  try {
    const regex = new RegExp(query, "i");
    return (text: string) => {
      const m = regex.exec(text);
      return m ? m.index : -1;
    };
  } catch {
    return (text: string) => text.toLowerCase().indexOf(loweredQuery);
  }
}

function extractEventSearchableEntry(
  event: SessionEvent,
): { source: string; text: string; callId?: string } | undefined {
  if (event.type === "message.created") {
    if (event.data.role === "user") {
      const text = flattenMessageContentToText(event.data.content);
      return text ? { source: "user_message", text } : undefined;
    }
    if (event.data.role === "assistant") {
      const text = flattenMessageContentToText(event.data.content);
      return text ? { source: "assistant_message", text } : undefined;
    }
    return undefined;
  }
  if (
    event.type === "action.completed" &&
    typeof event.data.name === "string"
  ) {
    const text = safeJsonString(event.data.output);
    const callId =
      typeof event.data.callId === "string" ? event.data.callId : undefined;
    return text
      ? { source: `action:${event.data.name}`, text, callId }
      : undefined;
  }
  if (
    event.type === "action.failed" &&
    typeof event.data.name === "string"
  ) {
    const text = safeJsonString(event.data.error);
    const callId =
      typeof event.data.callId === "string" ? event.data.callId : undefined;
    return text
      ? { source: `action_error:${event.data.name}`, text, callId }
      : undefined;
  }
  if (
    event.type === "subagent.completed" &&
    typeof event.data.agent === "string"
  ) {
    const text = safeJsonString(event.data.output);
    const callId =
      typeof event.data.callId === "string" ? event.data.callId : undefined;
    return text
      ? { source: `subagent:${event.data.agent}`, text, callId }
      : undefined;
  }
  return undefined;
}

function extractSnippet(
  text: string,
  matchIndex: number,
  matchLength: number,
): string {
  const start = Math.max(0, matchIndex - SNIPPET_RADIUS);
  const end = Math.min(text.length, matchIndex + matchLength + SNIPPET_RADIUS);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < text.length ? "..." : "";
  return `${prefix}${text.slice(start, end)}${suffix}`;
}

function safeJsonString(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value === undefined || value === null) {
    return "";
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
