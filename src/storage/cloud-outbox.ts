import { resolveAmarsiaEndpoint } from "../amarsia/endpoint.js";
import { OrchaError } from "../errors.js";
import { splitStorageReference } from "./session-data-store.js";
import type {
  SessionDataEntryMeta,
  SessionDataPathResolution,
  SessionDataStore,
} from "./session-data-store.js";
import type {
  CloudStorageFlushOptions,
  SessionEvent,
  SessionStore,
  SessionStoreReadOptions,
  SessionStoreReference,
} from "../types.js";

export interface CloudSessionStoreOptions {
  local: SessionStore;
  key: string;
  endpoint?: string;
  agentName: string;
}

export interface CloudSessionDataStoreOptions {
  local: SessionDataStore;
  key: string;
  endpoint?: string;
  agentName: string;
}

interface RemoteEventPage {
  events: SessionEvent[];
  latestSequence: number;
}

const MAX_CONCURRENT_SESSIONS = 4;
const MAX_BATCH_EVENTS = 100;
const MAX_READ_EVENTS = 200;
const FETCH_TIMEOUT_MS = 30_000;
const RETRY_BASE_MS = 250;
const RETRY_MAX_MS = 30_000;
const RECOVERY_ATTEMPTS = 4;

class RemoteUnavailableError extends Error {}
class RemoteConflictError extends Error {}

async function drainCloudOutbox(options: {
  sessionId?: string;
  deadline: number;
  pending: ReadonlyMap<string, unknown>;
  running: ReadonlySet<string>;
  parked: Set<string>;
  retryTimers: Map<string, ReturnType<typeof setTimeout>>;
  schedule: () => void;
  waitForState: () => Promise<void>;
  lastError: () => Error | undefined;
}): Promise<void> {
  const { sessionId, pending, running, parked, retryTimers } = options;
  for (const [id, timer] of retryTimers) {
    if (sessionId !== undefined && sessionId !== id) continue;
    clearTimeout(timer);
    retryTimers.delete(id);
  }
  if (sessionId === undefined) parked.clear();
  else parked.delete(sessionId);

  options.schedule();
  while (true) {
    const queued = sessionId === undefined
      ? [...pending.keys()]
      : pending.has(sessionId) ? [sessionId] : [];
    const delivering = sessionId === undefined
      ? running.size > 0
      : running.has(sessionId);
    if (!delivering && queued.length === 0) return;
    if (
      Date.now() >= options.deadline ||
      (!delivering && queued.every((id) => parked.has(id) && !retryTimers.has(id)))
    ) {
      throw incompleteFlushError(queued.length, options.lastError());
    }
    await options.waitForState();
    options.schedule();
  }
}

/**
 * A durable local-first outbox. Local appends never wait for cloud I/O; the
 * persisted acknowledgement lets a new process recover unsent session tails.
 */
export class CloudSessionStore implements SessionStore {
  readonly #local: SessionStore;
  readonly #key: string;
  readonly #endpoint: string;
  readonly #agentName: string;
  readonly #refreshes = new Map<string, Promise<void>>();
  readonly #targets = new Map<string, number>();
  readonly #running = new Set<string>();
  readonly #tasks = new Map<string, Promise<void>>();
  readonly #parked = new Set<string>();
  readonly #attempts = new Map<string, number>();
  readonly #retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #memoryAcknowledgements = new Map<string, number>();
  readonly #stateWaiters = new Set<() => void>();
  readonly #fetchControllers = new Set<AbortController>();
  readonly #localMutations = new Map<string, Promise<void>>();
  readonly #recoveryFailures = new Set<string>();
  #lastError: Error | undefined;
  #recoveryDiscoveryFailed = false;
  #closing = false;
  #closed = false;
  #closePromise: Promise<void> | undefined;
  readonly #recovery: Promise<void>;

  constructor(options: CloudSessionStoreOptions) {
    if (!options.key.trim()) {
      throw storageError(
        'Storage strategy "cloud" requires a non-empty amarsia.key.',
      );
    }
    this.#local = options.local;
    this.#key = options.key;
    this.#endpoint = resolveAmarsiaEndpoint(options.endpoint);
    this.#agentName = options.agentName;
    this.#recovery = Promise.resolve()
      .then(() => this.#retryRecovery(() => this.#recover()))
      .catch((error: unknown) => {
        this.#recoveryDiscoveryFailed = true;
        this.#recordError(error);
      });
  }

  get cloudStoragePendingCount(): number {
    return this.#targets.size;
  }

  get cloudStorageLastError(): Error | undefined {
    return this.#lastError;
  }

  async read(
    sessionId: string,
    options: SessionStoreReadOptions = {},
  ): Promise<SessionEvent[]> {
    if (options.refresh) {
      await this.refreshCloudSession(sessionId);
      return this.#local.read(sessionId);
    }
    const local = await this.#local.read(sessionId);
    const sequence = lastSequence(local);
    if (local.length > 0 && sequence >= (options.minimumSequence ?? 0)) {
      return local;
    }
    if (local.length === 0 && options.minimumSequence === 0) return local;
    if (options.cache === false) {
      // Preserve an unacknowledged local tail rather than mixing divergent events.
      if (sequence > 0 && await this.#getAcknowledgement(sessionId) !== sequence) {
        return local;
      }
      const remote = await this.#readRemoteTail(sessionId, sequence);
      return [...local, ...remote.events];
    }
    await this.refreshCloudSession(sessionId);
    return this.#local.read(sessionId);
  }

  async append(sessionId: string, events: SessionEvent[]): Promise<void> {
    if (events.length === 0) return;
    if (this.#closing || this.#closed) {
      throw storageError("Cloud session storage is closing or closed.");
    }
    await this.#mutateLocal(sessionId, () =>
      this.#local.append(sessionId, events),
    );
    this.#queue(sessionId, lastSequence(events));
  }

  refreshCloudSession(sessionId: string): Promise<void> {
    let refresh = this.#refreshes.get(sessionId);
    if (!refresh) {
      refresh = this.#refreshSession(sessionId).finally(() => {
        this.#refreshes.delete(sessionId);
      });
      this.#refreshes.set(sessionId, refresh);
    }
    return refresh;
  }

  async #refreshSession(sessionId: string): Promise<void> {
    if (this.#closing || this.#closed) {
      throw storageError("Cloud session storage is closing or closed.");
    }
    const local = await this.#local.read(sessionId);
    if (local.length === 0) {
      const remote = await this.#readRemoteTail(sessionId, 0);
      if (this.#closing || this.#closed || remote.events.length === 0) return;
      await this.#mutateLocal(sessionId, async () => {
        if ((await this.#local.read(sessionId)).length > 0) return;
        await this.#local.append(sessionId, remote.events);
        await this.#setAcknowledgement(sessionId, remote.latestSequence);
      });
      return;
    }
    await this.#refreshWarmSession(sessionId, lastSequence(local));
  }

  async listSessionIds(): Promise<string[]> {
    return (await this.listSessionReferences()).map(({ sessionId }) => sessionId);
  }

  async listSessionReferences(): Promise<SessionStoreReference[]> {
    const sessions = new Map<string, SessionStoreReference>();
    const seenCursors = new Set<string>();
    const url = new URL(`${this.#endpoint}/v3/session-storage/sessions`);
    url.searchParams.set("agent_name", this.#agentName);
    url.searchParams.set("limit", "100");
    for (;;) {
      const body = await this.#request(url);
      if (!isRecord(body) || !Array.isArray(body.items)) {
        throw storageError("Amarsia returned an invalid session list.");
      }
      for (const item of body.items) {
        if (
          !isRecord(item) ||
          typeof item.session_id !== "string" ||
          !item.session_id ||
          typeof item.latest_sequence !== "number" ||
          !Number.isInteger(item.latest_sequence) ||
          item.latest_sequence < 0
        ) {
          throw storageError("Amarsia returned an invalid session reference.");
        }
        const sessionId = item.session_id;
        const latestSequence = Math.max(
          sessions.get(sessionId)?.latestSequence ?? 0,
          item.latest_sequence,
        );
        sessions.set(sessionId, { sessionId, latestSequence });
      }
      const cursor = body.next_cursor;
      if (cursor === undefined || cursor === null) break;
      if (typeof cursor !== "string" || !cursor || seenCursors.has(cursor)) {
        throw storageError("Amarsia returned an invalid session list cursor.");
      }
      seenCursors.add(cursor);
      url.searchParams.set("cursor", cursor);
    }
    for (const sessionId of await this.#local.listSessionIds()) {
      if (!sessions.has(sessionId)) sessions.set(sessionId, { sessionId });
    }
    return [...sessions.values()];
  }

  subscribe(
    sessionId: string,
    listener: (events: SessionEvent[]) => void,
  ): () => void {
    return this.#local.subscribe?.(sessionId, listener) ?? (() => {});
  }

  subscribeAll(
    listener: (sessionId: string, events: SessionEvent[]) => void,
  ): () => void {
    return this.#local.subscribeAll?.(listener) ?? (() => {});
  }

  async describeLocation(sessionId: string): Promise<string> {
    return (
      (await this.#local.describeLocation?.(sessionId)) ??
      `amarsia://${encodeURIComponent(this.#agentName)}/${sessionId}`
    );
  }

  async flushCloudStorage(
    options: CloudStorageFlushOptions = {},
  ): Promise<void> {
    if (this.#closed) throw storageError("Cloud session storage is closed.");
    const timeoutMs = Math.max(0, options.timeoutMs ?? 2_000);
    const deadline = Date.now() + timeoutMs;
    if (!(await this.#waitWithin(this.#recovery, deadline))) {
      throw incompleteFlushError(this.#targets.size, this.#lastError);
    }
    const recoveryFailed = () =>
      options.sessionId === undefined
        ? this.#recoveryDiscoveryFailed || this.#recoveryFailures.size > 0
        : this.#recoveryFailures.has(options.sessionId);
    if (recoveryFailed()) {
      let recovered = false;
      try {
        recovered = await this.#waitWithin(
          this.#retryRecovery(() => this.#recover()),
          deadline,
        );
      } catch (error) {
        this.#recoveryDiscoveryFailed = true;
        this.#recordError(error);
      }
      if (!recovered || recoveryFailed()) {
        throw incompleteFlushError(
          this.#targets.size + this.#recoveryFailures.size,
          this.#lastError,
        );
      }
    }
    await drainCloudOutbox({
      sessionId: options.sessionId,
      deadline,
      pending: this.#targets,
      running: this.#running,
      parked: this.#parked,
      retryTimers: this.#retryTimers,
      schedule: () => this.#schedule(),
      waitForState: () => this.#waitForState(deadline),
      lastError: () => this.#lastError,
    });
  }

  async closeCloudStorage(
    options: { timeoutMs?: number } = {},
  ): Promise<void> {
    if (this.#closed) return;
    if (this.#closePromise) return this.#closePromise;
    this.#closing = true;
    const close = this.#performClose(options);
    this.#closePromise = close;
    return close;
  }

  async #performClose(options: { timeoutMs?: number }): Promise<void> {
    let flushError: unknown;
    try {
      await this.#awaitLocalMutations();
      try {
        await this.#recover();
      } catch (error) {
        this.#recoveryDiscoveryFailed = true;
        this.#recordError(error);
      }
      await this.flushCloudStorage(options);
    } catch (error) {
      flushError = error;
    } finally {
      this.#closed = true;
      for (const timer of this.#retryTimers.values()) clearTimeout(timer);
      this.#retryTimers.clear();
      for (const controller of this.#fetchControllers) controller.abort();
      this.#signalState();
      await Promise.allSettled([
        ...this.#tasks.values(),
      ]);
    }
    if (flushError !== undefined) throw flushError;
  }

  async #awaitLocalMutations(): Promise<void> {
    while (this.#localMutations.size > 0) {
      await Promise.allSettled([...this.#localMutations.values()]);
    }
  }

  async #recover(): Promise<void> {
    const sessionIds = await this.#local.listSessionIds();
    this.#recoveryDiscoveryFailed = false;
    let cursor = 0;
    const workers = Array.from(
      { length: Math.min(MAX_CONCURRENT_SESSIONS, sessionIds.length) },
      async () => {
        while (cursor < sessionIds.length) {
          const sessionId = sessionIds[cursor++];
          try {
            await this.#retryRecovery(async () => {
              const acknowledged = await this.#getAcknowledgement(sessionId);
              let localSequence = acknowledged;
              for (;;) {
                const events = await this.#readLocalTail(
                  sessionId,
                  localSequence,
                  MAX_BATCH_EVENTS,
                );
                if (events.length === 0) break;
                localSequence = lastSequence(events);
              }
              if (localSequence > acknowledged) {
                this.#queue(sessionId, localSequence);
              }
            });
            this.#recoveryFailures.delete(sessionId);
          } catch (error) {
            this.#recoveryFailures.add(sessionId);
            this.#recordError(error);
          }
        }
      },
    );
    await Promise.all(workers);
  }

  #queue(sessionId: string, target: number): void {
    if (target <= 0 || this.#closed) return;
    this.#recoveryFailures.delete(sessionId);
    this.#parked.delete(sessionId);
    this.#attempts.delete(sessionId);
    this.#targets.set(
      sessionId,
      Math.max(target, this.#targets.get(sessionId) ?? 0),
    );
    this.#signalState();
    this.#schedule();
  }

  #schedule(): void {
    if (this.#closed) return;
    for (const sessionId of this.#targets.keys()) {
      if (this.#running.size >= MAX_CONCURRENT_SESSIONS) break;
      if (
        this.#running.has(sessionId) ||
        this.#parked.has(sessionId) ||
        this.#retryTimers.has(sessionId)
      ) {
        continue;
      }
      this.#running.add(sessionId);
      const task = this.#deliver(sessionId).finally(() => {
        this.#running.delete(sessionId);
        this.#tasks.delete(sessionId);
        this.#signalState();
        this.#schedule();
      });
      this.#tasks.set(sessionId, task);
    }
  }

  async #deliver(sessionId: string): Promise<void> {
    let attemptedTarget = 0;
    try {
      while (!this.#closed) {
        const target = this.#targets.get(sessionId);
        if (target === undefined) return;
        attemptedTarget = target;
        const acknowledged = await this.#getAcknowledgement(sessionId);
        const events = await this.#readLocalTail(
          sessionId,
          acknowledged,
          MAX_BATCH_EVENTS,
        );
        if (events.length === 0) {
          if ((this.#targets.get(sessionId) ?? 0) <= acknowledged) {
            this.#targets.delete(sessionId);
          } else {
            throw storageError(
              `Local session "${sessionId}" is missing events after sequence ${acknowledged}.`,
            );
          }
          return;
        }
        assertContiguous(events, acknowledged, sessionId);
        try {
          await this.#appendRemote(sessionId, acknowledged, events);
          await this.#setAcknowledgement(sessionId, lastSequence(events));
        } catch (error) {
          if (!(error instanceof RemoteConflictError)) throw error;
          await this.#reconcileConflict(sessionId, acknowledged);
        }
        this.#attempts.delete(sessionId);
        this.#lastError = undefined;
        const delivered = await this.#getAcknowledgement(sessionId);
        if ((this.#targets.get(sessionId) ?? 0) <= delivered) {
          this.#targets.delete(sessionId);
          this.#signalState();
          return;
        }
      }
    } catch (error) {
      this.#recordError(error);
      if (error instanceof RemoteUnavailableError) {
        this.#scheduleRetry(sessionId);
      } else if ((this.#targets.get(sessionId) ?? 0) <= attemptedTarget) {
        this.#parked.add(sessionId);
      }
      this.#signalState();
    }
  }

  async #reconcileConflict(
    sessionId: string,
    acknowledged: number,
  ): Promise<void> {
    const remote = await this.#readRemoteTail(sessionId, acknowledged);
    if (remote.latestSequence < acknowledged) {
      throw divergenceError(sessionId, remote.latestSequence + 1);
    }
    if (remote.events.length === 0) {
      throw storageError(
        `Cloud session "${sessionId}" returned no events for a conflicting append.`,
      );
    }

    await this.#mutateLocal(sessionId, async () => {
      const local = await this.#readLocalTail(
        sessionId,
        acknowledged,
        remote.events.length + 1,
      );
      const sharedLength = Math.min(local.length, remote.events.length);
      for (let index = 0; index < sharedLength; index += 1) {
        const localEvent = local[index];
        const remoteEvent = remote.events[index];
        if (!localEvent || !remoteEvent || !eventsEqual(localEvent, remoteEvent)) {
          throw divergenceError(
            sessionId,
            remoteEvent?.sequence ?? localEvent?.sequence ?? acknowledged + index + 1,
          );
        }
      }

      if (remote.events.length > local.length) {
        await this.#local.append(sessionId, remote.events.slice(local.length));
      }
      await this.#setAcknowledgement(sessionId, remote.latestSequence);
    });
  }

  #scheduleRetry(sessionId: string): void {
    if (
      this.#closed ||
      this.#parked.has(sessionId) ||
      this.#retryTimers.has(sessionId)
    ) {
      return;
    }
    const attempt = (this.#attempts.get(sessionId) ?? 0) + 1;
    this.#attempts.set(sessionId, attempt);
    const ceiling = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempt - 1));
    const delay = Math.floor(Math.random() * ceiling);
    const timer = setTimeout(() => {
      this.#retryTimers.delete(sessionId);
      this.#signalState();
      this.#schedule();
    }, delay);
    (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
    this.#retryTimers.set(sessionId, timer);
  }

  async #refreshWarmSession(
    sessionId: string,
    localSequence: number,
  ): Promise<void> {
    const acknowledged = await this.#getAcknowledgement(sessionId);
    if (
      acknowledged !== localSequence ||
      this.#closing ||
      this.#closed
    ) {
      return;
    }
    const remote = await this.#readRemoteTail(sessionId, localSequence);
    if (
      remote.events.length === 0 ||
      this.#closing ||
      this.#closed
    ) {
      return;
    }
    await this.#mutateLocal(sessionId, async () => {
      const appended = await this.#readLocalTail(sessionId, localSequence, 1);
      const currentAcknowledgement = await this.#getAcknowledgement(sessionId);
      if (appended.length > 0 || currentAcknowledgement !== localSequence) {
        return;
      }
      await this.#local.append(sessionId, remote.events);
      await this.#setAcknowledgement(sessionId, remote.latestSequence);
    });
  }

  async #readLocalTail(
    sessionId: string,
    afterSequence: number,
    limit: number,
  ): Promise<SessionEvent[]> {
    if (this.#local.readAfterSequence) {
      return this.#local.readAfterSequence(sessionId, afterSequence, limit);
    }
    return (await this.#local.read(sessionId))
      .filter((event) => event.sequence > afterSequence)
      .slice(0, limit);
  }

  async #mutateLocal(
    sessionId: string,
    operation: () => Promise<void>,
  ): Promise<void> {
    const previous = this.#localMutations.get(sessionId) ?? Promise.resolve();
    const mutation = previous.then(operation);
    this.#localMutations.set(sessionId, mutation);
    try {
      await mutation;
    } finally {
      if (this.#localMutations.get(sessionId) === mutation) {
        this.#localMutations.delete(sessionId);
      }
    }
  }

  async #retryRecovery(operation: () => Promise<void>): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt < RECOVERY_ATTEMPTS; attempt += 1) {
      try {
        await operation();
        return;
      } catch (error) {
        lastError = error;
        if (attempt + 1 < RECOVERY_ATTEMPTS) {
          const ceiling = RETRY_BASE_MS * 2 ** attempt;
          await delay(Math.floor(Math.random() * ceiling));
        }
      }
    }
    throw lastError;
  }

  async #getAcknowledgement(sessionId: string): Promise<number> {
    return (
      (await this.#local.getCloudAcknowledgement?.(sessionId)) ??
      this.#memoryAcknowledgements.get(sessionId) ??
      0
    );
  }

  async #setAcknowledgement(
    sessionId: string,
    sequence: number,
  ): Promise<void> {
    if (this.#local.setCloudAcknowledgement) {
      await this.#local.setCloudAcknowledgement(sessionId, sequence);
    } else {
      this.#memoryAcknowledgements.set(
        sessionId,
        Math.max(sequence, this.#memoryAcknowledgements.get(sessionId) ?? 0),
      );
    }
  }

  async #readRemoteTail(
    sessionId: string,
    afterSequence: number,
  ): Promise<RemoteEventPage> {
    const first = await this.#readRemoteEvents(sessionId, afterSequence);
    const events = [...first.events];
    let receivedThrough = events.at(-1)?.sequence ?? afterSequence;
    while (receivedThrough < first.latestSequence) {
      const next = await this.#readRemoteEvents(sessionId, receivedThrough);
      if (next.latestSequence < receivedThrough || next.events.length === 0) {
        throw storageError(`Cloud session "${sessionId}" returned an incomplete remote tail.`);
      }
      events.push(...next.events);
      receivedThrough = events.at(-1)?.sequence ?? receivedThrough;
    }
    return { events, latestSequence: Math.max(first.latestSequence, receivedThrough) };
  }

  async #readRemoteEvents(
    sessionId: string,
    afterSequence: number,
  ): Promise<RemoteEventPage> {
    const url = new URL(
      `${this.#endpoint}/v3/session-storage/sessions/${encodeURIComponent(sessionId)}/events`,
    );
    url.searchParams.set("agent_name", this.#agentName);
    url.searchParams.set("after_sequence", String(afterSequence));
    url.searchParams.set("limit", String(MAX_READ_EVENTS));
    const body = await this.#request(url);
    if (
      !isRecord(body) ||
      !Array.isArray(body.events) ||
      !Number.isInteger(body.latest_sequence) ||
      (body.latest_sequence as number) < 0
    ) {
      throw storageError("Amarsia returned an invalid session event response.");
    }
    const events = body.events.map((event) => validateEvent(event, sessionId));
    let expected = afterSequence + 1;
    for (const event of events) {
      if (event.sequence !== expected) throw divergenceError(sessionId, expected);
      expected += 1;
    }
    if (events.length > MAX_READ_EVENTS) {
      throw storageError("Amarsia returned an oversized session event page.");
    }
    if (lastSequence(events) > (body.latest_sequence as number)) {
      throw storageError("Amarsia returned an invalid latest session sequence.");
    }
    return { events, latestSequence: body.latest_sequence as number };
  }

  async #appendRemote(
    sessionId: string,
    expectedSequence: number,
    events: SessionEvent[],
  ): Promise<void> {
    if (events.length === 0 || events.length > MAX_BATCH_EVENTS) {
      throw storageError(
        `Cloud session upload batches must contain 1-${MAX_BATCH_EVENTS} events.`,
      );
    }
    const url = new URL(
      `${this.#endpoint}/v3/session-storage/sessions/${encodeURIComponent(sessionId)}/events`,
    );
    const response = await this.#fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-amarsia-project-key": this.#key,
      },
      body: JSON.stringify({
        agent_name: this.#agentName,
        expected_sequence: expectedSequence,
        events,
      }),
    });
    await assertSuccessfulResponse(response);
  }

  async #request(url: URL): Promise<unknown> {
    const response = await this.#fetch(url, {
      headers: { "x-amarsia-project-key": this.#key },
    });
    await assertSuccessfulResponse(response);
    try {
      return await response.json();
    } catch (error) {
      throw storageError("Amarsia returned invalid session storage JSON.", undefined, error);
    }
  }

  async #fetch(input: URL, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    this.#fetchControllers.add(controller);
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      return await fetch(input, { ...init, signal: controller.signal });
    } catch (error) {
      throw new RemoteUnavailableError(
        `Amarsia session storage is unavailable: ${String(error)}`,
      );
    } finally {
      clearTimeout(timer);
      this.#fetchControllers.delete(controller);
    }
  }

  #recordError(error: unknown): void {
    this.#lastError =
      error instanceof Error ? error : new Error(String(error));
    this.#signalState();
  }

  #signalState(): void {
    for (const resolve of this.#stateWaiters) resolve();
    this.#stateWaiters.clear();
  }

  async #waitForState(deadline: number): Promise<void> {
    const remaining = Math.max(0, deadline - Date.now());
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.#stateWaiters.delete(done);
        resolve();
      }, remaining);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      this.#stateWaiters.add(done);
    });
  }

  async #waitWithin(
    operation: Promise<void>,
    deadline: number,
  ): Promise<boolean> {
    const remaining = Math.max(0, deadline - Date.now());
    return Promise.race([
      operation.then(() => true),
      new Promise<false>((resolve) =>
        setTimeout(() => resolve(false), remaining),
      ),
    ]);
  }
}

function validateEvent(event: unknown, sessionId: string): SessionEvent {
  if (
    !isRecord(event) ||
    !Number.isInteger(event.sequence) ||
    typeof event.type !== "string" ||
    typeof event.timestamp !== "string" ||
    !isRecord(event.data)
  ) {
    throw storageError(`Amarsia returned an invalid event for session "${sessionId}".`);
  }
  return event as unknown as SessionEvent;
}

function lastSequence(events: SessionEvent[]): number {
  return events.at(-1)?.sequence ?? 0;
}

function assertContiguous(
  events: SessionEvent[],
  afterSequence: number,
  sessionId: string,
): void {
  let expected = afterSequence + 1;
  for (const event of events) {
    if (event.sequence !== expected) {
      throw storageError(
        `Local session "${sessionId}" is missing event sequence ${expected}.`,
      );
    }
    expected += 1;
  }
}

function eventsEqual(
  left: SessionEvent | undefined,
  right: SessionEvent | undefined,
): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortJson(value[key])]),
    );
  }
  return value;
}

function divergenceError(sessionId: string, sequence: number): OrchaError {
  return new OrchaError(
    "storage_error",
    `Cloud session "${sessionId}" diverged at sequence ${sequence}; local events were preserved and remote events were not overwritten.`,
    { details: { sessionId, sequence, conflict: "immutable_prefix" } },
  );
}

async function assertSuccessfulResponse(response: Response): Promise<void> {
  if (response.ok) return;
  if (response.status === 409) throw new RemoteConflictError();
  if (
    response.status === 408 ||
    response.status === 429 ||
    response.status >= 500
  ) {
    throw new RemoteUnavailableError(
      `Amarsia session storage is temporarily unavailable (HTTP ${response.status}).`,
    );
  }
  const serverMessage = await readSafeServerMessage(response);
  throw storageError(
    `Amarsia session storage request failed with HTTP ${response.status}${
      serverMessage ? `: ${serverMessage}` : "."
    }`,
    { status: response.status },
  );
}

async function readSafeServerMessage(
  response: Response,
): Promise<string | undefined> {
  try {
    const body = await response.json();
    const value =
      isRecord(body) && isRecord(body.error)
        ? body.error.message
        : isRecord(body)
          ? body.message
          : undefined;
    if (typeof value !== "string") return undefined;
    const sanitized = value
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return sanitized ? sanitized.slice(0, 500) : undefined;
  } catch {
    return undefined;
  }
}

function storageError(
  message: string,
  details?: Record<string, unknown>,
  cause?: unknown,
): OrchaError {
  return new OrchaError("storage_error", message, {
    ...(details ? { details } : {}),
    ...(cause === undefined ? {} : { cause }),
  });
}

function incompleteFlushError(
  pendingCount: number,
  cause: Error | undefined,
): OrchaError {
  return storageError(
    `Cloud storage flush incomplete; ${pendingCount} session(s) remain pending.${cause?.message ? ` Last error: ${cause.message}` : ""}`,
    { pendingCount },
    cause,
  );
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface PendingDataMutation {
  key: string;
  deleted: boolean;
  value?: unknown;
}

interface PendingSessionDataBatch {
  clear: boolean;
  entries: Map<string, PendingDataMutation>;
}

/**
 * A durable local-first outbox for `SessionDataStore` (`session://` entries).
 * Local reads/writes never block on network I/O; mutations are batched per
 * session and synced asynchronously to Amarsia Cloud, while cold sessions
 * hydrate transparently from `/v3/session-storage/sessions/:id/data`.
 */
export class CloudSessionDataStore implements SessionDataStore {
  readonly #local: SessionDataStore;
  readonly #key: string;
  readonly #endpoint: string;
  readonly #agentName: string;
  readonly #pending = new Map<string, PendingSessionDataBatch>();
  readonly #running = new Set<string>();
  readonly #parked = new Set<string>();
  readonly #attempts = new Map<string, number>();
  readonly #retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #hydratedSessions = new Set<string>();
  readonly #hydratingSessions = new Map<string, Promise<void>>();
  readonly #stateWaiters = new Set<() => void>();
  readonly #fetchControllers = new Set<AbortController>();
  #lastError: Error | undefined;
  #closing = false;
  #closed = false;
  #closePromise: Promise<void> | undefined;

  constructor(options: CloudSessionDataStoreOptions) {
    if (!options.key.trim()) {
      throw storageError(
        'Storage strategy "cloud" requires a non-empty amarsia.key.',
      );
    }
    this.#local = options.local;
    this.#key = options.key;
    this.#endpoint = resolveAmarsiaEndpoint(options.endpoint);
    this.#agentName = options.agentName;
  }

  get cloudStoragePendingCount(): number {
    return this.#pending.size;
  }

  get cloudStorageLastError(): Error | undefined {
    return this.#lastError;
  }

  async get(sessionId: string, key: string): Promise<unknown | undefined> {
    const localValue = await this.#local.get(sessionId, key);
    if (localValue !== undefined) {
      return localValue;
    }
    const batch = this.#pending.get(sessionId);
    if (batch?.clear || batch?.entries.get(key)?.deleted) {
      return undefined;
    }
    await this.#hydrateFromRemoteIfNeeded(sessionId);
    return this.#local.get(sessionId, key);
  }

  async set(
    sessionId: string,
    key: string,
    value: unknown,
  ): Promise<SessionDataEntryMeta> {
    if (this.#closing || this.#closed) {
      throw storageError("Cloud session data storage is closing or closed.");
    }
    const meta = await this.#local.set(sessionId, key, value);
    this.#hydratedSessions.add(sessionId);
    this.#queueMutation(sessionId, { key: meta.key, deleted: false, value });
    return meta;
  }

  async patch(
    sessionId: string,
    key: string,
    path: string,
    value: unknown,
  ): Promise<SessionDataEntryMeta> {
    if (this.#closing || this.#closed) {
      throw storageError("Cloud session data storage is closing or closed.");
    }
    if ((await this.#local.get(sessionId, key)) === undefined) {
      await this.#hydrateFromRemoteIfNeeded(sessionId);
    }
    const meta = await this.#local.patch(sessionId, key, path, value);
    const fullValue = await this.#local.get(sessionId, meta.key);
    this.#hydratedSessions.add(sessionId);
    this.#queueMutation(sessionId, {
      key: meta.key,
      deleted: false,
      value: fullValue,
    });
    return meta;
  }

  async delete(sessionId: string, key: string): Promise<boolean> {
    if (this.#closing || this.#closed) {
      throw storageError("Cloud session data storage is closing or closed.");
    }
    const removed = await this.#local.delete(sessionId, key);
    this.#queueMutation(sessionId, { key: key.trim(), deleted: true });
    return removed;
  }

  async list(sessionId: string): Promise<SessionDataEntryMeta[]> {
    const localEntries = await this.#local.list(sessionId);
    if (localEntries.length === 0 && !this.#pending.get(sessionId)?.clear) {
      await this.#hydrateFromRemoteIfNeeded(sessionId);
      return this.#local.list(sessionId);
    }
    return localEntries;
  }

  async resolvePath(
    sessionId: string,
    refPath: string,
  ): Promise<SessionDataPathResolution> {
    const first = await this.#local.resolvePath(sessionId, refPath);
    if (first.found) {
      return first;
    }
    const { key } = splitStorageReference(refPath);
    const batch = this.#pending.get(sessionId);
    if (batch?.clear || batch?.entries.get(key)?.deleted) {
      return first;
    }
    await this.#hydrateFromRemoteIfNeeded(sessionId);
    return this.#local.resolvePath(sessionId, refPath);
  }

  async clear(sessionId: string): Promise<void> {
    if (this.#closing || this.#closed) {
      throw storageError("Cloud session data storage is closing or closed.");
    }
    await this.#local.clear(sessionId);
    this.#hydratedSessions.add(sessionId);
    this.#pending.set(sessionId, { clear: true, entries: new Map() });
    this.#parked.delete(sessionId);
    this.#schedule();
  }

  async refreshCloudSessionData(sessionId: string): Promise<void> {
    if (this.#closing || this.#closed) return;
    await this.#pullRemoteSessionData(sessionId);
  }

  async flushCloudStorage(
    options: CloudStorageFlushOptions = {},
  ): Promise<void> {
    if (this.#closed) {
      throw storageError("Cloud session data storage is closed.");
    }
    const timeoutMs = Math.max(0, options.timeoutMs ?? 2_000);
    const deadline = Date.now() + timeoutMs;
    await drainCloudOutbox({
      sessionId: options.sessionId,
      deadline,
      pending: this.#pending,
      running: this.#running,
      parked: this.#parked,
      retryTimers: this.#retryTimers,
      schedule: () => this.#schedule(),
      waitForState: () => this.#waitForState(deadline),
      lastError: () => this.#lastError,
    });
  }

  async closeCloudStorage(
    options: { timeoutMs?: number } = {},
  ): Promise<void> {
    if (this.#closed) return;
    if (this.#closePromise) return this.#closePromise;
    this.#closing = true;
    const close = (async () => {
      let flushError: unknown;
      try {
        await this.flushCloudStorage(options);
      } catch (error) {
        flushError = error;
      } finally {
        this.#closed = true;
        this.#retryTimers.forEach((timer) => clearTimeout(timer));
        this.#retryTimers.clear();
        this.#fetchControllers.forEach((controller) => controller.abort());
        this.#fetchControllers.clear();
        this.#signalState();
      }
      if (flushError) throw flushError;
    })();
    this.#closePromise = close;
    return close;
  }

  #queueMutation(sessionId: string, mutation: PendingDataMutation): void {
    let batch = this.#pending.get(sessionId);
    if (!batch) {
      batch = { clear: false, entries: new Map() };
      this.#pending.set(sessionId, batch);
    }
    batch.entries.set(mutation.key, mutation);
    this.#parked.delete(sessionId);
    const timer = this.#retryTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.#retryTimers.delete(sessionId);
    }
    this.#schedule();
  }

  #schedule(): void {
    if (this.#closed) return;
    for (const sessionId of this.#pending.keys()) {
      if (this.#running.size >= MAX_CONCURRENT_SESSIONS) return;
      if (
        this.#running.has(sessionId) ||
        this.#parked.has(sessionId) ||
        this.#retryTimers.has(sessionId)
      ) {
        continue;
      }
      this.#running.add(sessionId);
      void this.#deliver(sessionId).finally(() => {
        this.#running.delete(sessionId);
        this.#signalState();
        this.#schedule();
      });
    }
  }

  async #deliver(sessionId: string): Promise<void> {
    try {
      while (!this.#closed) {
        const current = this.#pending.get(sessionId);
        if (!current) return;
        const snapshotClear = current.clear;
        const snapshotEntries = [...current.entries.values()];
        this.#pending.delete(sessionId);
        try {
          await this.#syncRemote(sessionId, snapshotClear, snapshotEntries);
        } catch (error) {
          this.#restoreFailedSnapshot(sessionId, snapshotClear, snapshotEntries);
          throw error;
        }
        this.#attempts.delete(sessionId);
        this.#lastError = undefined;
        if (!this.#pending.has(sessionId)) {
          this.#signalState();
          return;
        }
      }
    } catch (error) {
      this.#recordError(error);
      if (error instanceof RemoteUnavailableError) {
        this.#scheduleRetry(sessionId);
      } else {
        this.#parked.add(sessionId);
      }
      this.#signalState();
    }
  }

  #restoreFailedSnapshot(
    sessionId: string,
    snapshotClear: boolean,
    snapshotEntries: PendingDataMutation[],
  ): void {
    const newer = this.#pending.get(sessionId);
    if (newer?.clear) {
      return;
    }
    const merged = new Map<string, PendingDataMutation>();
    for (const item of snapshotEntries) {
      merged.set(item.key, item);
    }
    if (newer) {
      for (const [key, item] of newer.entries) {
        merged.set(key, item);
      }
    }
    this.#pending.set(sessionId, {
      clear: snapshotClear,
      entries: merged,
    });
  }

  async #hydrateFromRemoteIfNeeded(sessionId: string): Promise<void> {
    if (this.#hydratedSessions.has(sessionId) || this.#closed) {
      return;
    }
    const existing = this.#hydratingSessions.get(sessionId);
    if (existing) {
      await existing;
      return;
    }
    const task = this.#pullRemoteSessionData(sessionId)
      .catch((error: unknown) => {
        this.#recordError(error);
      })
      .finally(() => {
        this.#hydratingSessions.delete(sessionId);
      });
    this.#hydratingSessions.set(sessionId, task);
    await task;
  }

  async #pullRemoteSessionData(sessionId: string): Promise<void> {
    const url = new URL(
      `${this.#endpoint}/v3/session-storage/sessions/${encodeURIComponent(sessionId)}/data`,
    );
    url.searchParams.set("agent_name", this.#agentName);
    const response = await this.#fetch(url, {
      headers: { "x-amarsia-project-key": this.#key },
    });
    await assertSuccessfulResponse(response);
    const body = await response.json();
    if (!isRecord(body) || !Array.isArray(body.entries)) {
      throw storageError("Amarsia returned an invalid session data response.");
    }
    const pendingBatch = this.#pending.get(sessionId);
    for (const entry of body.entries) {
      if (!isRecord(entry) || typeof entry.key !== "string") continue;
      if (pendingBatch?.clear || pendingBatch?.entries.has(entry.key)) {
        continue;
      }
      if ((await this.#local.get(sessionId, entry.key)) === undefined) {
        await this.#local.set(sessionId, entry.key, entry.value);
      }
    }
    this.#hydratedSessions.add(sessionId);
  }

  async #syncRemote(
    sessionId: string,
    clear: boolean,
    entries: PendingDataMutation[],
  ): Promise<void> {
    if (!clear && entries.length === 0) return;
    const url = new URL(
      `${this.#endpoint}/v3/session-storage/sessions/${encodeURIComponent(sessionId)}/data`,
    );
    const response = await this.#fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-amarsia-project-key": this.#key,
      },
      body: JSON.stringify({
        agent_name: this.#agentName,
        clear,
        entries: entries.map((item) => ({
          key: item.key,
          deleted: item.deleted,
          ...(item.deleted ? {} : { value: item.value ?? null }),
        })),
      }),
    });
    await assertSuccessfulResponse(response);
  }

  #scheduleRetry(sessionId: string): void {
    if (
      this.#closed ||
      this.#parked.has(sessionId) ||
      this.#retryTimers.has(sessionId)
    ) {
      return;
    }
    const attempt = (this.#attempts.get(sessionId) ?? 0) + 1;
    this.#attempts.set(sessionId, attempt);
    const ceiling = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempt - 1));
    const delayMs = Math.floor(Math.random() * ceiling);
    const timer = setTimeout(() => {
      this.#retryTimers.delete(sessionId);
      this.#signalState();
      this.#schedule();
    }, delayMs);
    (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
    this.#retryTimers.set(sessionId, timer);
  }

  async #fetch(input: URL, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    this.#fetchControllers.add(controller);
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      return await fetch(input, { ...init, signal: controller.signal });
    } catch (error) {
      throw new RemoteUnavailableError(
        `Amarsia session data storage is unavailable: ${String(error)}`,
      );
    } finally {
      clearTimeout(timer);
      this.#fetchControllers.delete(controller);
    }
  }

  #recordError(error: unknown): void {
    this.#lastError =
      error instanceof Error ? error : new Error(String(error));
    this.#signalState();
  }

  #signalState(): void {
    for (const resolve of this.#stateWaiters) resolve();
    this.#stateWaiters.clear();
  }

  async #waitForState(deadline: number): Promise<void> {
    const remaining = Math.max(0, deadline - Date.now());
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.#stateWaiters.delete(done);
        resolve();
      }, remaining);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      this.#stateWaiters.add(done);
    });
  }
}
