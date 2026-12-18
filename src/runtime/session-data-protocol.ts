import type { ProviderToolDefinition } from "../providers/types.js";
import {
  assertValidSessionDataKey,
  cloneJsonValue,
  measureJsonBytes,
  resolvePathValue,
  splitStorageReference,
  summarizeStoredValue,
} from "../storage/session-data-store.js";
import type {
  SessionDataEntryMeta,
  SessionDataHandle,
} from "../storage/session-data-store.js";

/** Payloads smaller than this stay inline only (zero storage overhead). */
export const SESSION_DATA_INLINE_STORE_BYTES = 2 * 1024;
/**
 * Structured subagent outputs at or above this threshold are persisted with a
 * `_sessionRef` (while still returned inline) so orchestrators can forward
 * subagent results by reference without manually copying them into `session_write`.
 */
export const SESSION_DATA_SUBAGENT_INLINE_STORE_BYTES = 256;
/** Payloads larger than this are offloaded from LLM context into session storage. */
export const SESSION_DATA_OFFLOAD_BYTES = 64 * 1024;
/** Max serialized size returned from a single `session_read` call. */
export const SESSION_DATA_READ_MAX_BYTES = 32 * 1024;

export const SESSION_URI_SCHEME = "session://";
export const SESSION_REF_SCHEMA_SYMBOL = Symbol.for("orchajs.sessionRefSchema");

export const SESSION_READ_TOOL = "session_read";
export const SESSION_WRITE_TOOL = "session_write";
export const SESSION_LIST_TOOL = "session_list";
export const SESSION_DELETE_TOOL = "session_delete";

export const SESSION_STORAGE_TOOL_NAMES = new Set<string>([
  SESSION_READ_TOOL,
  SESSION_WRITE_TOOL,
  SESSION_LIST_TOOL,
  SESSION_DELETE_TOOL,
]);

export function sanitizeStorageKeySegment(value: string): string {
  const sanitized = value.replace(/[^A-Za-z0-9:_-]+/g, "_").replace(/^_+|_+$/g, "");
  return sanitized || "item";
}

export function formatSessionUri(key: string): string {
  return `${SESSION_URI_SCHEME}${key}`;
}

const MAX_HINT_RAW_LENGTH = 120;
const MAX_HINT_SLUG_LENGTH = 48;

function toHintSlug(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_HINT_RAW_LENGTH ||
    /[\r\n]/.test(trimmed) ||
    trimmed.startsWith(SESSION_URI_SCHEME)
  ) {
    return undefined;
  }
  const slug = trimmed
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, MAX_HINT_SLUG_LENGTH);
  return slug || undefined;
}

/**
 * Derives a short, human-readable slug from any tool/action's arguments without
 * assuming domain-specific parameter names. Picks the first concise single-line
 * string or number argument value (skipping long prose blobs, booleans, nested
 * objects, and `session://` URIs) so arbitrary actions like
 * `monkeydance({ style: "disco" })` or `getOrder({ orderNumber: 4821 })` get
 * self-describing keys (`action:monkeydance:disco:1`, `action:getOrder:4821:1`).
 */
export function extractActionTargetHint(args: unknown): string | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return undefined;
  }
  const entries = Object.entries(args as Record<string, unknown>);
  // Prefer a short string value first (usually the most descriptive label),
  // then fall back to a finite number value (e.g. `{ orderId: 4821 }`).
  for (const [, value] of entries) {
    if (typeof value === "string") {
      const slug = toHintSlug(value);
      if (slug) {
        return slug;
      }
    }
  }
  for (const [, value] of entries) {
    if (typeof value === "number") {
      const slug = toHintSlug(value);
      if (slug) {
        return slug;
      }
    }
  }
  return undefined;
}

export function buildActionOutputStorageKey(
  actionName: string,
  ordinalOrCallId: number | string,
  targetArgsOrHint?: unknown,
): string {
  const targetSlug =
    typeof targetArgsOrHint === "string"
      ? sanitizeStorageKeySegment(targetArgsOrHint).slice(0, 48)
      : extractActionTargetHint(targetArgsOrHint);
  const safeName = sanitizeStorageKeySegment(actionName);
  const safeOrdinal = sanitizeStorageKeySegment(String(ordinalOrCallId));
  return assertValidSessionDataKey(
    targetSlug
      ? `action:${safeName}:${targetSlug}:${safeOrdinal}`
      : `action:${safeName}:${safeOrdinal}`,
  );
}

export function buildSubagentOutputStorageKey(
  agentKey: string,
  ordinalOrSessionId: number | string,
): string {
  return assertValidSessionDataKey(
    `subagent:${sanitizeStorageKeySegment(agentKey)}:${sanitizeStorageKeySegment(String(ordinalOrSessionId))}`,
  );
}

export function buildRunInputStorageKey(
  runNumber: number,
  blockIndex?: number,
): string {
  return assertValidSessionDataKey(
    blockIndex !== undefined
      ? `input:run_${runNumber}:block_${blockIndex}`
      : `input:run_${runNumber}`,
  );
}

export function buildRunOutputStorageKey(runNumber: number): string {
  return assertValidSessionDataKey(`run:${runNumber}:output`);
}

export function sessionStorageToolDefinitions(): ProviderToolDefinition[] {
  return [
    {
      name: SESSION_READ_TOOL,
      description:
        "Read a JSON value or nested JSON Pointer/path slice from the session workspace. Supports optional pagination (offset/limit) for large arrays or strings.",
      parameters: {
        type: "object",
        properties: {
          key: {
            type: "string",
            description:
              'Storage key or session URI (for example "action:fetch_large_ledger:1" or "session://action:fetch_large_ledger:1#/records").',
          },
          pointer: {
            type: "string",
            description:
              'Optional JSON Pointer or dot/bracket path inside the stored value (for example "/records/0" or "totals").',
          },
          offset: {
            type: "integer",
            minimum: 0,
            description:
              "Optional starting index for slicing an array or string.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            description:
              "Optional maximum number of items/characters to return.",
          },
        },
        required: ["key"],
        additionalProperties: false,
      },
    },
    {
      name: SESSION_WRITE_TOOL,
      description:
        'Save a JSON value under a key in the session workspace so this agent, subagents, or actions can reuse it via { "ref": "session://<key>" }. You can compose existing stored entries inside "content" using { "ref": "session://<key>" } or JSON Pointers without copying data.',
      parameters: {
        type: "object",
        properties: {
          key: {
            type: "string",
            description:
              'Key name (letters, numbers, ":", "_", or "-", for example "working_plan" or "draft_report").',
          },
          content: {
            description:
              'JSON value (object, array, or valid JSON string) to save under this key. May contain { "ref": "session://<key>" } references to compose stored entries without re-typing them.',
          },
        },
        required: ["key", "content"],
        additionalProperties: false,
      },
    },
    {
      name: SESSION_LIST_TOOL,
      description:
        "List all entries currently saved in this session's shared workspace along with their URIs, sizes, and top-level structure.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: SESSION_DELETE_TOOL,
      description: "Delete an entry from this session's shared workspace.",
      parameters: {
        type: "object",
        properties: {
          key: {
            type: "string",
            description: "The storage key or session:// URI to delete.",
          },
        },
        required: ["key"],
        additionalProperties: false,
      },
    },
  ];
}

function sessionRefObjectSchema(): Record<string, unknown> {
  return {
    type: "object",
    description:
      'Reference a value saved in the session workspace instead of copying it inline (for example { "ref": "session://<key>" } or { "ref": "session://<key>#/field" }).',
    properties: {
      ref: {
        type: "string",
        description:
          'Session workspace URI, e.g. "session://<key>" or "session://<key>#/field".',
      },
    },
    required: ["ref"],
    additionalProperties: false,
  };
}

function isSessionRefBranch(schema: unknown): boolean {
  if (!isPlainRecord(schema) || schema.type !== "object") {
    return false;
  }
  const properties = isPlainRecord(schema.properties) ? schema.properties : undefined;
  return Boolean(
    properties &&
      Object.keys(properties).length === 1 &&
      isPlainRecord(properties.ref) &&
      properties.ref.type === "string",
  );
}

/**
 * Augments any JSON Schema (tool parameters or `outputSchema`) so complex
 * `object` and `array` properties natively accept either their original schema
 * OR a `{ "ref": "session://<key>#/pointer" }` reference object.
 *
 * Uses the standard identifier property `ref` (avoiding JSON Schema's `$ref`
 * keyword) so OpenAI strict mode, Google GenAI, Vertex AI, Anthropic, Bedrock,
 * and DeepSeek all accept the exact same schema identically.
 *
 * Developer schemas on disk are never mutated; all `required` constraints and
 * `additionalProperties: false` remain strictly intact.
 */
export function withSessionRefSchema(
  schema: Record<string, unknown>,
  options: { allowRootRef?: boolean; maxDepth?: number } = {},
): Record<string, unknown> {
  const maxDepth = options.maxDepth ?? 4;
  const transformed = transformSchemaNode(schema, 0, maxDepth, false);
  const result =
    options.allowRootRef &&
    isComplexFieldSchema(transformed) &&
    !alreadyAllowsSessionRef(transformed)
      ? { anyOf: [transformed, sessionRefObjectSchema()] }
      : { ...transformed };
  Object.defineProperty(result, SESSION_REF_SCHEMA_SYMBOL, {
    value: true,
    enumerable: false,
  });
  return result;
}

function alreadyAllowsSessionRef(schema: Record<string, unknown>): boolean {
  if (Array.isArray(schema.anyOf)) {
    return schema.anyOf.some((branch) => isSessionRefBranch(branch));
  }
  return false;
}

function transformSchemaNode(
  schema: Record<string, unknown>,
  depth: number,
  maxDepth: number,
  wrapIfComplex: boolean,
): Record<string, unknown> {
  if (alreadyAllowsSessionRef(schema)) {
    return schema;
  }

  let next: Record<string, unknown> = schema;

  if (depth < maxDepth) {
    if (schema.type === "object" && isPlainRecord(schema.properties)) {
      const nextProperties: Record<string, unknown> = {};
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (isPlainRecord(propSchema)) {
          nextProperties[key] = transformSchemaNode(
            propSchema,
            depth + 1,
            maxDepth,
            true,
          );
        } else {
          nextProperties[key] = propSchema;
        }
      }
      next = {
        ...schema,
        properties: nextProperties,
      };
    } else if (schema.type === "array" && isPlainRecord(schema.items)) {
      next = {
        ...schema,
        items: transformSchemaNode(schema.items, depth + 1, maxDepth, false),
      };
    } else if (Array.isArray(schema.anyOf)) {
      next = {
        ...schema,
        anyOf: schema.anyOf.map((branch) =>
          isPlainRecord(branch)
            ? transformSchemaNode(branch, depth + 1, maxDepth, false)
            : branch,
        ),
      };
    } else if (Array.isArray(schema.oneOf)) {
      next = {
        ...schema,
        oneOf: schema.oneOf.map((branch) =>
          isPlainRecord(branch)
            ? transformSchemaNode(branch, depth + 1, maxDepth, false)
            : branch,
        ),
      };
    }
  }

  if (wrapIfComplex && isComplexFieldSchema(next)) {
    return {
      anyOf: [next, sessionRefObjectSchema()],
    };
  }

  return next;
}

function extractSessionRefUri(value: Record<string, unknown>): string | undefined {
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "ref") {
    return undefined;
  }
  const raw = value.ref;
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  // Require the explicit `session://` URI scheme so legitimate business objects
  // such as `{ "ref": "INV-2026-01" }` are never mistaken for storage refs.
  if (!trimmed.startsWith(SESSION_URI_SCHEME)) {
    return undefined;
  }
  return trimmed;
}

export type SessionRefFallbackResolver = (key: string) => unknown | undefined;

async function resolveSessionRef(
  refUri: string,
  dataHandle: SessionDataHandle,
  fallbackResolve?: SessionRefFallbackResolver,
): Promise<{ found: boolean; key: string; value: unknown }> {
  const resolution = await dataHandle.resolvePath(refUri);
  if (resolution.found) {
    return resolution;
  }
  if (fallbackResolve) {
    const { key, subPath } = splitStorageReference(refUri);
    const fallbackRoot = fallbackResolve(key);
    if (fallbackRoot !== undefined) {
      const nested = resolvePathValue(fallbackRoot, subPath);
      if (nested.found) {
        return { found: true, key, value: nested.value };
      }
    }
  }
  return resolution;
}

/**
 * Recursively resolves all inline `{ "ref": "session://..." }` objects
 * against the session workspace, with optional event-log fallback for
 * unpersisted Tier-1 outputs.
 */
export async function hydrateSessionRefs<T = unknown>(
  value: T,
  dataHandle: SessionDataHandle,
  fallbackResolve?: SessionRefFallbackResolver,
): Promise<{
  hydrated: T;
  resolvedCount: number;
  strippedCount: number;
}> {
  let resolvedCount = 0;
  let strippedCount = 0;

  async function walk(node: unknown, depth: number): Promise<unknown> {
    if (depth > 32) {
      throw new Error("Maximum session reference resolution depth exceeded.");
    }
    if (Array.isArray(node)) {
      return Promise.all(node.map((item) => walk(item, depth + 1)));
    }
    if (!isPlainRecord(node)) {
      return node;
    }

    const refUri = extractSessionRefUri(node);
    if (refUri) {
      const resolution = await resolveSessionRef(
        refUri,
        dataHandle,
        fallbackResolve,
      );
      if (!resolution.found) {
        const available = await dataHandle.list();
        const keyHint =
          available.length > 0
            ? ` Available URIs: ${available.map((entry) => formatSessionUri(entry.key)).join(", ")}.`
            : " Session workspace is currently empty.";
        throw new Error(
          `Session workspace reference "${refUri}" was not found.${keyHint}`,
        );
      }
      resolvedCount += 1;
      return cloneJsonValue(resolution.value);
    }

    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(node)) {
      // Strip Orcha's internal `_sessionRef` metadata tag if the model copied
      // a Tier-2 inline tool response verbatim into a downstream tool argument,
      // `session_write` payload, or final JSON response.
      if (
        key === "_sessionRef" &&
        typeof entry === "string" &&
        entry.trim().startsWith(SESSION_URI_SCHEME)
      ) {
        strippedCount += 1;
        continue;
      }
      result[key] = await walk(entry, depth + 1);
    }
    return result;
  }

  const hydrated = (await walk(cloneJsonValue(value), 0)) as T;
  return { hydrated, resolvedCount, strippedCount };
}

/**
 * Applies the 3-tier session data policy to a tool/subagent payload before
 * sending it to the LLM:
 * - < 2 KB: returned inline unchanged, nothing stored.
 * - 2 KB .. 64 KB: saved to session workspace AND returned inline with `_sessionRef`.
 * - > 64 KB: saved to session workspace and replaced with a compact summary + `_sessionRef`.
 */
export async function applyTieredPayloadStorage(
  key: string,
  value: unknown,
  dataHandle: SessionDataHandle,
  options?: { minStoreBytes?: number },
): Promise<{
  stored: boolean;
  offloaded: boolean;
  llmPayload: unknown;
  sizeBytes: number;
}> {
  const minStoreBytes = options?.minStoreBytes ?? SESSION_DATA_INLINE_STORE_BYTES;
  const sizeBytes = measureJsonBytes(value);
  if (sizeBytes < minStoreBytes) {
    return {
      stored: false,
      offloaded: false,
      llmPayload: value,
      sizeBytes,
    };
  }

  await dataHandle.set(key, value);
  const uri = formatSessionUri(key);

  if (sizeBytes > SESSION_DATA_OFFLOAD_BYTES) {
    return {
      stored: true,
      offloaded: true,
      llmPayload: {
        _sessionRef: uri,
        _offloaded: true,
        sizeBytes,
        summary: summarizeStoredValue(value, sizeBytes),
        hint: `Saved in session workspace at "${uri}". Pass inline as { "ref": "${uri}" } or with a JSON Pointer like { "ref": "${uri}#/field" } without copying the data, or inspect slices with "${SESSION_READ_TOOL}".`,
      },
      sizeBytes,
    };
  }

  if (isPlainRecord(value)) {
    return {
      stored: true,
      offloaded: false,
      llmPayload: {
        _sessionRef: uri,
        ...value,
      },
      sizeBytes,
    };
  }

  return {
    stored: true,
    offloaded: false,
    llmPayload: {
      _sessionRef: uri,
      _sessionRefNote: `URI "${uri}" points directly to the value below — reference it as { "ref": "${uri}" } (do NOT append "#/value").`,
      value,
    },
    sizeBytes,
  };
}

export async function executeSessionStorageTool(
  toolName: string,
  args: Record<string, unknown>,
  dataHandle: SessionDataHandle,
  fallbackResolve?: SessionRefFallbackResolver,
): Promise<{ output: unknown; isError?: boolean }> {
  try {
    switch (toolName) {
      case SESSION_LIST_TOOL: {
        const entries = await dataHandle.list();
        return {
          output: {
            entries: entries.map((entry) => ({
              uri: formatSessionUri(entry.key),
              ...entry,
            })),
          },
        };
      }

      case SESSION_WRITE_TOOL: {
        const rawKey = requiredStringArg(args.key, "key");
        const { key } = splitStorageReference(rawKey);
        if (args.content === undefined) {
          throw new Error(`Missing required "content" parameter.`);
        }
        let parsed: unknown;
        if (typeof args.content === "string") {
          try {
            parsed = JSON.parse(args.content);
          } catch (error) {
            throw new Error(
              `${SESSION_WRITE_TOOL} "content" must be valid JSON: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        } else {
          parsed = args.content;
        }
        const { hydrated } = await hydrateSessionRefs(
          parsed,
          dataHandle,
          fallbackResolve,
        );
        const meta = await dataHandle.set(key, hydrated);
        return {
          output: {
            saved: true,
            uri: formatSessionUri(meta.key),
            ...meta,
          },
        };
      }

      case SESSION_DELETE_TOOL: {
        const rawKey = requiredStringArg(args.key, "key");
        const { key } = splitStorageReference(rawKey);
        const deleted = await dataHandle.delete(key);
        return { output: { key, uri: formatSessionUri(key), deleted } };
      }

      case SESSION_READ_TOOL: {
        const rawKey = requiredStringArg(args.key, "key");
        const explicitPointer =
          typeof args.pointer === "string" && args.pointer.trim()
            ? args.pointer.trim()
            : typeof args.path === "string" && args.path.trim()
              ? args.path.trim()
              : undefined;
        const offset = readPaginationArg(args.offset, "offset", 0);
        const limit = readPaginationArg(args.limit, "limit", 1);

        const baseRef = splitStorageReference(rawKey);
        const refPath = explicitPointer
          ? explicitPointer.startsWith("/")
            ? `${baseRef.key}#${explicitPointer}`
            : explicitPointer.startsWith("#")
              ? `${baseRef.key}${explicitPointer}`
              : `${baseRef.key}.${explicitPointer}`
          : rawKey;

        const resolved = await resolveSessionRef(
          refPath,
          dataHandle,
          fallbackResolve,
        );
        if (!resolved.found) {
          return {
            isError: true,
            output: {
              code: "session_ref_not_found",
              error: `Session workspace reference "${refPath}" not found.`,
              hint: `Check the URI with ${SESSION_LIST_TOOL}. If the key exists, check the exact field path and array index before retrying.`,
            },
          };
        }

        return {
          output: formatReadResult(resolved.value, {
            key: resolved.key,
            pointer: explicitPointer ?? baseRef.subPath,
            offset,
            limit,
          }),
        };
      }

      default:
        return {
          isError: true,
          output: { error: `Unknown session workspace tool "${toolName}".` },
        };
    }
  } catch (error) {
    return {
      isError: true,
      output: {
        error: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

export function buildSessionStoragePromptSection(): string {
  return [
    "## Session workspace",
    `Large inputs, tool results, and structured subagent outputs are automatically saved in this session's JSON workspace and tagged with \`_sessionRef\` (\`${SESSION_URI_SCHEME}<key>\`). You can also inspect or store intermediate JSON with \`${SESSION_LIST_TOOL}\`, \`${SESSION_READ_TOOL}\`, \`${SESSION_WRITE_TOOL}\`, and \`${SESSION_DELETE_TOOL}\`.`,
    `To pass stored data into any tool argument, subagent \`json\` block, \`${SESSION_WRITE_TOOL}\` composition, or your final JSON response without re-typing it, place \`{ "ref": "${SESSION_URI_SCHEME}<key>" }\` or a JSON Pointer \`{ "ref": "${SESSION_URI_SCHEME}<key>#/field" }\` directly in that property using only URIs shown in \`_sessionRef\` or the session workspace index. Orcha hydrates all \`ref\` objects automatically before executing tools or returning your response. NEVER manually re-type stored JSON objects or arrays that already carry \`_sessionRef\` — pass \`{ "ref": ... }\` directly (you can pass multiple refs directly into a tool call without calling \`${SESSION_WRITE_TOOL}\` first).`,
    "Strict fidelity rules:",
    '- Preserve the EXACT parameter/output shape and nesting expected by each tool, subagent, and your instructions. NEVER invent extra wrapper keys (such as `{ "data": { "ref": ... } }`) just to hold a reference. If an object needs sibling keys alongside stored fields (for example `{ "documentType": "profit_loss", "fields": ... }`), point the JSON Pointer directly at the expected sub-property (`"fields": { "ref": "session://...#/profit_loss/fields" }`) or pass the exact expected shape inline.',
    "- When calling `run_agent`, still follow ALL formatting, wrapper tags (such as XML tags or section headers), and metadata/session parameter requirements from your instructions — place opening/closing tags and metadata in `text` blocks around each `{ \"type\": \"json\", \"data\": { \"ref\": \"...\" } }` block rather than dropping required wrappers or fields.",
    `- Only call \`${SESSION_READ_TOOL}\` for \`_offloaded\` entries or keys whose contents are not already inline in this conversation.`,
    `- Do not copy internal \`_sessionRef\` fields into user data; only use \`${SESSION_WRITE_TOOL}\` when you genuinely need to save a reusable JSON artifact, and compose existing entries inside it with \`{ "ref": "..." }\` rather than re-typing them.`,
  ].join("\n");
}

export function buildSessionStorageIndexMessage(
  entries: SessionDataEntryMeta[],
): string | undefined {
  if (entries.length === 0) {
    return undefined;
  }
  const lines = [
    "[Session workspace — currently stored entries]",
    ...entries.slice(0, 30).map((entry) => {
      const shape = entry.topLevelKeys?.length
        ? ` keys=[${entry.topLevelKeys.slice(0, 8).join(", ")}${entry.topLevelKeys.length > 8 ? ", …" : ""}]`
        : entry.itemCount !== undefined
          ? ` count=${entry.itemCount}`
          : "";
      return `- ${formatSessionUri(entry.key)} (${entry.kind}, ${entry.sizeBytes} bytes${shape})`;
    }),
  ];
  return lines.join("\n");
}

function formatReadResult(
  value: unknown,
  options: {
    key: string;
    pointer?: string;
    offset?: number;
    limit?: number;
  },
): Record<string, unknown> {
  const uri = formatSessionUri(options.key);
  if (Array.isArray(value)) {
    const start = options.offset ?? 0;
    const count = options.limit ?? value.length;
    let slice = value.slice(start, start + count);
    let truncated = start + slice.length < value.length;
    while (
      slice.length > 1 &&
      measureJsonBytes(slice) > SESSION_DATA_READ_MAX_BYTES
    ) {
      slice = slice.slice(0, Math.max(1, Math.floor(slice.length / 2)));
      truncated = true;
    }
    return {
      uri,
      key: options.key,
      ...(options.pointer ? { pointer: options.pointer } : {}),
      kind: "array",
      totalItems: value.length,
      offset: start,
      returnedItems: slice.length,
      truncated,
      ...(truncated && slice.length > 0 ? { nextOffset: start + slice.length } : {}),
      value: slice,
    };
  }

  if (typeof value === "string") {
    const start = options.offset ?? 0;
    const maxChars = Math.min(
      options.limit ?? SESSION_DATA_READ_MAX_BYTES,
      SESSION_DATA_READ_MAX_BYTES,
    );
    const slice = value.slice(start, start + maxChars);
    return {
      uri,
      key: options.key,
      ...(options.pointer ? { pointer: options.pointer } : {}),
      kind: "string",
      totalLength: value.length,
      offset: start,
      returnedLength: slice.length,
      truncated: start + slice.length < value.length,
      ...(start + slice.length < value.length ? { nextOffset: start + slice.length } : {}),
      value: slice,
    };
  }

  const sizeBytes = measureJsonBytes(value);
  if (sizeBytes > SESSION_DATA_READ_MAX_BYTES) {
    const pointerRef = options.pointer
      ? `${uri}#${options.pointer.startsWith("/") ? options.pointer : `/${options.pointer}`}`
      : uri;
    return {
      uri,
      key: options.key,
      ...(options.pointer ? { pointer: options.pointer } : {}),
      truncated: true,
      sizeBytes,
      summary: summarizeStoredValue(value, sizeBytes),
      hint: `Value exceeds the single-read limit. You do NOT need to read it to forward it — pass { "ref": "${pointerRef}" } directly into tool arguments or your final JSON. Only use a narrower pointer or offset/limit if you need to inspect specific fields.`,
    };
  }

  return {
    uri,
    key: options.key,
    ...(options.pointer ? { pointer: options.pointer } : {}),
    sizeBytes,
    value,
  };
}

function isComplexFieldSchema(schema: unknown): boolean {
  if (!isPlainRecord(schema)) {
    return false;
  }
  if (schema.type === "object" || schema.type === "array") {
    return true;
  }
  if (Array.isArray(schema.type)) {
    return schema.type.includes("object") || schema.type.includes("array");
  }
  if (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf)) {
    const branches = (schema.anyOf ?? schema.oneOf) as unknown[];
    return branches.some((branch) => isComplexFieldSchema(branch));
  }
  return false;
}

function requiredStringArg(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Expected non-empty string for "${field}".`);
  }
  return value.trim();
}

function readPaginationArg(
  value: unknown,
  field: "offset" | "limit",
  minimum: number,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`"${field}" must be an integer of at least ${minimum}. Correct it before retrying ${SESSION_READ_TOOL}.`);
  }
  return value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
