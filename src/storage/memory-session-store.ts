import type {
  SessionEvent,
  SessionStore,
  SessionStoreReference,
} from "../types.js";

/**
 * Session history for runtimes with no durable local storage, such as the
 * Next.js edge runtime. History lasts for the life of the process.
 */
export class MemorySessionStore implements SessionStore {
  readonly #namespace: string;
  readonly #sessions = new Map<string, SessionEvent[]>();
  readonly #acknowledgements = new Map<string, number>();
  readonly #listeners = new Map<
    string,
    Set<(events: SessionEvent[]) => void>
  >();
  readonly #allListeners = new Set<
    (sessionId: string, events: SessionEvent[]) => void
  >();

  constructor(namespace: string) {
    this.#namespace = namespace;
  }

  async read(sessionId: string): Promise<SessionEvent[]> {
    return [...(this.#sessions.get(sessionId) ?? [])];
  }

  async readAfterSequence(
    sessionId: string,
    afterSequence: number,
    limit: number,
  ): Promise<SessionEvent[]> {
    if (
      !Number.isInteger(afterSequence) ||
      afterSequence < 0 ||
      !Number.isInteger(limit) ||
      limit <= 0
    ) {
      throw new Error("Invalid session event tail range.");
    }
    return (this.#sessions.get(sessionId) ?? [])
      .filter((event) => event.sequence > afterSequence)
      .slice(0, limit);
  }

  async append(sessionId: string, events: SessionEvent[]): Promise<void> {
    if (events.length === 0) {
      return;
    }
    const stored = this.#sessions.get(sessionId) ?? [];
    const sequences = new Set(stored.map((event) => event.sequence));
    for (const event of events) {
      if (sequences.has(event.sequence)) {
        throw new Error(
          `Session "${sessionId}" already has event ${event.sequence}.`,
        );
      }
      sequences.add(event.sequence);
    }
    stored.push(...events);
    stored.sort((left, right) => left.sequence - right.sequence);
    this.#sessions.set(sessionId, stored);
    this.#listeners.get(sessionId)?.forEach((listener) => listener(events));
    this.#allListeners.forEach((listener) => listener(sessionId, events));
  }

  async listSessionIds(): Promise<string[]> {
    return [...this.#sessions.keys()].sort();
  }

  async listSessionReferences(): Promise<SessionStoreReference[]> {
    return [...this.#sessions.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([sessionId, events]) => ({
        sessionId,
        latestSequence: events.at(-1)?.sequence,
      }));
  }

  async getCloudAcknowledgement(sessionId: string): Promise<number> {
    return this.#acknowledgements.get(sessionId) ?? 0;
  }

  async setCloudAcknowledgement(
    sessionId: string,
    sequence: number,
  ): Promise<void> {
    if (!Number.isInteger(sequence) || sequence < 0) {
      throw new Error("Invalid cloud acknowledgement sequence.");
    }
    const current = this.#acknowledgements.get(sessionId) ?? 0;
    if (current < sequence) {
      this.#acknowledgements.set(sessionId, sequence);
    }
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
    return `memory://${this.#namespace}/${sessionId}`;
  }
}

const stores = new Map<string, MemorySessionStore>();

/** One store per agent, so every caller in this process sees the same history. */
export function sharedMemorySessionStore(namespace: string): MemorySessionStore {
  const existing = stores.get(namespace);
  if (existing) {
    return existing;
  }
  const store = new MemorySessionStore(namespace);
  stores.set(namespace, store);
  return store;
}
