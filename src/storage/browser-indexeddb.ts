import type { SessionEvent, SessionStore } from "../types.js";
import {
  assertValidSessionDataKey,
  buildEntryMeta,
  cloneJsonValue,
  measureJsonBytes,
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

const DATABASE_VERSION = 4;
const EVENT_STORE = "events";
const CLOUD_ACK_STORE = "cloud-acknowledgements";
const SESSION_STORAGE_STORE = "session-storage";
const SESSION_SEQUENCE_INDEX = "session-sequence";

interface StoredEvent {
  id: string;
  namespace: string;
  sessionId: string;
  sequence: number;
  event: SessionEvent;
}

interface StoredSessionDataRecord {
  id: string;
  namespace: string;
  sessionId: string;
  key: string;
  kind: SessionDataValueKind;
  sizeBytes: number;
  topLevelKeys?: string[];
  itemCount?: number;
  updatedAt: string;
  value: unknown;
}

export class BrowserIndexedDbSessionStore implements SessionStore {
  readonly #databaseName: string;
  readonly #namespace: string;
  readonly #listeners = new Map<
    string,
    Set<(events: SessionEvent[]) => void>
  >();
  readonly #allListeners = new Set<
    (sessionId: string, events: SessionEvent[]) => void
  >();

  constructor(namespace: string, databaseName = "orchajs") {
    this.#namespace = namespace;
    this.#databaseName = databaseName;
  }

  async read(sessionId: string): Promise<SessionEvent[]> {
    const database = await this.#open();
    const transaction = database.transaction(EVENT_STORE, "readonly");
    const index = transaction.objectStore(EVENT_STORE).index("session");
    const records = await request<StoredEvent[]>(
      index.getAll(IDBKeyRange.only([this.#namespace, sessionId])),
    );
    await transactionComplete(transaction);
    return records
      .sort((left, right) => left.sequence - right.sequence)
      .map((record) => record.event);
  }

  async readAfterSequence(
    sessionId: string,
    afterSequence: number,
    limit: number,
  ): Promise<SessionEvent[]> {
    validateTailArguments(afterSequence, limit);
    const database = await this.#open();
    const transaction = database.transaction(EVENT_STORE, "readonly");
    const index = transaction
      .objectStore(EVENT_STORE)
      .index(SESSION_SEQUENCE_INDEX);
    const records = await request<StoredEvent[]>(
      index.getAll(
        IDBKeyRange.bound(
          [this.#namespace, sessionId, afterSequence],
          [this.#namespace, sessionId, Number.MAX_SAFE_INTEGER],
          true,
        ),
        limit,
      ),
    );
    await transactionComplete(transaction);
    return records.map((record) => record.event);
  }

  async append(sessionId: string, events: SessionEvent[]): Promise<void> {
    if (events.length === 0) {
      return;
    }
    const database = await this.#open();
    const transaction = database.transaction(EVENT_STORE, "readwrite");
    const store = transaction.objectStore(EVENT_STORE);
    for (const event of events) {
      store.add({
        id: eventId(this.#namespace, sessionId, event.sequence),
        namespace: this.#namespace,
        sessionId,
        sequence: event.sequence,
        event,
      } satisfies StoredEvent);
    }
    await transactionComplete(transaction);
    this.#listeners.get(sessionId)?.forEach((listener) => listener(events));
    this.#allListeners.forEach((listener) => listener(sessionId, events));
  }

  async listSessionIds(): Promise<string[]> {
    const database = await this.#open();
    const transaction = database.transaction(EVENT_STORE, "readonly");
    const index = transaction.objectStore(EVENT_STORE).index("namespace");
    const records = await request<StoredEvent[]>(
      index.getAll(IDBKeyRange.only(this.#namespace)),
    );
    await transactionComplete(transaction);
    return [...new Set(records.map((record) => record.sessionId))].sort();
  }

  async getCloudAcknowledgement(sessionId: string): Promise<number> {
    const database = await this.#open();
    const transaction = database.transaction(CLOUD_ACK_STORE, "readonly");
    const value = await request<number | undefined>(
      transaction.objectStore(CLOUD_ACK_STORE).get(
        acknowledgementId(this.#namespace, sessionId),
      ),
    );
    await transactionComplete(transaction);
    return typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 0
      ? value
      : 0;
  }

  async setCloudAcknowledgement(
    sessionId: string,
    sequence: number,
  ): Promise<void> {
    if (!Number.isInteger(sequence) || sequence < 0) {
      throw new Error("Invalid cloud acknowledgement sequence.");
    }
    const database = await this.#open();
    const transaction = database.transaction(CLOUD_ACK_STORE, "readwrite");
    const store = transaction.objectStore(CLOUD_ACK_STORE);
    const id = acknowledgementId(this.#namespace, sessionId);
    const current = await request<number | undefined>(store.get(id));
    if (
      typeof current !== "number" ||
      !Number.isInteger(current) ||
      current < sequence
    ) {
      store.put(sequence, id);
    }
    await transactionComplete(transaction);
  }

  subscribe(
    sessionId: string,
    listener: (events: SessionEvent[]) => void,
  ): () => void {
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
    return () => this.#allListeners.delete(listener);
  }

  async describeLocation(sessionId: string): Promise<string> {
    return `indexeddb://${this.#databaseName}/${this.#namespace}/${sessionId}`;
  }

  #open(): Promise<IDBDatabase> {
    return openOrchaIndexedDb(this.#databaseName);
  }
}

export class BrowserIndexedDbSessionDataStore implements SessionDataStore {
  readonly #databaseName: string;
  readonly #namespace: string;
  readonly #cache = new Map<string, Map<string, unknown>>();
  readonly #queues = new Map<string, Promise<unknown>>();

  constructor(namespace: string, databaseName = "orchajs") {
    this.#namespace = namespace;
    this.#databaseName = databaseName;
  }

  async get(sessionId: string, key: string): Promise<unknown | undefined> {
    const validKey = assertValidSessionDataKey(key);
    const cached = this.#cache.get(sessionId);
    if (cached?.has(validKey)) {
      return cloneJsonValue(cached.get(validKey));
    }
    const database = await openOrchaIndexedDb(this.#databaseName);
    const transaction = database.transaction(SESSION_STORAGE_STORE, "readonly");
    const record = (await request(
      transaction
        .objectStore(SESSION_STORAGE_STORE)
        .get(storageRecordId(this.#namespace, sessionId, validKey)),
    )) as StoredSessionDataRecord | undefined;
    if (!record) {
      return undefined;
    }
    this.#putCache(sessionId, validKey, record.value);
    return cloneJsonValue(record.value);
  }

  async set(
    sessionId: string,
    key: string,
    value: unknown,
  ): Promise<SessionDataEntryMeta> {
    const validKey = assertValidSessionDataKey(key);
    return this.#enqueue(sessionId, async () => {
      const cloned = cloneJsonValue(value === undefined ? null : value);
      const sizeBytes = measureJsonBytes(cloned);
      const updatedAt = new Date().toISOString();
      const meta = buildEntryMeta(validKey, cloned, updatedAt, sizeBytes);
      const record: StoredSessionDataRecord = {
        id: storageRecordId(this.#namespace, sessionId, validKey),
        namespace: this.#namespace,
        sessionId,
        key: validKey,
        kind: meta.kind,
        sizeBytes: meta.sizeBytes,
        ...(meta.topLevelKeys ? { topLevelKeys: meta.topLevelKeys } : {}),
        ...(meta.itemCount !== undefined ? { itemCount: meta.itemCount } : {}),
        updatedAt: meta.updatedAt,
        value: cloned,
      };
      const database = await openOrchaIndexedDb(this.#databaseName);
      const transaction = database.transaction(
        SESSION_STORAGE_STORE,
        "readwrite",
      );
      transaction.objectStore(SESSION_STORAGE_STORE).put(record);
      await transactionComplete(transaction);
      this.#putCache(sessionId, validKey, cloned);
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
      const database = await openOrchaIndexedDb(this.#databaseName);
      const transaction = database.transaction(
        SESSION_STORAGE_STORE,
        "readwrite",
      );
      const store = transaction.objectStore(SESSION_STORAGE_STORE);
      const recordId = storageRecordId(this.#namespace, sessionId, validKey);
      const existing = (await request(store.get(recordId))) as
        | StoredSessionDataRecord
        | undefined;
      const updated = setPathValue(existing?.value, path, value);
      const cloned = cloneJsonValue(updated === undefined ? null : updated);
      const sizeBytes = measureJsonBytes(cloned);
      const updatedAt = new Date().toISOString();
      const meta = buildEntryMeta(validKey, cloned, updatedAt, sizeBytes);
      const record: StoredSessionDataRecord = {
        id: recordId,
        namespace: this.#namespace,
        sessionId,
        key: validKey,
        kind: meta.kind,
        sizeBytes: meta.sizeBytes,
        ...(meta.topLevelKeys ? { topLevelKeys: meta.topLevelKeys } : {}),
        ...(meta.itemCount !== undefined ? { itemCount: meta.itemCount } : {}),
        updatedAt: meta.updatedAt,
        value: cloned,
      };
      store.put(record);
      await transactionComplete(transaction);
      this.#putCache(sessionId, validKey, cloned);
      return { ...meta };
    });
  }

  async delete(sessionId: string, key: string): Promise<boolean> {
    const validKey = assertValidSessionDataKey(key);
    return this.#enqueue(sessionId, async () => {
      const bucket = this.#cache.get(sessionId);
      bucket?.delete(validKey);
      if (bucket && bucket.size === 0) {
        this.#cache.delete(sessionId);
      }
      const database = await openOrchaIndexedDb(this.#databaseName);
      const transaction = database.transaction(
        SESSION_STORAGE_STORE,
        "readwrite",
      );
      const store = transaction.objectStore(SESSION_STORAGE_STORE);
      const recordId = storageRecordId(this.#namespace, sessionId, validKey);
      const existing = await request(store.getKey(recordId));
      if (existing === undefined) {
        await transactionComplete(transaction);
        return false;
      }
      store.delete(recordId);
      await transactionComplete(transaction);
      return true;
    });
  }

  async list(sessionId: string): Promise<SessionDataEntryMeta[]> {
    const database = await openOrchaIndexedDb(this.#databaseName);
    const transaction = database.transaction(SESSION_STORAGE_STORE, "readonly");
    const index = transaction
      .objectStore(SESSION_STORAGE_STORE)
      .index("session");
    const records = (await request(
      index.getAll(IDBKeyRange.only([this.#namespace, sessionId])),
    )) as StoredSessionDataRecord[];
    return records
      .map((record) => ({
        key: record.key,
        kind: record.kind,
        sizeBytes: record.sizeBytes,
        ...(record.topLevelKeys ? { topLevelKeys: [...record.topLevelKeys] } : {}),
        ...(record.itemCount !== undefined ? { itemCount: record.itemCount } : {}),
        updatedAt: record.updatedAt,
      }))
      .sort(
        (left, right) =>
          left.updatedAt.localeCompare(right.updatedAt) ||
          left.key.localeCompare(right.key),
      );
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
    return this.#enqueue(sessionId, async () => {
      this.#cache.delete(sessionId);
      const database = await openOrchaIndexedDb(this.#databaseName);
      const transaction = database.transaction(
        SESSION_STORAGE_STORE,
        "readwrite",
      );
      const store = transaction.objectStore(SESSION_STORAGE_STORE);
      const index = store.index("session");
      const keys = await request(
        index.getAllKeys(IDBKeyRange.only([this.#namespace, sessionId])),
      );
      for (const recordKey of keys) {
        store.delete(recordKey);
      }
      await transactionComplete(transaction);
    });
  }

  #putCache(sessionId: string, key: string, value: unknown): void {
    let bucket = this.#cache.get(sessionId);
    if (!bucket) {
      bucket = new Map();
      this.#cache.set(sessionId, bucket);
    }
    bucket.set(key, value);
  }

  #enqueue<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(sessionId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    const tracked = next.finally(() => {
      if (this.#queues.get(sessionId) === tracked) {
        this.#queues.delete(sessionId);
      }
    });
    this.#queues.set(sessionId, tracked);
    return next;
  }
}

function openOrchaIndexedDb(databaseName: string): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    throw new Error("IndexedDB is unavailable in this runtime.");
  }
  return new Promise((resolve, reject) => {
    const openRequest = indexedDB.open(databaseName, DATABASE_VERSION);
    openRequest.onupgradeneeded = () => {
      const database = openRequest.result;
      let eventStore: IDBObjectStore;
      if (!database.objectStoreNames.contains(EVENT_STORE)) {
        eventStore = database.createObjectStore(EVENT_STORE, {
          keyPath: "id",
        });
        eventStore.createIndex("session", ["namespace", "sessionId"]);
        eventStore.createIndex("namespace", "namespace");
      } else {
        eventStore = openRequest.transaction!.objectStore(EVENT_STORE);
      }
      if (!eventStore.indexNames.contains(SESSION_SEQUENCE_INDEX)) {
        eventStore.createIndex(SESSION_SEQUENCE_INDEX, [
          "namespace",
          "sessionId",
          "sequence",
        ]);
      }
      if (!database.objectStoreNames.contains(CLOUD_ACK_STORE)) {
        database.createObjectStore(CLOUD_ACK_STORE);
      }
      if (!database.objectStoreNames.contains(SESSION_STORAGE_STORE)) {
        const storageStore = database.createObjectStore(SESSION_STORAGE_STORE, {
          keyPath: "id",
        });
        storageStore.createIndex("session", ["namespace", "sessionId"]);
      }
    };
    openRequest.onsuccess = () => resolve(openRequest.result);
    openRequest.onerror = () => reject(openRequest.error);
    openRequest.onblocked = () =>
      reject(new Error("Opening the Orcha IndexedDB database was blocked."));
  });
}

function storageRecordId(
  namespace: string,
  sessionId: string,
  key: string,
): string {
  return `${namespace}\u0000${sessionId}\u0000${key}`;
}

function acknowledgementId(namespace: string, sessionId: string): string {
  return `${namespace}\u0000${sessionId}`;
}

function eventId(
  namespace: string,
  sessionId: string,
  sequence: number,
): string {
  return `${namespace}\u0000${sessionId}\u0000${sequence
    .toString()
    .padStart(12, "0")}`;
}

function request<T>(value: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    value.onsuccess = () => resolve(value.result);
    value.onerror = () => reject(value.error);
  });
}

function transactionComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("IndexedDB transaction aborted."));
  });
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
