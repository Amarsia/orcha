import { createHash, randomBytes } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { resolve } from "node:path";
import {
  assertValidSessionDataKey,
  buildEntryMeta,
  cloneJsonValue,
  resolvePathValue,
  setPathValue,
  splitStorageReference,
} from "./session-data-store.js";
import type {
  SessionDataEntryMeta,
  SessionDataPathResolution,
  SessionDataStore,
} from "./session-data-store.js";

interface PersistedDataEntry {
  key: string;
  updatedAt: string;
  sizeBytes: number;
  value: unknown;
}

interface CachedEntry {
  value: unknown;
  meta: SessionDataEntryMeta;
}

/**
 * File-backed per-session data store persisted under:
 * `<directory>/<agentName>/storage/<sessionId>/<encodedKey>.json`
 *
 * Uses an in-process cache for sub-millisecond reads during an active run
 * while persisting atomically to disk so pause/resume and multi-turn sessions
 * stay durable across process restarts.
 */
export class NodeFileSessionDataStore implements SessionDataStore {
  readonly baseDirectory: string;
  readonly #cache = new Map<string, Map<string, CachedEntry>>();
  readonly #hydratedSessions = new Set<string>();
  readonly #queues = new Map<string, Promise<void>>();

  constructor(
    directory = ".orcha/sessions",
    projectRoot = process.cwd(),
    agentName = "default",
  ) {
    this.baseDirectory = resolve(
      projectRoot,
      directory,
      sanitizeDirectorySegment(agentName),
      "storage",
    );
  }

  sessionDirectory(sessionId: string): string {
    return resolve(this.baseDirectory, sanitizeSessionId(sessionId));
  }

  async get(sessionId: string, key: string): Promise<unknown | undefined> {
    const validKey = assertValidSessionDataKey(key);
    const cached = this.#cache.get(sessionId)?.get(validKey);
    if (cached) {
      return cloneJsonValue(cached.value);
    }

    const loaded = await this.#readEntryFromDisk(sessionId, validKey);
    if (!loaded) {
      return undefined;
    }
    this.#putCache(sessionId, validKey, loaded);
    return cloneJsonValue(loaded.value);
  }

  async set(
    sessionId: string,
    key: string,
    value: unknown,
  ): Promise<SessionDataEntryMeta> {
    const validKey = assertValidSessionDataKey(key);
    const cloned = cloneJsonValue(value === undefined ? null : value);
    const serializedValue = JSON.stringify(cloned);
    const sizeBytes = Buffer.byteLength(serializedValue ?? "null", "utf8");
    const updatedAt = new Date().toISOString();
    const meta = buildEntryMeta(validKey, cloned, updatedAt, sizeBytes);

    return this.#enqueue(sessionId, async () => {
      const dir = this.sessionDirectory(sessionId);
      await mkdir(dir, { recursive: true });
      const filePath = this.#entryPath(sessionId, validKey);
      const payload: PersistedDataEntry = {
        key: validKey,
        updatedAt,
        sizeBytes,
        value: cloned,
      };
      await writeFileAtomically(filePath, `${JSON.stringify(payload)}\n`);
      this.#putCache(sessionId, validKey, { value: cloned, meta });
      return { ...meta };
    });
  }

  async patch(
    sessionId: string,
    key: string,
    path: string,
    value: unknown,
  ): Promise<SessionDataEntryMeta> {
    const validKey = assertValidSessionDataKey(key);
    return this.#enqueue(sessionId, async () => {
      let existing = this.#cache.get(sessionId)?.get(validKey)?.value;
      if (existing === undefined) {
        const disk = await this.#readEntryFromDisk(sessionId, validKey);
        if (disk) {
          this.#putCache(sessionId, validKey, disk);
          existing = disk.value;
        }
      }
      const updated = setPathValue(existing, path, value);
      const cloned = cloneJsonValue(updated === undefined ? null : updated);
      const serializedValue = JSON.stringify(cloned);
      const sizeBytes = Buffer.byteLength(serializedValue ?? "null", "utf8");
      const updatedAt = new Date().toISOString();
      const meta = buildEntryMeta(validKey, cloned, updatedAt, sizeBytes);

      const dir = this.sessionDirectory(sessionId);
      await mkdir(dir, { recursive: true });
      const filePath = this.#entryPath(sessionId, validKey);
      const payload: PersistedDataEntry = {
        key: validKey,
        updatedAt,
        sizeBytes,
        value: cloned,
      };
      await writeFileAtomically(filePath, `${JSON.stringify(payload)}\n`);
      this.#putCache(sessionId, validKey, { value: cloned, meta });
      return { ...meta };
    });
  }

  async delete(sessionId: string, key: string): Promise<boolean> {
    const validKey = assertValidSessionDataKey(key);
    return this.#enqueue(sessionId, async () => {
      const bucket = this.#cache.get(sessionId);
      const hadCache = bucket?.delete(validKey) ?? false;
      if (bucket && bucket.size === 0) {
        this.#cache.delete(sessionId);
      }
      try {
        await unlink(this.#entryPath(sessionId, validKey));
        return true;
      } catch (error) {
        if (isMissingFileError(error)) {
          return hadCache;
        }
        throw error;
      }
    });
  }

  async list(sessionId: string): Promise<SessionDataEntryMeta[]> {
    await this.#hydrateSession(sessionId);
    const bucket = this.#cache.get(sessionId);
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
    await this.#enqueue(sessionId, async () => {
      this.#cache.delete(sessionId);
      this.#hydratedSessions.delete(sessionId);
      await rm(this.sessionDirectory(sessionId), {
        recursive: true,
        force: true,
      });
    });
  }

  #entryPath(sessionId: string, key: string): string {
    return resolve(this.sessionDirectory(sessionId), `${encodeEntryKey(key)}.json`);
  }

  #putCache(sessionId: string, key: string, entry: CachedEntry): void {
    let bucket = this.#cache.get(sessionId);
    if (!bucket) {
      bucket = new Map();
      this.#cache.set(sessionId, bucket);
    }
    bucket.set(key, entry);
  }

  async #readEntryFromDisk(
    sessionId: string,
    key: string,
  ): Promise<CachedEntry | undefined> {
    try {
      const raw = await readFile(this.#entryPath(sessionId, key), "utf8");
      const parsed = JSON.parse(raw) as PersistedDataEntry;
      const meta = buildEntryMeta(
        parsed.key ?? key,
        parsed.value,
        parsed.updatedAt,
        parsed.sizeBytes,
      );
      return { value: parsed.value, meta };
    } catch (error) {
      if (isMissingFileError(error)) {
        return undefined;
      }
      throw error;
    }
  }

  async #hydrateSession(sessionId: string): Promise<void> {
    if (this.#hydratedSessions.has(sessionId)) {
      return;
    }
    const dir = this.sessionDirectory(sessionId);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (error) {
      if (isMissingFileError(error)) {
        this.#hydratedSessions.add(sessionId);
        return;
      }
      throw error;
    }

    for (const fileName of names) {
      if (!fileName.endsWith(".json")) {
        continue;
      }
      try {
        const raw = await readFile(resolve(dir, fileName), "utf8");
        const parsed = JSON.parse(raw) as PersistedDataEntry;
        if (typeof parsed.key === "string") {
          const meta = buildEntryMeta(
            parsed.key,
            parsed.value,
            parsed.updatedAt,
            parsed.sizeBytes,
          );
          this.#putCache(sessionId, parsed.key, { value: parsed.value, meta });
        }
      } catch {
        // Ignore corrupt or partially written temp entries.
      }
    }
    this.#hydratedSessions.add(sessionId);
  }

  #enqueue<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(sessionId) ?? Promise.resolve();
    const next = previous.then(operation, operation);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.#queues.set(sessionId, settled);
    void settled.finally(() => {
      if (this.#queues.get(sessionId) === settled) {
        this.#queues.delete(sessionId);
      }
    });
    return next;
  }
}

const WINDOWS_RESERVED_NAME_PATTERN =
  /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const MAX_SAFE_FILENAME_SEGMENT = 80;
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

async function writeFileAtomically(
  filePath: string,
  contents: string,
): Promise<void> {
  const suffix = randomBytes(6).toString("hex");
  const tempPath = `${filePath}.${process.pid}.${suffix}.tmp`;
  await writeFile(tempPath, contents, "utf8");
  try {
    let lastError: unknown;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await rename(tempPath, filePath);
        return;
      } catch (error) {
        const code =
          typeof error === "object" && error !== null && "code" in error
            ? String((error as { code?: unknown }).code)
            : "";
        if (!RETRYABLE_RENAME_CODES.has(code) || attempt === 4) {
          lastError = error;
          break;
        }
        await new Promise((resolveDelay) =>
          setTimeout(resolveDelay, 15 * (attempt + 1)),
        );
      }
    }
    throw lastError;
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

function encodeEntryKey(key: string): string {
  const encoded = encodeURIComponent(key)
    .replace(/\./g, "%2E")
    .replace(/\*/g, "%2A");
  if (
    encoded.length <= MAX_SAFE_FILENAME_SEGMENT &&
    !WINDOWS_RESERVED_NAME_PATTERN.test(encoded)
  ) {
    return encoded;
  }
  const digest = createHash("sha256").update(key, "utf8").digest("hex").slice(0, 16);
  const safePrefix = key
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  const prefix =
    safePrefix && !WINDOWS_RESERVED_NAME_PATTERN.test(safePrefix)
      ? safePrefix
      : "entry";
  return `${prefix}__${digest}`;
}

function sanitizeDirectorySegment(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "");
  if (!cleaned || WINDOWS_RESERVED_NAME_PATTERN.test(cleaned)) {
    return `_${cleaned || "default"}`;
  }
  return cleaned;
}

function sanitizeSessionId(sessionId: string): string {
  const cleaned = sessionId.trim();
  if (
    !cleaned ||
    cleaned.includes("/") ||
    cleaned.includes("\\") ||
    cleaned.includes("..")
  ) {
    throw new Error(`Invalid sessionId "${sessionId}" for session storage.`);
  }
  // Encode characters disallowed on Windows filesystems (e.g. `:`, `*`, `?`, `<`, `>`, `|`)
  const encoded = encodeURIComponent(cleaned).replace(/[. ]+$/, "");
  if (
    encoded.length <= MAX_SAFE_FILENAME_SEGMENT &&
    !WINDOWS_RESERVED_NAME_PATTERN.test(encoded)
  ) {
    return encoded;
  }
  const digest = createHash("sha256")
    .update(cleaned, "utf8")
    .digest("hex")
    .slice(0, 16);
  return `ses__${digest}`;
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}
