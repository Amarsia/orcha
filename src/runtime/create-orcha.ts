import { RuntimeAgent } from "./agent.js";
import {
  AmarsiaTelemetryClient,
  withRunTelemetry,
} from "../amarsia/analytics.js";
import type { RunTelemetryClient } from "../amarsia/analytics.js";
import type { ProviderResponseGenerator } from "../providers/types.js";
import { isRegistryCompilationActive } from "./compiler-hook.js";
import { setOrchaRuntimeContext } from "./context.js";
import { createInferenceGenerator } from "./optional-features.js";
import {
  CompositeRunTelemetryClient,
  resolveOpenTelemetryClient,
} from "../telemetry/open-telemetry.js";
import type { RuntimePlatform } from "./platform.js";
import { MemorySessionDataStore } from "../storage/session-data-store.js";
import type { SessionDataStore } from "../storage/session-data-store.js";
import type {
  AgentRuntime,
  CompiledAgentManifest,
  CompiledBundle,
  OrchaInitConfiguration,
  ProjectConfiguration,
  ProviderConfiguration,
  ProviderName,
  ResolvedProviderConfigurations,
  SessionStore,
} from "../types.js";

export interface Orcha {
  init(configuration: OrchaInitConfiguration): OrchaClient;
  isInitialized(): boolean;
  /** Number of sessions whose local tail is waiting for cloud acknowledgement. */
  readonly cloudStoragePendingCount: number;
  /** Most recent background cloud storage error, if any. */
  readonly cloudStorageLastError: Error | undefined;
  /** Waits for cloud outboxes to drain, up to the supplied timeout. */
  flushCloudStorage(
    options?: number | { timeoutMs?: number },
  ): Promise<void>;
  /**
   * Closes background runtime resources and makes a best-effort backup flush.
   * Use flushCloudStorage() first when remote delivery must be enforced.
   */
  close(options?: { timeoutMs?: number }): Promise<void>;
  /** Flushes queued Amarsia telemetry without blocking normal agent runs. */
  flushTelemetry(options?: { timeoutMs?: number }): Promise<void>;
  /** @internal Used by the development compiler. */
  getCompiledBundle(): CompiledBundle;
  /** @internal Used to omit direct providers from inferred builds. */
  isInferenceEnabled(): boolean;
  /** @internal Used to include cloud storage only when selected. */
  isCloudStorageEnabled(): boolean;
  /** @internal Used to ensure SQLite runtime dependencies when selected. */
  isSqliteStorageEnabled(): boolean;
}

export type OrchaClient = Orcha & Record<string, AgentRuntime>;
export type BundleResolver = (
  configuration: OrchaInitConfiguration,
) => CompiledBundle;

interface InitFingerprint {
  signature: string;
  customStore: unknown;
  otelRedact: unknown;
  explicitBundle: CompiledBundle | undefined;
}

class OrchaRuntimeCore implements Orcha {
  #agents = new Map<string, AgentRuntime>();
  #bundle: CompiledBundle | undefined;
  #bundleSignature: string | undefined;
  #initFingerprint: InitFingerprint | undefined;
  #buildTimeOnly = false;
  #inferenceEnabled = false;
  #cloudStorageEnabled = false;
  #sqliteStorageEnabled = false;
  #client: OrchaClient | undefined;
  #telemetry: RunTelemetryClient | undefined;
  #stores = new Set<SessionStore>();
  #dataStores = new Set<SessionDataStore>();
  #closing: Promise<void> | undefined;
  readonly #draining = new Set<Promise<void>>();
  readonly #activeSessions = new Set<string>();
  readonly #sessionControls = new Map<
    string,
    {
      pauseRequested: boolean;
      controller: AbortController;
    }
  >();
  readonly #resolveBundle: BundleResolver;
  readonly #generateProviderResponse: ProviderResponseGenerator;
  readonly #platform: RuntimePlatform;

  constructor(
    resolveBundle: BundleResolver,
    generateProviderResponse: ProviderResponseGenerator,
    platform: RuntimePlatform,
  ) {
    this.#resolveBundle = resolveBundle;
    this.#generateProviderResponse = generateProviderResponse;
    this.#platform = platform;
  }

  attachClient(client: OrchaClient): void {
    this.#client = client;
  }

  init(configuration: OrchaInitConfiguration): OrchaClient {
    if (this.#closing) {
      throw new Error(
        "Orcha is currently closing. Await orcha.close() before initializing it again.",
      );
    }

    const projectRoot = this.#platform.projectRoot(configuration);
    const inferenceEnabled = configuration.amarsia?.inference === true;
    const isBuildTimeEvaluation =
      isRegistryCompilationActive() ||
      (typeof process !== "undefined" &&
        process.env?.NEXT_PHASE === "phase-production-build");
    const nextFingerprint = createInitFingerprint(projectRoot, configuration);
    const sameConfiguration = fingerprintsEqual(
      this.#initFingerprint,
      nextFingerprint,
    );

    // Fast path for repeated top-level orcha.init() evaluations (for example
    // across Next.js App Router route chunks during `next build` or production).
    if (
      this.#bundle &&
      sameConfiguration &&
      (isBuildTimeEvaluation
        ? this.#buildTimeOnly
        : !this.#buildTimeOnly && isStaticPrecompiledEnvironment(configuration))
    ) {
      return this.#client as OrchaClient;
    }

    const bundle = configuration.bundle ?? this.#resolveBundle(configuration);
    const nextBundleSignature = JSON.stringify(bundle);

    if (isBuildTimeEvaluation) {
      this.#bundle = bundle;
      this.#bundleSignature = nextBundleSignature;
      this.#initFingerprint = nextFingerprint;
      this.#buildTimeOnly = true;
      this.#inferenceEnabled = inferenceEnabled;
      this.#cloudStorageEnabled =
        configuration.storage?.strategy === "cloud";
      this.#sqliteStorageEnabled =
        configuration.storage?.strategy === "sqlite";
      return this.#client as OrchaClient;
    }

    // In development, re-evaluating orcha/index.ts from another route chunk
    // with identical configuration and unchanged compiled agents reuses the
    // existing initialized runtime without disturbing active stores or MCP pools.
    if (
      this.#bundle &&
      !this.#buildTimeOnly &&
      sameConfiguration &&
      this.#bundleSignature === nextBundleSignature
    ) {
      return this.#client as OrchaClient;
    }

    if (inferenceEnabled && !configuration.amarsia?.key.trim()) {
      throw new Error(
        "Amarsia inference requires a non-empty amarsia.key.",
      );
    }
    if (configuration.amarsia?.key && this.#platform.syncProject) {
      this.#platform.syncProject({
        configuration,
        bundle,
        projectRoot,
      });
    }
    const runtimeConfiguration: ProjectConfiguration = {
      providers: Object.fromEntries(
        Object.entries(configuration.providers ?? {}).map(([name, provider]) => [
          name,
          typeof provider === "string" ? { apiKey: provider } : provider,
        ]),
      ) as ResolvedProviderConfigurations,
      actions: {
        ...configuration.actions,
        runtime: configuration.actions?.runtime ?? "native",
      },
      mcp: configuration.mcp,
      storage: configuration.storage,
      ...(configuration.context ? { context: configuration.context } : {}),
    };
    if (inferenceEnabled) {
      for (const provider of compiledProviderNames(bundle)) {
        const providers =
          runtimeConfiguration.providers as Record<
            ProviderName,
            ProviderConfiguration | undefined
          >;
        providers[provider] ??= { apiKey: "" };
      }
    }
    const inferenceGenerator = inferenceEnabled
      ? createInferenceGenerator(configuration.amarsia!)
      : undefined;
    const generateProviderResponse: ProviderResponseGenerator =
      inferenceGenerator ?? this.#generateProviderResponse;
    if (
      bundle.actionRuntime &&
      runtimeConfiguration.actions?.runtime !== bundle.actionRuntime
    ) {
      throw new Error(
        `Production bundle expects local action runtime "${bundle.actionRuntime}".`,
      );
    }

    const nextStores = new Set<SessionStore>();
    const nextDataStores = new Set<SessionDataStore>();
    const createStore = (manifest: CompiledAgentManifest) =>
      this.#platform.createSessionStore({
        configuration,
        projectRoot,
        manifest,
      });
    const telemetryClients: RunTelemetryClient[] = [];
    if (configuration.amarsia?.key) {
      telemetryClients.push(new AmarsiaTelemetryClient(configuration.amarsia));
    }
    const otelClient = resolveOpenTelemetryClient(configuration.telemetry?.otel);
    if (otelClient) {
      telemetryClients.push(otelClient);
    }
    const nextTelemetry =
      telemetryClients.length === 0
        ? undefined
        : telemetryClients.length === 1
          ? telemetryClients[0]
          : new CompositeRunTelemetryClient(telemetryClients);
    const createRuntimeStore = (manifest: CompiledAgentManifest) => {
      const store = createStore(manifest);
      const runtimeStore = nextTelemetry
        ? withRunTelemetry({ store, manifest, client: nextTelemetry })
        : store;
      nextStores.add(runtimeStore);
      return runtimeStore;
    };
    const nextAgents = new Map<string, AgentRuntime>();

    const createRuntimeAgent = (
      manifest: CompiledAgentManifest,
      delegatedOnly: boolean,
      ancestry: Set<string>,
      sharedDataStore?: SessionDataStore,
    ): RuntimeAgent => {
      const dataStore =
        sharedDataStore ??
        this.#platform.createSessionDataStore?.({
          configuration,
          projectRoot,
          manifest,
        }) ??
        new MemorySessionDataStore();
      nextDataStores.add(dataStore);
      const subagents = Object.fromEntries(
        Object.entries(manifest.subagents ?? {}).map(
          ([subagentName, subagentManifest]) => {
            if (ancestry.has(subagentName)) {
              throw new Error(
                `Circular subagent registration detected: ${[...ancestry, subagentName].join(" -> ")}.`,
              );
            }
            const nextAncestry = new Set(ancestry);
            nextAncestry.add(subagentName);
            return [
              subagentName,
              createRuntimeAgent(
                subagentManifest,
                true,
                nextAncestry,
                dataStore,
              ),
            ];
          },
        ),
      );
      return new RuntimeAgent({
        manifest,
        configuration: runtimeConfiguration,
        store: createRuntimeStore(manifest),
        dataStore,
        parsedDir: this.#platform.resolveParsedFilesDirectory?.({
          configuration,
          projectRoot,
        }),
        activeSessions: this.#activeSessions,
        sessionControls: this.#sessionControls,
        generateProviderResponse,
        subagents,
        delegatedOnly,
        projectRoot,
        randomUUID: this.#platform.randomUUID,
        scheduleBackgroundTask: this.#platform.scheduleBackgroundTask,
      });
    };

    for (const [name, manifest] of Object.entries(bundle.agents)) {
      nextAgents.set(
        name,
        createRuntimeAgent(manifest, false, new Set([name])),
      );
    }

    // Atomically swap in the newly constructed runtime and drain any
    // superseded resources (from HMR or hot re-init) in the background.
    const previousResources =
      this.#bundle && !this.#buildTimeOnly
        ? {
            telemetry: this.#telemetry,
            stores: this.#stores,
            dataStores: this.#dataStores,
            agents: this.#agents,
          }
        : undefined;

    this.#bundle = bundle;
    this.#bundleSignature = nextBundleSignature;
    this.#initFingerprint = nextFingerprint;
    this.#buildTimeOnly = false;
    this.#inferenceEnabled = inferenceEnabled;
    this.#cloudStorageEnabled =
      configuration.storage?.strategy === "cloud";
    this.#sqliteStorageEnabled =
      configuration.storage?.strategy === "sqlite";
    this.#telemetry = nextTelemetry;
    this.#stores = nextStores;
    this.#dataStores = nextDataStores;
    this.#agents = nextAgents;
    setOrchaRuntimeContext(this.#client as OrchaClient, {
      projectRoot,
      registrations: { ...configuration.agents },
      bundle,
      configuration: runtimeConfiguration,
      generateProviderResponse,
    });

    if (previousResources) {
      const drain: Promise<void> = closeRuntimeResources(previousResources, {})
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          this.#draining.delete(drain);
        });
      this.#draining.add(drain);
    }

    return this.#client as OrchaClient;
  }

  isInitialized(): boolean {
    return this.#bundle !== undefined;
  }

  get cloudStoragePendingCount(): number {
    let pending = 0;
    for (const store of this.#stores) {
      pending += store.cloudStoragePendingCount ?? 0;
    }
    for (const store of this.#dataStores) {
      pending += store.cloudStoragePendingCount ?? 0;
    }
    return pending;
  }

  get cloudStorageLastError(): Error | undefined {
    let error: Error | undefined;
    for (const store of this.#stores) {
      error = store.cloudStorageLastError ?? error;
    }
    for (const store of this.#dataStores) {
      error = store.cloudStorageLastError ?? error;
    }
    return error;
  }

  async flushCloudStorage(
    options: number | { timeoutMs?: number } = {},
  ): Promise<void> {
    const normalized =
      typeof options === "number" ? { timeoutMs: options } : options;
    await Promise.all([
      ...[...this.#stores].map((store) =>
        store.flushCloudStorage?.(normalized),
      ),
      ...[...this.#dataStores].map((store) =>
        store.flushCloudStorage?.(normalized),
      ),
    ]);
  }

  async close(options: { timeoutMs?: number } = {}): Promise<void> {
    if (this.#closing) return this.#closing;
    const close = (async () => {
      const [failure] = await Promise.all([
        closeRuntimeResources(
          {
            telemetry: this.#telemetry,
            stores: this.#stores,
            dataStores: this.#dataStores,
            agents: this.#agents,
          },
          options,
        ),
        Promise.allSettled([...this.#draining]),
      ]);
      this.#stores.clear();
      this.#dataStores.clear();
      this.#agents.clear();
      this.#telemetry = undefined;
      this.#bundle = undefined;
      this.#bundleSignature = undefined;
      this.#initFingerprint = undefined;
      this.#buildTimeOnly = false;
      this.#inferenceEnabled = false;
      this.#cloudStorageEnabled = false;
      this.#sqliteStorageEnabled = false;
      if (failure) throw failure;
    })();
    this.#closing = close;
    try {
      await close;
    } finally {
      this.#closing = undefined;
    }
  }

  async flushTelemetry(options?: { timeoutMs?: number }): Promise<void> {
    await this.#telemetry?.drain(options);
  }

  getCompiledBundle(): CompiledBundle {
    if (!this.#bundle) {
      throw new Error("Orcha has not been initialized.");
    }
    return this.#bundle;
  }

  isInferenceEnabled(): boolean {
    return this.#inferenceEnabled;
  }

  isCloudStorageEnabled(): boolean {
    return this.#cloudStorageEnabled;
  }

  isSqliteStorageEnabled(): boolean {
    return this.#sqliteStorageEnabled;
  }

  agent(name: string): AgentRuntime | undefined {
    return this.#agents.get(name);
  }
}

async function closeRuntimeResources(
  resources: {
    telemetry: RunTelemetryClient | undefined;
    stores: Iterable<SessionStore>;
    dataStores: Iterable<SessionDataStore>;
    agents: Map<string, AgentRuntime>;
  },
  options: { timeoutMs?: number },
): Promise<unknown> {
  const backupOperations = [
    resources.telemetry?.close(options),
    ...[...resources.stores].map((store) =>
      store.closeCloudStorage?.(options),
    ),
    ...[...resources.dataStores].map((store) =>
      store.closeCloudStorage?.(options),
    ),
  ].filter((operation): operation is Promise<void> =>
    operation !== undefined
  );
  const resourceOperations = [
    ...[...resources.agents.values()].flatMap((agent) =>
      agent instanceof RuntimeAgent ? [agent._close()] : [],
    ),
  ];
  const [, resourceResults] = await Promise.all([
    Promise.allSettled(backupOperations),
    Promise.allSettled(resourceOperations),
  ]);
  const failure = resourceResults.find(
    (result): result is PromiseRejectedResult =>
      result.status === "rejected",
  );
  return failure?.reason;
}

function isStaticPrecompiledEnvironment(
  configuration: OrchaInitConfiguration,
): boolean {
  if (configuration.bundle) {
    return true;
  }
  if (typeof process === "undefined") {
    return true;
  }
  return (
    process.env?.ORCHA_USE_BUILD === "1" ||
    process.env?.NODE_ENV === "production" ||
    process.env?.AWS_LAMBDA_FUNCTION_NAME !== undefined ||
    process.env?.AWS_EXECUTION_ENV?.startsWith("AWS_Lambda_") === true
  );
}

function createInitFingerprint(
  projectRoot: string,
  configuration: OrchaInitConfiguration,
): InitFingerprint {
  const storageConfig = configuration.storage as
    | Record<string, unknown>
    | undefined;
  const otelConfig = configuration.telemetry?.otel;
  const normalizedOtel =
    typeof otelConfig === "object" && otelConfig !== null
      ? { ...otelConfig, redact: undefined }
      : otelConfig;
  const normalizedStorage = storageConfig
    ? { ...storageConfig, store: undefined }
    : undefined;

  return {
    signature: JSON.stringify({
      projectRoot,
      agents: configuration.agents,
      providers: configuration.providers,
      amarsia: configuration.amarsia,
      actions: configuration.actions,
      mcp: configuration.mcp,
      storage: normalizedStorage,
      telemetry: configuration.telemetry
        ? { ...configuration.telemetry, otel: normalizedOtel }
        : undefined,
    }),
    customStore: storageConfig?.store,
    otelRedact:
      typeof otelConfig === "object" && otelConfig !== null
        ? otelConfig.redact
        : undefined,
    explicitBundle: configuration.bundle,
  };
}

function fingerprintsEqual(
  left: InitFingerprint | undefined,
  right: InitFingerprint,
): boolean {
  if (!left) {
    return false;
  }
  return (
    left.signature === right.signature &&
    left.customStore === right.customStore &&
    left.otelRedact === right.otelRedact &&
    left.explicitBundle === right.explicitBundle
  );
}

function compiledProviderNames(
  bundle: CompiledBundle,
): Set<ProviderName> {
  const names = new Set<ProviderName>();
  const visit = (manifest: CompiledAgentManifest) => {
    names.add(manifest.provider);
    for (const evaluation of Object.values(manifest.evaluations ?? {})) {
      if (evaluation.enabled !== false) names.add(evaluation.provider);
    }
    Object.values(manifest.subagents ?? {}).forEach(visit);
  };
  Object.values(bundle.agents).forEach(visit);
  return names;
}

export function createOrcha(
  resolveBundle: BundleResolver,
  generateProviderResponse: ProviderResponseGenerator,
  platform: RuntimePlatform,
): OrchaClient {
  const core = new OrchaRuntimeCore(
    resolveBundle,
    generateProviderResponse,
    platform,
  );
  const client = new Proxy(core, {
    get(target, property) {
      if (typeof property === "string") {
        const agent = core.agent(property);
        if (agent) {
          return agent;
        }
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as unknown as OrchaClient;

  core.attachClient(client);
  return client;
}
