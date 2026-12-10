import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { requireOptionalModule } from "../runtime/node-module-loader.js";
import type { SessionEvent, SessionStore } from "../types.js";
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
  SessionDataValueKind,
} from "./session-data-store.js";

const DEFAULT_DATABASE_FILE = "orcha-sqlite.db";
const databases = new Map<string, SqliteDatabase>();

interface SqliteStatement {
  all(...parameters: unknown[]): unknown[];
  get?(...parameters: unknown[]): unknown;
  run(...parameters: unknown[]): { changes?: number } | unknown;
}

interface SqliteDatabase {
  exec(source: string): void;
  pragma(source: string): unknown;
  prepare(source: string): SqliteStatement;
  transaction<Arguments extends unknown[], Result>(
    operation: (...arguments_: Arguments) => Result,
  ): (...arguments_: Arguments) => Result;
}

interface SqliteDatabaseConstructor {
  new(path: string): SqliteDatabase;
}

interface SessionEventRow {
  sequence: number;
  run: number | null;
  type: SessionEvent["type"];
  timestamp: string;
  data: string;
}

export class NodeSqliteSessionStore implements SessionStore {
  readonly databasePath: string;
  readonly agentName: string;
  readonly #database: SqliteDatabase;
  readonly #listeners = new Map<
    string,
    Set<(events: SessionEvent[]) => void>
  >();
  readonly #allListeners = new Set<
    (sessionId: string, events: SessionEvent[]) => void
  >();

  constructor(
    directory = ".orcha/sessions",
    projectRoot = process.cwd(),
    agentName?: string,
  ) {
    if (!agentName?.trim()) {
      throw new Error("Agent name is required for SQLite session storage.");
    }
    this.agentName = agentName;
    this.databasePath = resolve(projectRoot, directory, DEFAULT_DATABASE_FILE);
    this.#database = openDatabase(this.databasePath);
  }

  async read(sessionId: string): Promise<SessionEvent[]> {
    validateSessionId(sessionId);
    const rows = this.#database.prepare(`
      select sequence, run, type, timestamp, data
      from session_events
      where agent_name = ? and session_id = ?
      order by sequence asc
    `).all(this.agentName, sessionId) as SessionEventRow[];

    return rows.map((row) => eventFromRow(row, sessionId));
  }

  async readAfterSequence(
    sessionId: string,
    afterSequence: number,
    limit: number,
  ): Promise<SessionEvent[]> {
    validateSessionId(sessionId);
    validateTailArguments(afterSequence, limit);
    const rows = this.#database.prepare(`
      select sequence, run, type, timestamp, data
      from session_events
      where agent_name = ? and session_id = ? and sequence > ?
      order by sequence asc
      limit ?
    `).all(
      this.agentName,
      sessionId,
      afterSequence,
      limit,
    ) as SessionEventRow[];
    return rows.map((row) => eventFromRow(row, sessionId));
  }

  async append(sessionId: string, events: SessionEvent[]): Promise<void> {
    validateSessionId(sessionId);
    if (events.length === 0) {
      return;
    }

    const insert = this.#database.prepare(`
      insert into session_events (
        agent_name,
        session_id,
        sequence,
        run,
        type,
        timestamp,
        data
      ) values (?, ?, ?, ?, ?, ?, ?)
    `);
    const appendEvents = this.#database.transaction(
      (items: SessionEvent[]) => {
        for (const event of items) {
          insert.run(
            this.agentName,
            sessionId,
            event.sequence,
            event.run ?? null,
            event.type,
            event.timestamp,
            JSON.stringify(event.data),
          );
        }
      },
    );
    appendEvents(events);
    this.#notify(sessionId, events);
  }

  async listSessionIds(): Promise<string[]> {
    const rows = this.#database.prepare(`
      select distinct session_id
      from session_events
      where agent_name = ?
      order by session_id asc
    `).all(this.agentName) as Array<{ session_id: string }>;
    return rows.map((row) => row.session_id);
  }

  async getCloudAcknowledgement(sessionId: string): Promise<number> {
    validateSessionId(sessionId);
    const rows = this.#database.prepare(`
      select sequence
      from cloud_acknowledgements
      where agent_name = ? and session_id = ?
    `).all(this.agentName, sessionId) as Array<{ sequence: number }>;
    return rows[0]?.sequence ?? 0;
  }

  async setCloudAcknowledgement(
    sessionId: string,
    sequence: number,
  ): Promise<void> {
    validateSessionId(sessionId);
    if (!Number.isInteger(sequence) || sequence < 0) {
      throw new Error("Invalid cloud acknowledgement sequence.");
    }
    this.#database.prepare(`
      insert into cloud_acknowledgements (agent_name, session_id, sequence)
      values (?, ?, ?)
      on conflict(agent_name, session_id) do update set sequence = excluded.sequence
      where excluded.sequence > cloud_acknowledgements.sequence
    `).run(this.agentName, sessionId, sequence);
  }

  subscribe(
    sessionId: string,
    listener: (events: SessionEvent[]) => void,
  ): () => void {
    validateSessionId(sessionId);
    const listeners = this.#listeners.get(sessionId) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(sessionId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        this.#listeners.delete(sessionId);
      }
    };
  }

  subscribeAll(
    listener: (sessionId: string, events: SessionEvent[]) => void,
  ): () => void {
    this.#allListeners.add(listener);
    return () => {
      this.#allListeners.delete(listener);
    };
  }

  async describeLocation(_sessionId: string): Promise<string> {
    return this.databasePath;
  }

  #notify(sessionId: string, events: SessionEvent[]): void {
    for (const listener of this.#listeners.get(sessionId) ?? []) {
      safelyNotify(() => listener(events));
    }
    for (const listener of this.#allListeners) {
      safelyNotify(() => listener(sessionId, events));
    }
  }
}

function openDatabase(path: string): SqliteDatabase {
  const existing = databases.get(path);
  if (existing) {
    return existing;
  }

  mkdirSync(dirname(path), { recursive: true });
  const Database = loadDatabaseConstructor();
  const database = new Database(path);
  database.pragma("journal_mode = WAL");
  database.pragma("synchronous = NORMAL");
  database.pragma("busy_timeout = 5000");
  database.exec(`
    create table if not exists session_events (
      agent_name text not null,
      session_id text not null,
      sequence integer not null,
      run integer,
      type text not null,
      timestamp text not null,
      data text not null,
      primary key (agent_name, session_id, sequence)
    );

    create table if not exists cloud_acknowledgements (
      agent_name text not null,
      session_id text not null,
      sequence integer not null,
      primary key (agent_name, session_id)
    );

    create table if not exists session_storage (
      agent_name text not null,
      session_id text not null,
      entry_key text not null,
      kind text not null,
      size_bytes integer not null,
      top_level_keys text,
      item_count integer,
      value text not null,
      updated_at text not null,
      primary key (agent_name, session_id, entry_key)
    );

    create index if not exists idx_session_storage_agent_session
      on session_storage (agent_name, session_id);

    pragma user_version = 3;
  `);
  databases.set(path, database);
  return database;
}

interface SessionStorageMetaRow {
  entry_key: string;
  kind: SessionDataValueKind;
  size_bytes: number;
  top_level_keys: string | null;
  item_count: number | null;
  updated_at: string;
}

interface SessionStorageValueRow {
  value: string;
}

export class NodeSqliteSessionDataStore implements SessionDataStore {
  readonly databasePath: string;
  readonly agentName: string;
  readonly #database: SqliteDatabase;
  readonly #cache = new Map<string, Map<string, unknown>>();

  constructor(
    directory = ".orcha/sessions",
    projectRoot = process.cwd(),
    agentName?: string,
  ) {
    if (!agentName?.trim()) {
      throw new Error("Agent name is required for SQLite session storage.");
    }
    this.agentName = agentName;
    this.databasePath = resolve(projectRoot, directory, DEFAULT_DATABASE_FILE);
    this.#database = openDatabase(this.databasePath);
  }

  async get(sessionId: string, key: string): Promise<unknown | undefined> {
    validateSessionId(sessionId);
    const validKey = assertValidSessionDataKey(key);
    const cached = this.#cache.get(sessionId);
    if (cached?.has(validKey)) {
      return cloneJsonValue(cached.get(validKey));
    }
    const rows = this.#database
      .prepare(`
        select value
        from session_storage
        where agent_name = ? and session_id = ? and entry_key = ?
      `)
      .all(this.agentName, sessionId, validKey) as SessionStorageValueRow[];
    if (rows.length === 0) {
      return undefined;
    }
    const parsed = JSON.parse(rows[0].value) as unknown;
    this.#putCache(sessionId, validKey, parsed);
    return cloneJsonValue(parsed);
  }

  async set(
    sessionId: string,
    key: string,
    value: unknown,
  ): Promise<SessionDataEntryMeta> {
    validateSessionId(sessionId);
    const validKey = assertValidSessionDataKey(key);
    const cloned = cloneJsonValue(value === undefined ? null : value);
    const serialized = JSON.stringify(cloned) ?? "null";
    const sizeBytes = Buffer.byteLength(serialized, "utf8");
    const updatedAt = new Date().toISOString();
    const meta = buildEntryMeta(validKey, cloned, updatedAt, sizeBytes);

    this.#database
      .prepare(`
        insert into session_storage (
          agent_name,
          session_id,
          entry_key,
          kind,
          size_bytes,
          top_level_keys,
          item_count,
          value,
          updated_at
        )
        values (?, ?, ?, ?, ?, ?, ?, ?, ?)
        on conflict (agent_name, session_id, entry_key) do update set
          kind = excluded.kind,
          size_bytes = excluded.size_bytes,
          top_level_keys = excluded.top_level_keys,
          item_count = excluded.item_count,
          value = excluded.value,
          updated_at = excluded.updated_at
      `)
      .run(
        this.agentName,
        sessionId,
        validKey,
        meta.kind,
        meta.sizeBytes,
        meta.topLevelKeys ? JSON.stringify(meta.topLevelKeys) : null,
        meta.itemCount ?? null,
        serialized,
        meta.updatedAt,
      );

    this.#putCache(sessionId, validKey, cloned);
    return { ...meta };
  }

  async patch(
    sessionId: string,
    key: string,
    path: string,
    value: unknown,
  ): Promise<SessionDataEntryMeta> {
    validateSessionId(sessionId);
    const validKey = assertValidSessionDataKey(key);

    const selectStatement = this.#database.prepare(`
      select value
      from session_storage
      where agent_name = ? and session_id = ? and entry_key = ?
    `);
    const upsertStatement = this.#database.prepare(`
      insert into session_storage (
        agent_name,
        session_id,
        entry_key,
        kind,
        size_bytes,
        top_level_keys,
        item_count,
        value,
        updated_at
      )
      values (?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict (agent_name, session_id, entry_key) do update set
        kind = excluded.kind,
        size_bytes = excluded.size_bytes,
        top_level_keys = excluded.top_level_keys,
        item_count = excluded.item_count,
        value = excluded.value,
        updated_at = excluded.updated_at
    `);

    const write = this.#database.transaction((): {
      cloned: unknown;
      meta: SessionDataEntryMeta;
    } => {
      const rows = selectStatement.all(
        this.agentName,
        sessionId,
        validKey,
      ) as SessionStorageValueRow[];
      const existing =
        rows.length > 0 ? (JSON.parse(rows[0].value) as unknown) : undefined;
      const updated = setPathValue(existing, path, value);
      const cloned = cloneJsonValue(updated === undefined ? null : updated);
      const serialized = JSON.stringify(cloned) ?? "null";
      const sizeBytes = Buffer.byteLength(serialized, "utf8");
      const updatedAt = new Date().toISOString();
      const meta = buildEntryMeta(validKey, cloned, updatedAt, sizeBytes);
      upsertStatement.run(
        this.agentName,
        sessionId,
        validKey,
        meta.kind,
        meta.sizeBytes,
        meta.topLevelKeys ? JSON.stringify(meta.topLevelKeys) : null,
        meta.itemCount ?? null,
        serialized,
        meta.updatedAt,
      );
      return { cloned, meta };
    });

    const { cloned, meta } = write();
    this.#putCache(sessionId, validKey, cloned);
    return { ...meta };
  }

  async delete(sessionId: string, key: string): Promise<boolean> {
    validateSessionId(sessionId);
    const validKey = assertValidSessionDataKey(key);
    const bucket = this.#cache.get(sessionId);
    bucket?.delete(validKey);
    if (bucket && bucket.size === 0) {
      this.#cache.delete(sessionId);
    }
    const result = this.#database
      .prepare(`
        delete from session_storage
        where agent_name = ? and session_id = ? and entry_key = ?
      `)
      .run(this.agentName, sessionId, validKey) as { changes?: number };
    return (result?.changes ?? 0) > 0;
  }

  async list(sessionId: string): Promise<SessionDataEntryMeta[]> {
    validateSessionId(sessionId);
    const rows = this.#database
      .prepare(`
        select entry_key, kind, size_bytes, top_level_keys, item_count, updated_at
        from session_storage
        where agent_name = ? and session_id = ?
        order by updated_at asc, entry_key asc
      `)
      .all(this.agentName, sessionId) as SessionStorageMetaRow[];

    return rows.map((row) => ({
      key: row.entry_key,
      kind: row.kind,
      sizeBytes: row.size_bytes,
      ...(row.top_level_keys
        ? { topLevelKeys: JSON.parse(row.top_level_keys) as string[] }
        : {}),
      ...(row.item_count !== null ? { itemCount: row.item_count } : {}),
      updatedAt: row.updated_at,
    }));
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
    validateSessionId(sessionId);
    this.#cache.delete(sessionId);
    this.#database
      .prepare(`
        delete from session_storage
        where agent_name = ? and session_id = ?
      `)
      .run(this.agentName, sessionId);
  }

  #putCache(sessionId: string, key: string, value: unknown): void {
    let bucket = this.#cache.get(sessionId);
    if (!bucket) {
      bucket = new Map();
      this.#cache.set(sessionId, bucket);
    }
    bucket.set(key, value);
  }
}

function loadDatabaseConstructor(): SqliteDatabaseConstructor {
  try {
    const loaded = requireOptionalModule<
      SqliteDatabaseConstructor | { default: SqliteDatabaseConstructor }
    >("better-sqlite3");
    return "default" in loaded ? loaded.default : loaded;
  } catch (error) {
    throw new Error(
      'SQLite storage requires the optional "better-sqlite3" package. Install it in the application or use the default "node-jsonl" strategy.',
      { cause: error },
    );
  }
}

function validateSessionId(sessionId: string): void {
  if (!/^[A-Za-z0-9_:-]+$/.test(sessionId)) {
    throw new Error("Invalid session ID.");
  }
}

function validateTailArguments(afterSequence: number, limit: number): void {
  if (
    !Number.isInteger(afterSequence) ||
    afterSequence < 0 ||
    !Number.isInteger(limit) ||
    limit <= 0
  ) {
    throw new Error("Invalid session event tail range.");
  }
}

function eventFromRow(
  row: SessionEventRow,
  sessionId: string,
): SessionEvent {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(row.data) as Record<string, unknown>;
  } catch (error) {
    throw new Error(
      `Corrupt SQLite event in session "${sessionId}" at sequence ${row.sequence}.`,
      { cause: error },
    );
  }
  return {
    sequence: row.sequence,
    type: row.type,
    timestamp: row.timestamp,
    ...(row.run === null ? {} : { run: row.run }),
    data,
  };
}

function safelyNotify(notify: () => void): void {
  try {
    notify();
  } catch {
    // Observers cannot invalidate a durable write.
  }
}
