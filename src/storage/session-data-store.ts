import type { CloudStorageFlushOptions } from "../types.js";

export type SessionDataValueKind =
  | "object"
  | "array"
  | "string"
  | "number"
  | "boolean"
  | "null";

export interface SessionDataEntryMeta {
  key: string;
  sizeBytes: number;
  kind: SessionDataValueKind;
  topLevelKeys?: string[];
  itemCount?: number;
  updatedAt: string;
}

export interface SessionDataPathResolution {
  found: boolean;
  value: unknown;
  key: string;
  subPath?: string;
}

export interface SessionDataSummary {
  kind: SessionDataValueKind;
  sizeBytes: number;
  topLevelKeys?: string[];
  itemCount?: number;
  nestedShapes?: Record<string, string>;
  preview?: unknown;
}

export interface SessionDataStore {
  get(sessionId: string, key: string): Promise<unknown | undefined>;
  set(
    sessionId: string,
    key: string,
    value: unknown,
  ): Promise<SessionDataEntryMeta>;
  patch(
    sessionId: string,
    key: string,
    path: string,
    value: unknown,
  ): Promise<SessionDataEntryMeta>;
  delete(sessionId: string, key: string): Promise<boolean>;
  list(sessionId: string): Promise<SessionDataEntryMeta[]>;
  resolvePath(
    sessionId: string,
    refPath: string,
  ): Promise<SessionDataPathResolution>;
  clear(sessionId: string): Promise<void>;
  readonly cloudStoragePendingCount?: number | undefined;
  readonly cloudStorageLastError?: Error | undefined;
  refreshCloudSessionData?(sessionId: string): Promise<void>;
  flushCloudStorage?(options?: CloudStorageFlushOptions): Promise<void>;
  closeCloudStorage?(options?: { timeoutMs?: number }): Promise<void>;
}

export interface SessionDataHandle {
  readonly sessionId: string;
  get(key: string): Promise<unknown | undefined>;
  set(key: string, value: unknown): Promise<SessionDataEntryMeta>;
  patch(
    key: string,
    path: string,
    value: unknown,
  ): Promise<SessionDataEntryMeta>;
  delete(key: string): Promise<boolean>;
  list(): Promise<SessionDataEntryMeta[]>;
  resolvePath(refPath: string): Promise<SessionDataPathResolution>;
  clear(): Promise<void>;
}

const FORBIDDEN_PATH_SEGMENTS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const VALID_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,199}$/;

export function assertValidSessionDataKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed || !VALID_KEY_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid session storage key "${key}". Keys must start with an alphanumeric character and contain only letters, numbers, ":", "_", or "-" (max 200 chars).`,
    );
  }
  if (FORBIDDEN_PATH_SEGMENTS.has(trimmed)) {
    throw new Error(`Forbidden session storage key "${key}".`);
  }
  return trimmed;
}

export function classifyDataValue(value: unknown): SessionDataValueKind {
  if (value === null || value === undefined) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  switch (typeof value) {
    case "object":
      return "object";
    case "string":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    default:
      return "null";
  }
}

export function measureJsonBytes(value: unknown): number {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    return 0;
  }
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(serialized).byteLength;
  }
  return serialized.length;
}

export function buildEntryMeta(
  key: string,
  value: unknown,
  updatedAt = new Date().toISOString(),
  sizeBytes = measureJsonBytes(value),
): SessionDataEntryMeta {
  const kind = classifyDataValue(value);
  const meta: SessionDataEntryMeta = {
    key,
    sizeBytes,
    kind,
    updatedAt,
  };
  if (kind === "object" && isPlainRecord(value)) {
    const keys = Object.keys(value);
    meta.topLevelKeys = keys.slice(0, 40);
    meta.itemCount = keys.length;
  } else if (kind === "array" && Array.isArray(value)) {
    meta.itemCount = value.length;
  } else if (kind === "string" && typeof value === "string") {
    meta.itemCount = value.length;
  }
  return meta;
}

export function summarizeStoredValue(
  value: unknown,
  sizeBytes = measureJsonBytes(value),
): SessionDataSummary {
  const kind = classifyDataValue(value);
  const summary: SessionDataSummary = {
    kind,
    sizeBytes,
  };

  if (kind === "object" && isPlainRecord(value)) {
    const keys = Object.keys(value);
    summary.topLevelKeys = keys.slice(0, 40);
    summary.itemCount = keys.length;
    const nestedShapes: Record<string, string> = {};
    for (const key of keys.slice(0, 25)) {
      nestedShapes[key] = describeCompactShape(value[key]);
    }
    if (Object.keys(nestedShapes).length > 0) {
      summary.nestedShapes = nestedShapes;
    }
    return summary;
  }

  if (kind === "array" && Array.isArray(value)) {
    summary.itemCount = value.length;
    if (value.length > 0) {
      summary.preview = {
        firstItemShape: describeCompactShape(value[0]),
        sample: compactPreviewValue(value[0], 2),
      };
    }
    return summary;
  }

  if (kind === "string" && typeof value === "string") {
    summary.itemCount = value.length;
    summary.preview =
      value.length > 400 ? `${value.slice(0, 400)}…` : value;
    return summary;
  }

  summary.preview = value ?? null;
  return summary;
}

export type DataPathSegment = string | number;

/**
 * Splits a storage reference into its top-level key and optional nested path.
 * Supports dot/bracket syntax (`key.a.b[0].c`) and JSON Pointer (`key#/a/b/0/c`).
 */
export function splitStorageReference(refPath: string): {
  key: string;
  subPath?: string;
} {
  let trimmed = refPath.trim();
  if (trimmed.startsWith("session://")) {
    trimmed = trimmed.slice("session://".length).trim();
  } else if (trimmed.startsWith("session:/")) {
    trimmed = trimmed.slice("session:/".length).trim();
  }
  if (trimmed.startsWith("/")) {
    trimmed = trimmed.slice(1).trim();
  }
  if (!trimmed) {
    throw new Error("Session storage reference path cannot be empty.");
  }

  const pointerIndex = trimmed.indexOf("#");
  if (pointerIndex !== -1) {
    const key = assertValidSessionDataKey(trimmed.slice(0, pointerIndex));
    const rawPointer = trimmed.slice(pointerIndex + 1);
    const pointerBody = rawPointer.startsWith("/")
      ? rawPointer.slice(1)
      : rawPointer;
    if (!pointerBody) {
      return { key };
    }
    const normalized = pointerBody
      .split("/")
      .filter((segment) => segment.length > 0)
      .map((segment) =>
        segment.replace(/~1/g, "/").replace(/~0/g, "~"),
      )
      .map((segment) => (/^\d+$/.test(segment) ? `[${segment}]` : `.${segment}`))
      .join("")
      .replace(/^\./, "");
    return normalized ? { key, subPath: normalized } : { key };
  }

  const dotIndex = trimmed.indexOf(".");
  const bracketIndex = trimmed.indexOf("[");
  let splitAt = -1;
  if (dotIndex !== -1 && bracketIndex !== -1) {
    splitAt = Math.min(dotIndex, bracketIndex);
  } else if (dotIndex !== -1) {
    splitAt = dotIndex;
  } else if (bracketIndex !== -1) {
    splitAt = bracketIndex;
  }

  if (splitAt === -1) {
    return { key: assertValidSessionDataKey(trimmed) };
  }

  const key = assertValidSessionDataKey(trimmed.slice(0, splitAt));
  const rawSub = trimmed.slice(splitAt);
  const subPath = rawSub.startsWith(".") ? rawSub.slice(1) : rawSub;
  return subPath ? { key, subPath } : { key };
}

export function parseDataPath(path: string): DataPathSegment[] {
  const trimmed = path.trim();
  if (!trimmed) {
    return [];
  }

  if (trimmed.startsWith("/")) {
    return trimmed
      .slice(1)
      .split("/")
      .filter((segment) => segment.length > 0)
      .map((raw) => {
        const segment = raw.replace(/~1/g, "/").replace(/~0/g, "~");
        if (FORBIDDEN_PATH_SEGMENTS.has(segment)) {
          throw new Error(`Forbidden path segment "${segment}".`);
        }
        return /^\d+$/.test(segment) ? Number(segment) : segment;
      });
  }

  const segments: DataPathSegment[] = [];
  let cursor = 0;
  while (cursor < trimmed.length) {
    const ch = trimmed[cursor];
    if (ch === ".") {
      cursor += 1;
      continue;
    }
    if (ch === "[") {
      const closeIndex = trimmed.indexOf("]", cursor + 1);
      if (closeIndex === -1) {
        throw new Error(`Unterminated bracket in path "${path}".`);
      }
      const inside = trimmed.slice(cursor + 1, closeIndex).trim();
      if (!inside) {
        throw new Error(`Empty bracket segment in path "${path}".`);
      }
      if (
        (inside.startsWith('"') && inside.endsWith('"')) ||
        (inside.startsWith("'") && inside.endsWith("'"))
      ) {
        const unquoted = inside.slice(1, -1);
        if (FORBIDDEN_PATH_SEGMENTS.has(unquoted)) {
          throw new Error(`Forbidden path segment "${unquoted}".`);
        }
        segments.push(unquoted);
      } else if (/^\d+$/.test(inside)) {
        segments.push(Number(inside));
      } else {
        throw new Error(`Invalid bracket index "${inside}" in path "${path}".`);
      }
      cursor = closeIndex + 1;
      continue;
    }

    let next = cursor;
    while (
      next < trimmed.length &&
      trimmed[next] !== "." &&
      trimmed[next] !== "["
    ) {
      next += 1;
    }
    const token = trimmed.slice(cursor, next);
    if (FORBIDDEN_PATH_SEGMENTS.has(token)) {
      throw new Error(`Forbidden path segment "${token}".`);
    }
    segments.push(token);
    cursor = next;
  }

  return segments;
}

export function resolvePathValue(
  root: unknown,
  path: string | undefined,
): { found: boolean; value: unknown } {
  if (!path || !path.trim()) {
    return { found: true, value: root };
  }
  const segments = parseDataPath(path);
  let current: unknown = root;
  for (const segment of segments) {
    if (current === null || current === undefined) {
      return { found: false, value: undefined };
    }
    if (typeof segment === "number") {
      if (!Array.isArray(current) || segment < 0 || segment >= current.length) {
        return { found: false, value: undefined };
      }
      current = current[segment];
      continue;
    }
    if (
      typeof current !== "object" ||
      Array.isArray(current) ||
      !Object.prototype.hasOwnProperty.call(current, segment)
    ) {
      return { found: false, value: undefined };
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return { found: true, value: current };
}

export function setPathValue(
  root: unknown,
  path: string,
  value: unknown,
): unknown {
  const segments = parseDataPath(path);
  if (segments.length === 0) {
    return cloneJsonValue(value);
  }

  const base =
    root !== undefined && root !== null
      ? cloneJsonValue(root)
      : typeof segments[0] === "number"
        ? []
        : {};

  let current: unknown = base;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index];
    const nextSegment = segments[index + 1];

    if (typeof segment === "number") {
      if (!Array.isArray(current)) {
        throw new Error(
          `Cannot traverse array index [${segment}] on non-array at path "${path}".`,
        );
      }
      const existing = current[segment];
      if (
        existing === undefined ||
        existing === null ||
        typeof existing !== "object"
      ) {
        current[segment] = typeof nextSegment === "number" ? [] : {};
      }
      current = current[segment];
      continue;
    }

    if (typeof current !== "object" || current === null || Array.isArray(current)) {
      throw new Error(
        `Cannot traverse property "${segment}" on non-object at path "${path}".`,
      );
    }
    const record = current as Record<string, unknown>;
    const existing = Object.prototype.hasOwnProperty.call(record, segment)
      ? record[segment]
      : undefined;
    if (
      existing === undefined ||
      existing === null ||
      typeof existing !== "object"
    ) {
      record[segment] = typeof nextSegment === "number" ? [] : {};
    }
    current = record[segment];
  }

  const leaf = segments[segments.length - 1];
  if (typeof leaf === "number") {
    if (!Array.isArray(current)) {
      throw new Error(
        `Cannot assign array index [${leaf}] on non-array at path "${path}".`,
      );
    }
    current[leaf] = cloneJsonValue(value);
  } else {
    if (typeof current !== "object" || current === null || Array.isArray(current)) {
      throw new Error(
        `Cannot assign property "${leaf}" on non-object at path "${path}".`,
      );
    }
    (current as Record<string, unknown>)[leaf] = cloneJsonValue(value);
  }

  return base;
}

export function cloneJsonValue<T>(value: T): T {
  if (value === undefined) {
    return value;
  }
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    return undefined as T;
  }
  return JSON.parse(serialized) as T;
}

export function createSessionDataHandle(
  store: SessionDataStore,
  sessionId: string,
): SessionDataHandle {
  return {
    sessionId,
    get: (key) => store.get(sessionId, key),
    set: (key, value) => store.set(sessionId, key, value),
    patch: (key, path, value) => store.patch(sessionId, key, path, value),
    delete: (key) => store.delete(sessionId, key),
    list: () => store.list(sessionId),
    resolvePath: (refPath) => store.resolvePath(sessionId, refPath),
    clear: () => store.clear(sessionId),
  };
}

/**
 * Wraps a child session's own `SessionDataHandle` so all writes and `list()`
 * remain strictly isolated to the child session (preventing key collisions
 * between parent, nested, and parallel sibling subagents AND keeping parent
 * keys out of child prompts), while `get()` and `resolvePath()` transparently
 * fall back read-only to `parentHandle` when an explicit parent reference is
 * requested.
 */
export function createScopedSessionDataHandle(
  ownHandle: SessionDataHandle,
  parentHandle?: SessionDataHandle,
): SessionDataHandle {
  if (!parentHandle || parentHandle.sessionId === ownHandle.sessionId) {
    return ownHandle;
  }
  return {
    sessionId: ownHandle.sessionId,
    async get(key) {
      const own = await ownHandle.get(key);
      if (own !== undefined) {
        return own;
      }
      return parentHandle.get(key);
    },
    set: (key, value) => ownHandle.set(key, value),
    patch: (key, path, value) => ownHandle.patch(key, path, value),
    delete: (key) => ownHandle.delete(key),
    list: () => ownHandle.list(),
    async resolvePath(refPath) {
      const own = await ownHandle.resolvePath(refPath);
      if (own.found) {
        return own;
      }
      return parentHandle.resolvePath(refPath);
    },
    clear: () => ownHandle.clear(),
  };
}

interface StoredMemoryRecord {
  value: unknown;
  meta: SessionDataEntryMeta;
}

export class MemorySessionDataStore implements SessionDataStore {
  readonly #sessions = new Map<string, Map<string, StoredMemoryRecord>>();

  async get(sessionId: string, key: string): Promise<unknown | undefined> {
    const validKey = assertValidSessionDataKey(key);
    const entry = this.#sessions.get(sessionId)?.get(validKey);
    return entry ? cloneJsonValue(entry.value) : undefined;
  }

  async set(
    sessionId: string,
    key: string,
    value: unknown,
  ): Promise<SessionDataEntryMeta> {
    const validKey = assertValidSessionDataKey(key);
    const cloned = cloneJsonValue(value === undefined ? null : value);
    const meta = buildEntryMeta(validKey, cloned);
    let bucket = this.#sessions.get(sessionId);
    if (!bucket) {
      bucket = new Map();
      this.#sessions.set(sessionId, bucket);
    }
    bucket.set(validKey, { value: cloned, meta });
    return { ...meta };
  }

  async patch(
    sessionId: string,
    key: string,
    path: string,
    value: unknown,
  ): Promise<SessionDataEntryMeta> {
    const validKey = assertValidSessionDataKey(key);
    const existing = this.#sessions.get(sessionId)?.get(validKey)?.value;
    const updated = setPathValue(existing, path, value);
    return this.set(sessionId, validKey, updated);
  }

  async delete(sessionId: string, key: string): Promise<boolean> {
    const validKey = assertValidSessionDataKey(key);
    const bucket = this.#sessions.get(sessionId);
    if (!bucket) {
      return false;
    }
    const deleted = bucket.delete(validKey);
    if (bucket.size === 0) {
      this.#sessions.delete(sessionId);
    }
    return deleted;
  }

  async list(sessionId: string): Promise<SessionDataEntryMeta[]> {
    const bucket = this.#sessions.get(sessionId);
    if (!bucket) {
      return [];
    }
    return [...bucket.values()].map((entry) => ({ ...entry.meta }));
  }

  async resolvePath(
    sessionId: string,
    refPath: string,
  ): Promise<SessionDataPathResolution> {
    const { key, subPath } = splitStorageReference(refPath);
    const root = await this.get(sessionId, key);
    if (root === undefined) {
      return { found: false, value: undefined, key, subPath };
    }
    const resolved = resolvePathValue(root, subPath);
    return {
      found: resolved.found,
      value: resolved.found ? cloneJsonValue(resolved.value) : undefined,
      key,
      subPath,
    };
  }

  async clear(sessionId: string): Promise<void> {
    this.#sessions.delete(sessionId);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeCompactShape(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return "array(0)";
    }
    const first = value[0];
    if (isPlainRecord(first)) {
      const sampleKeys = Object.keys(first).slice(0, 6).join(", ");
      return `array(${value.length}) of { ${sampleKeys}${Object.keys(first).length > 6 ? ", …" : ""} }`;
    }
    return `array(${value.length}) of ${classifyDataValue(first)}`;
  }
  if (isPlainRecord(value)) {
    const keys = Object.keys(value);
    const sampleKeys = keys.slice(0, 6).join(", ");
    return `object(${keys.length}) { ${sampleKeys}${keys.length > 6 ? ", …" : ""} }`;
  }
  if (typeof value === "string") {
    return value.length > 80
      ? `string(${value.length})`
      : JSON.stringify(value);
  }
  return String(value);
}

function compactPreviewValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string") {
    return value.length > 160 ? `${value.slice(0, 160)}…` : value;
  }
  if (typeof value !== "object") {
    return value;
  }
  if (depth <= 0) {
    return describeCompactShape(value);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 3).map((item) => compactPreviewValue(item, depth - 1));
  }
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(
    0,
    12,
  )) {
    result[key] = compactPreviewValue(item, depth - 1);
  }
  return result;
}
