export type ProviderName =
  | "anthropic"
  | "bedrock"
  | "deepseek"
  | "openai"
  | "googlegenai"
  | "vertexai"
  | "amarsia";

export interface ApiKeyProviderConfiguration {
  apiKey: string;
  baseUrl?: string;
  project?: never;
  location?: never;
  region?: never;
  credentials?: never;
}

export interface GoogleServiceAccountCredentials {
  clientEmail: string;
  privateKey: string;
}

export interface VertexAIProviderConfiguration {
  apiKey?: never;
  baseUrl?: string;
  project: string;
  location: string;
  region?: never;
  credentials?: GoogleServiceAccountCredentials;
}

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface BedrockProviderConfiguration {
  apiKey?: never;
  baseUrl?: string;
  project?: never;
  location?: never;
  region: string;
  credentials?: AwsCredentials;
}

export type ProviderConfiguration =
  | ApiKeyProviderConfiguration
  | BedrockProviderConfiguration
  | VertexAIProviderConfiguration;

export type ResolvedProviderConfigurations = {
  [Name in ProviderName]?: Name extends "vertexai"
    ? VertexAIProviderConfiguration
    : Name extends "bedrock"
      ? BedrockProviderConfiguration
      : ApiKeyProviderConfiguration;
};

export type ProviderInitConfigurations = {
  [Name in ProviderName]?: Name extends "vertexai"
    ? VertexAIProviderConfiguration
    : Name extends "bedrock"
      ? BedrockProviderConfiguration
      : string | ApiKeyProviderConfiguration;
};

export interface ContextManagementConfiguration {
  /**
   * Automatic context summarization & compaction mode (default `"auto"`).
   * Set to `"disabled"` to disable automatic context window management.
   */
  summary?: "auto" | "disabled";
  /**
   * Override the target context token budget before compaction triggers
   * (default `200000`, bounded by the active model's context window).
   */
  maxTokens?: number;
}

export interface ContextCompactOptions {
  /** Optional focus instruction telling the compactor what to prioritize keeping. */
  focus?: string;
}

export interface ContextCompactionResult {
  sessionId: string;
  compacted: boolean;
  strategy?: "proactive_refs" | "prune" | "summarize" | "fallback";
  tokensBefore: number;
  tokensAfter: number;
  bytesOffloaded: number;
  compactionNumber: number;
}

export interface ProjectConfiguration {
  providers: ResolvedProviderConfigurations;
  actions?: LocalActionRuntimeConfiguration;
  mcp?: {
    credentials?: Record<string, string | undefined>;
  };
  storage?: {
    strategy?:
      | "node-jsonl"
      | "sqlite"
      | "indexeddb"
      | "react-native"
      | "cloud";
    directory?: string;
  };
  context?: ContextManagementConfiguration;
}

export type McpRegistration = Record<string, string>;

export type SubagentRegistration =
  | string
  | {
      path: string;
      mcp?: McpRegistration;
      subagents?: Record<string, SubagentRegistration>;
    };

export type AgentRegistration =
  | string
  | {
      path: string;
      mcp?: McpRegistration;
      subagents?: Record<string, SubagentRegistration>;
    };

export interface OpenTelemetryCaptureConfiguration {
  /**
   * Capture prompt and completion messages (`gen_ai.input.messages` and
   * `gen_ai.output.messages`).
   * Defaults to `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` or `false`.
   */
  content?: boolean;
  /**
   * Capture tool/action arguments and outputs (`gen_ai.tool.call.arguments` and
   * `gen_ai.tool.call.result`). Defaults to `false`.
   */
  actionIO?: boolean;
  /**
   * Capture evaluation reasoning, evidence, and error details on
   * `gen_ai.evaluation.result` events. Defaults to `true`.
   */
  evaluationDetail?: boolean;
}

export interface OpenTelemetryRedactContext {
  spanType: "agent_run" | "chat" | "action" | "evaluation";
  attribute: string;
  agentId: string;
  sessionId: string;
  runNumber: number;
  model?: string;
  actionName?: string;
  evaluationName?: string;
}

export type OpenTelemetryRedactor = (
  value: unknown,
  context: OpenTelemetryRedactContext,
) => unknown;

export interface OpenTelemetryOptions {
  /** OTLP/HTTP collector endpoint or base URL. Defaults to `OTEL_EXPORTER_OTLP_ENDPOINT`. */
  endpoint?: string;
  /** HTTP headers sent on OTLP/HTTP requests. Merged over `OTEL_EXPORTER_OTLP_HEADERS`. */
  headers?: Record<string, string>;
  /** Service name for OTLP resource attributes. Defaults to `OTEL_SERVICE_NAME` or `"orchajs"`. */
  serviceName?: string;
  /** Additional resource attributes for OTLP export. Merged over `OTEL_RESOURCE_ATTRIBUTES`. */
  resourceAttributes?: Record<string, string | number | boolean>;
  /** Per-category opt-in controls for sensitive span attributes. */
  capture?: OpenTelemetryCaptureConfiguration;
  /** Optional hook to transform or strip captured attribute values before export. */
  redact?: OpenTelemetryRedactor;
}

export type OpenTelemetryConfiguration = boolean | OpenTelemetryOptions;

export interface OrchaInitConfiguration {
  providers?: ProviderInitConfigurations;
  agents: Record<string, AgentRegistration>;
  /** Precompiled registry used by browser, React Native, and custom runtimes. */
  bundle?: CompiledBundle;
  amarsia?: {
    key: string;
    endpoint?: string;
    inference?: boolean;
  };
  telemetry?: {
    /**
     * `true` uses the application's global OpenTelemetry provider.
     * `false` disables OpenTelemetry even when `OTEL_*` environment variables are set.
     * An options object configures capture controls, redaction, and optional OTLP/HTTP export.
     * When omitted, OTLP/HTTP export is auto-enabled if `OTEL_EXPORTER_OTLP_ENDPOINT` is set.
     */
    otel?: OpenTelemetryConfiguration;
  };
  actions?: LocalActionRuntimeConfiguration;
  mcp?: ProjectConfiguration["mcp"];
  storage?: ProjectConfiguration["storage"];
  context?: ContextManagementConfiguration;
  root?: string;
}

/** Privacy-safe, versioned run fact sent to Amarsia when `amarsia.key` is set. */
export interface AmarsiaTelemetryRunV1 {
  event_id: string;
  agent_external_id: string;
  session_id: string;
  run_number: number;
  parent_agent_external_id?: string;
  parent_session_id?: string;
  status: string;
  provider: string;
  model: string;
  region?: string;
  output_type?: string;
  stop_reason?: string;
  started_at: string;
  ended_at?: string;
  duration_ms?: number;
  model_duration_ms: number;
  action_duration_ms: number;
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens?: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  user_message_count: number;
  assistant_message_count: number;
  action_count: number;
  action_success_count: number;
  action_failure_count: number;
  subagent_count: number;
  actions: AmarsiaTelemetryActionV1[];
  evaluation_count: number;
  evaluation_pass_count: number;
  evaluation_failure_count: number;
  evaluation_error_count: number;
  evaluation_metric_count: number;
  evaluation_metric_pass_count: number;
  evaluations: AmarsiaTelemetryEvaluationV1[];
  error_code?: string;
  error_message?: string;
  error_retryable?: boolean;
}

export interface AmarsiaTelemetryActionV1 {
  call_id: string;
  name: string;
  status: "completed" | "failed";
  started_at: string;
  ended_at: string;
  duration_ms: number;
  error_code?: string;
  error_message?: string;
}

export interface AmarsiaTelemetryEvaluationMetricV1 {
  name: string;
  score: number;
  threshold: number;
  passed: boolean;
  reasoning: string;
  evidence: string[];
}

export interface AmarsiaTelemetryEvaluationV1 {
  name: string;
  status: "passed" | "failed" | "error";
  provider?: string;
  model?: string;
  duration_ms: number;
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  metrics: AmarsiaTelemetryEvaluationMetricV1[];
  error_message?: string;
}

export interface AmarsiaTelemetryBatchV1 {
  schema_version: 1;
  runs: AmarsiaTelemetryRunV1[];
}

export interface SubagentConfiguration {
  maxPerRun?: number;
}

export interface AgentRunLimits {
  /** Tool turns that do work beyond session storage. Defaults to 20. */
  maxActionRounds?: number;
  /** Main model turns in one run, including its final answer. Defaults to at least 64. */
  maxTurns?: number;
}

export interface AgentConfiguration {
  name: string;
  description?: string;
  provider: string;
  model: string;
  region?: string;
  maxTokens?: number;
  reasoningLevel?: string;
  outputType?: "text" | "json" | "image" | "audio";
  outputSchema?: Record<string, unknown>;
  subagents?: SubagentConfiguration;
  runLimits?: AgentRunLimits;
  context?: ContextManagementConfiguration;
}

export interface ActionConfiguration {
  name: string;
  description: string;
  enabled?: boolean;
  execution?: "client" | "local";
  parameters: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  permissions?: {
    env?: string[];
    network?: string[];
  };
  timeoutMs?: number;
  sideEffect?: boolean;
}

/** A compiled native action: returns the exported function when called. */
export type ActionFactory = (require: (id: string) => any) => unknown;

export interface CompiledActionManifest
  extends Omit<ActionConfiguration, "execution"> {
  execution: "client" | "local";
  directoryName: string;
  /** Inline compiled code, used by browser, React Native, and sandbox builds. */
  source?: string;
  /** @internal Compiled function built into `bundle.js`. */
  factory?: ActionFactory;
  /** Compiled module, relative to the manifest until the runtime loads it. */
  file?: string;
  /** Libraries the compiled module loads from the application. */
  libraries?: string[];
  /** @internal Application root used to resolve `libraries`. */
  moduleRoot?: string;
  sourceHash?: string;
}

export interface SkillConfiguration {
  name: string;
  description: string;
  enabled?: boolean;
  triggers?: string[];
}

export interface CompiledSkillManifest extends SkillConfiguration {
  directoryName: string;
  instructions: string;
}

export interface EvaluationMetricConfiguration {
  name: string;
  description: string;
  threshold: number;
}

export interface EvaluationConfiguration {
  name: string;
  description?: string;
  instructions?: string;
  enabled?: boolean;
  provider: string;
  model: string;
  maxTokens?: number;
  reasoningLevel?: string;
  metrics: readonly EvaluationMetricConfiguration[];
}

export interface CompiledEvaluationManifest
  extends Omit<EvaluationConfiguration, "provider"> {
  directoryName: string;
  provider: ProviderName;
}

export interface EvaluationMetricResult {
  name: string;
  score: number;
  threshold: number;
  passed: boolean;
  reasoning: string;
  evidence: string[];
}

export interface EvaluationResult {
  name: string;
  status: "passed" | "failed" | "error";
  metrics: EvaluationMetricResult[];
  usage?: Usage;
  durationMs: number;
  error?: {
    message: string;
  };
}

export interface LocalActionRuntimeConfiguration {
  runtime: "native" | "sandbox";
  env?: Record<string, string | undefined>;
  sandbox?: {
    memoryLimitMb?: number;
    stackLimitKb?: number;
  };
}

export interface McpHttpServerConfiguration {
  transport: "streamable-http";
  url: string;
  headers?: Record<string, string>;
  credentials?: RequestCredentials;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export interface McpStdioServerConfiguration {
  transport: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export type McpServerConfiguration =
  | McpHttpServerConfiguration
  | McpStdioServerConfiguration;

export type CompiledMcpServerManifest = McpServerConfiguration & {
  key: string;
  directoryName: string;
};

export interface CompiledAgentManifest
  extends Omit<AgentConfiguration, "provider" | "subagents"> {
  key: string;
  name: string;
  provider: ProviderName;
  systemPrompt: string;
  actions: Record<string, CompiledActionManifest>;
  skills: Record<string, CompiledSkillManifest>;
  evaluations: Record<string, CompiledEvaluationManifest>;
  mcpServers: Record<string, CompiledMcpServerManifest>;
  subagentPolicy?: SubagentConfiguration;
  subagents: Record<string, CompiledAgentManifest>;
}

export interface CompiledBundle {
  schemaVersion: 1;
  actionRuntime?: "native" | "sandbox";
  agents: Record<string, CompiledAgentManifest>;
}

export interface TextContent {
  type: "text";
  text: string;
}

export interface JsonContent {
  type: "json";
  data: unknown;
}

export interface FileContent {
  type: "image" | "video" | "audio" | "url";
  mimeType: string;
  fileUri: string;
}

export interface LocalFileContent {
  type: "file";
  filePath: string;
  mimeType: string;
}

export type MessageContent = TextContent | FileContent | LocalFileContent;

export interface FilePathContentInput {
  type?: "file";
  filePath: string;
  mimeType?: string;
}

export interface InlineFileContentInput {
  type?: "file";
  data: Uint8Array | ArrayBuffer | string;
  fileName: string;
  mimeType?: string;
}

export interface UrlContentInput {
  type?: "url";
  url: string;
  mimeType?: string;
}

export type MessageContentInput =
  | MessageContent
  | JsonContent
  | FilePathContentInput
  | InlineFileContentInput
  | UrlContentInput;

export type AgentContentInput =
  | string
  | MessageContentInput
  | MessageContentInput[];
export type MetadataValue = string | number | boolean | null;
export type SessionMetadata = Record<string, MetadataValue>;
export type ClientCapability =
  | string
  | Pick<CompiledActionManifest, "name">;

export interface AgentInput {
  content: AgentContentInput;
  name?: string;
  metadata?: SessionMetadata;
  variables?: Record<string, string>;
  clientCapabilities?: ClientCapability[];
}

export interface AgentContinueInput {
  content: AgentContentInput;
  clientCapabilities?: ClientCapability[];
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number | null;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export type OrchaErrorCode =
  | "invalid_input"
  | "unsupported_content_type"
  | "unsupported_provider_capability"
  | "session_not_found"
  | "session_busy"
  | "client_action_required"
  | "missing_tool_results"
  | "unknown_call_id"
  | "invalid_tool_result"
  | "action_result_conflict"
  | "session_completed"
  | "provider_error"
  | "storage_error"
  | "aborted"
  | "execution_failed";

export interface RunError {
  code: OrchaErrorCode;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

export interface CompletedRunResult<TOutput = unknown> {
  sessionId: string;
  status: "completed";
  output: TOutput;
  usage?: Usage;
}

export interface WaitingRunResult<TOutput = unknown> {
  sessionId: string;
  status: "waiting_for_client_action";
  output?: TOutput;
  usage?: Usage;
  clientToolCalls: ClientToolCall[];
}

export interface PausedRunResult<TOutput = unknown> {
  sessionId: string;
  status: "paused";
  output?: TOutput;
  usage?: Usage;
}

export interface FailedRunResult {
  sessionId: string;
  status: "failed";
  error: RunError;
}

export type RunResult<TOutput = unknown> =
  | CompletedRunResult<TOutput>
  | WaitingRunResult<TOutput>
  | PausedRunResult<TOutput>
  | FailedRunResult;

export interface StreamingRunSnapshot<TOutput = unknown> {
  sessionId: string;
  status: "streaming";
  output: TOutput;
}

export interface WaitingForSubagentSnapshot {
  sessionId: string;
  status: "waiting_for_subagent";
  childSessionId: string;
  childAgent: string;
}

export type ExecutionSnapshot<TOutput = unknown> =
  | StreamingRunSnapshot<TOutput>
  | WaitingForSubagentSnapshot
  | RunResult<TOutput>;

export interface Execution<TOutput = unknown> {
  readonly sessionId: string;
  readonly stream: ReadableStream<ExecutionSnapshot<TOutput>>;
  readonly snapshot: ExecutionSnapshot<TOutput> | undefined;
  readonly result: Promise<RunResult<TOutput>>;
  readonly evaluations: Promise<EvaluationResult[]>;
}

export interface ClientToolCall {
  callId: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ToolResult {
  callId: string;
  output: unknown;
  contents?: AgentContentInput;
  isError?: boolean;
}

export interface ToolResumeInput {
  toolResults: ToolResult[];
}

export type ResumeInput =
  | AgentContentInput
  | AgentContinueInput
  | ToolResumeInput;

export type SessionEventType =
  | "session.created"
  | "session.updated"
  | "run.started"
  | "message.created"
  | "action.requested"
  | "action.completed"
  | "action.failed"
  | "client_action.requested"
  | "client_action.resolved"
  | "skill.requested"
  | "skill.loaded"
  | "skill.failed"
  | "evaluation.requested"
  | "evaluation.completed"
  | "evaluation.failed"
  | "subagent.initiated"
  | "subagent.resumed"
  | "subagent.completed"
  | "subagent.paused"
  | "subagent.failed"
  | "run.paused"
  | "run.completed"
  | "run.failed"
  | "session.paused"
  | "session.resumed"
  | "context.compacted"
  | "test.warning"
  | "test.completed";

export interface SessionEvent<TData = Record<string, unknown>> {
  sequence: number;
  type: SessionEventType;
  timestamp: string;
  run?: number;
  data: TData;
}

export interface CloudStorageFlushOptions {
  timeoutMs?: number;
  sessionId?: string;
}

export interface SessionStoreReference {
  sessionId: string;
  latestSequence?: number;
}

export interface SessionStoreReadOptions {
  minimumSequence?: number;
  refresh?: boolean;
  /** Read remote history for a listing without adding it to the local cache. */
  cache?: boolean;
}

export interface SessionStore {
  read(
    sessionId: string,
    options?: SessionStoreReadOptions,
  ): Promise<SessionEvent[]>;
  /** Reads a bounded contiguous local tail without materializing prior events. */
  readAfterSequence?(
    sessionId: string,
    afterSequence: number,
    limit: number,
  ): Promise<SessionEvent[]>;
  append(sessionId: string, events: SessionEvent[]): Promise<void>;
  listSessionIds(): Promise<string[]>;
  /** Lists session IDs with known cloud revisions, when available. */
  listSessionReferences?(): Promise<SessionStoreReference[]>;
  /** Durable cloud delivery checkpoint owned by the local store. */
  getCloudAcknowledgement?(sessionId: string): Promise<number>;
  /** Advances the durable cloud delivery checkpoint for a session. */
  setCloudAcknowledgement?(
    sessionId: string,
    sequence: number,
  ): Promise<void>;
  /** Number of sessions with local events not yet acknowledged by cloud. */
  readonly cloudStoragePendingCount?: number | undefined;
  /** Most recent background cloud delivery error. */
  readonly cloudStorageLastError?: Error | undefined;
  /** Explicitly reconciles a warm local session with cloud storage. */
  refreshCloudSession?(sessionId: string): Promise<void>;
  flushCloudStorage?(options?: CloudStorageFlushOptions): Promise<void>;
  closeCloudStorage?(options?: { timeoutMs?: number }): Promise<void>;
  subscribe?(
    sessionId: string,
    listener: (events: SessionEvent[]) => void,
  ): () => void;
  subscribeAll?(
    listener: (sessionId: string, events: SessionEvent[]) => void,
  ): () => void;
  describeLocation?(sessionId: string): Promise<string>;
}

export type SessionStatus = "active" | "paused" | "completed";
export type RunStatus =
  | "running"
  | "waiting_for_subagent"
  | "waiting_for_client_action"
  | "paused"
  | "completed"
  | "failed";

export interface SessionLineage {
  origin: "delegated";
  parentAgent: string;
  parentSessionId: string;
  parentCallId: string;
  parentRunNumber?: number;
  rootSessionId?: string;
  rootRunNumber?: number;
}

export interface SessionSnapshot {
  sessionId: string;
  agent: string;
  name?: string;
  status: SessionStatus;
  metadata: SessionMetadata;
  createdAt: string;
  updatedAt: string;
  runStatus?: RunStatus;
  pendingClientActions: ClientToolCall[];
  lineage?: SessionLineage;
  lastOutput?: unknown;
  usage?: Usage;
}

export interface SessionHistoryItem {
  id: string;
  type:
    | "message"
    | "action"
    | "client_action"
    | "subagent"
    | "skill"
    | "evaluation"
    | "session_completed";
  createdAt: string;
  role?: "user" | "assistant";
  content?: MessageContent[];
  name?: string;
  status?:
    | "running"
    | "waiting"
    | "paused"
    | "completed"
    | "failed";
  summary?: string;
  callId?: string;
  childSessionId?: string;
  arguments?: Record<string, unknown>;
  error?: {
    code?: string;
    message: string;
  };
  durationMs?: number;
  usage?: Usage;
  metrics?: EvaluationMetricResult[];
}

export interface SessionHistory extends SessionSnapshot {
  items: SessionHistoryItem[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
}

export interface SessionEvents extends SessionSnapshot {
  events: SessionEvent[];
  throughSequence: number;
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
}

export interface PaginationOptions {
  page?: number;
  pageSize?: number;
}

export interface SessionEventListOptions extends PaginationOptions {
  throughSequence?: number;
}

export interface SessionListOptions extends PaginationOptions {
  status?: SessionStatus;
  metadata?: SessionMetadata;
}

export interface SessionList {
  items: SessionSnapshot[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
}

export interface SessionUpdate {
  name?: string;
  metadata?: SessionMetadata;
}

export interface AgentRuntime {
  readonly clientTools: CompiledActionManifest[];
  run(input: AgentInput | AgentContentInput): Execution;
  resume(sessionId: string, input?: ResumeInput): Execution;
  pause(sessionId: string): Promise<SessionSnapshot>;
  subagentHistory(
    childSessionId: string,
    options?: PaginationOptions,
  ): Promise<SessionHistory>;
  subagentEvents(
    childSessionId: string,
    options?: SessionEventListOptions,
  ): Promise<SessionEvents>;
  get(sessionId: string): Promise<SessionSnapshot>;
  history(
    sessionId: string,
    options?: PaginationOptions,
  ): Promise<SessionHistory>;
  events(
    sessionId: string,
    options?: SessionEventListOptions,
  ): Promise<SessionEvents>;
  list(options?: SessionListOptions): Promise<SessionList>;
  update(
    sessionId: string,
    update: SessionUpdate,
  ): Promise<SessionSnapshot>;
  compact(
    sessionId: string,
    options?: ContextCompactOptions,
  ): Promise<ContextCompactionResult>;
}

export interface AgentTestActionResponse {
  output: unknown;
  contents?: AgentContentInput;
  isError?: boolean;
}

export interface AgentTestActionConfiguration {
  responses: AgentTestActionResponse[];
}

export interface AgentTestValueExpectation {
  equals?: unknown;
  partial?: unknown;
}

export interface AgentTestTextExpectation {
  contains?: string[];
  excludes?: string[];
}

export interface AgentTestActionExpectation {
  name: string;
  arguments?: AgentTestValueExpectation;
}

export interface AgentTestExpectation {
  status?: "completed" | "failed";
  output?: AgentTestValueExpectation;
  text?: AgentTestTextExpectation;
  actions?: AgentTestActionExpectation[];
}

export interface AgentTestCaseConfiguration {
  name?: string;
  description?: string;
  enabled?: boolean;
  input:
    | {
        content: AgentContentInput;
        variables?: Record<string, string>;
        metadata?: SessionMetadata;
      }
    | string;
  actions?: Record<string, AgentTestActionConfiguration>;
  expect: AgentTestExpectation;
}

export interface AgentTestWarning {
  code: "live_actions";
  message: string;
  actions: string[];
}

export interface AgentTestAssertionResult {
  path: string;
  passed: boolean;
  message: string;
  expected?: unknown;
  actual?: unknown;
}

export interface AgentTestCaseReport {
  agent: string;
  name: string;
  description?: string;
  status: "passed" | "failed";
  sessionId?: string;
  sessionPath?: string;
  durationMs: number;
  usage?: Usage;
  evaluations?: EvaluationResult[];
  warnings?: AgentTestWarning[];
  assertions: AgentTestAssertionResult[];
  error?: RunError;
}

export interface AgentTestReport {
  suiteId: string;
  status: "passed" | "failed";
  total: number;
  passed: number;
  failed: number;
  durationMs: number;
  cases: AgentTestCaseReport[];
}

export interface AgentTestCaseSummary {
  agent: string;
  name: string;
  displayName?: string;
  description?: string;
  warnings?: AgentTestWarning[];
  configuration: AgentTestCaseConfiguration;
}

export interface RunTestsOptions {
  agent?: string;
  test?: string;
  onWarning?: (
    warning: AgentTestWarning & { agent: string; test: string },
  ) => void;
}
