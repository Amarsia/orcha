# orchajs

## 1.5.3

### Patch Changes

- [#196](https://github.com/Amarsia/orcha/pull/196) [`8756550`](https://github.com/Amarsia/orcha/commit/875655031a2050d8db526ccb59ca9b96db7b421a) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Clear resolved client-action calls from session snapshots after the run is resumed or explicitly paused. This prevents stale `pendingClientActions` from causing normal `resume(sessionId, { content })` calls to be treated as conflicting client-action results.

## 1.5.2

### Patch Changes

- [#194](https://github.com/Amarsia/orcha/pull/194) [`ad75957`](https://github.com/Amarsia/orcha/commit/ad759575698dbaae99ee27837d24166df3db1f11) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Preserve a JSON agent's complete answer when the same model reply contains only successful session-storage or session-history calls. Resolve references to entries written in that reply and validate the hydrated answer before completing the run. Reject malformed final JSON instead of treating a nested fragment as the answer. Preserve explicit truncation and filtering signals even when the provider also returns tool calls.

## 1.5.1

### Patch Changes

- [#192](https://github.com/Amarsia/orcha/pull/192) [`7131fdf`](https://github.com/Amarsia/orcha/commit/7131fdf1b5218a477cc2e57154b559993c2c27db) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Fix attached files failing with "reading a file by path needs Node.js" in CommonJS apps and in apps that bundle OrchaJS. CommonJS apps now load providers from the CommonJS build.

## 1.5.0

### Minor Changes

- [#190](https://github.com/Amarsia/orcha/pull/190) [`e35a126`](https://github.com/Amarsia/orcha/commit/e35a12622c1ff6f12713a39179f548c9d705cfe9) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Each action is now compiled once into `.orcha/dist/actions` and loads its libraries from `node_modules`, which makes builds much smaller. Existing sessions keep working.

  In browser and React Native builds that minify, functions and classes inside actions can now be renamed. Use `instanceof` instead of comparing names.

  If your own deploy script copies only `manifest.json`, copy the whole `.orcha/dist` directory instead.

  `create-orcha` now starts new projects on the current OrchaJS and playground versions.

## 1.4.1

### Patch Changes

- [`c5793d4`](https://github.com/Amarsia/orcha/commit/c5793d48176c17b99194772e3d5ae66714de2026) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Document per-agent `runLimits` and related 1.2–1.4 settings in AGENTS.md, and install compiler tools as app dependencies in the README.

## 1.4.0

### Minor Changes

- [#187](https://github.com/Amarsia/orcha/pull/187) [`f39a787`](https://github.com/Amarsia/orcha/commit/f39a787fd652f7ca6a9e6ed846436881850ea0a4) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add per-agent `runLimits.maxActionRounds` and `runLimits.maxTurns` settings. Storage-only turns no longer spend the action budget, and resuming a pending client action preserves both budgets. The runtime explains when actions are unavailable and reserves the final model turn for an answer without tools.

  Avoid sending unchanged session reads again while their full results are still in recent model context, and give the model clearer feedback on missing references and pagination.

## 1.3.1

### Patch Changes

- [#185](https://github.com/Amarsia/orcha/pull/185) [`40440dc`](https://github.com/Amarsia/orcha/commit/40440dc09df2627b4f6a83d2bfd6ce217cc48db2) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Bundle the Vercel background scheduler in the Node builds so installing Orcha no longer pulls in `@vercel/functions`. Vercel cloud session sync remains automatic, with no changes to `run()` or `resume()`.

## 1.3.0

### Minor Changes

- [#183](https://github.com/Amarsia/orcha/pull/183) [`6880e4e`](https://github.com/Amarsia/orcha/commit/6880e4e124005a8cc61cc6a3931f447918ae4383) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Cloud storage now merges cloud and local session IDs for listings and restores missing local history on demand. Cloud writes continue in the background without delaying run results. On Vercel, `run()` and `resume()` automatically register the remaining session sync with `waitUntil()`. When a local file attachment disappears, inference continues with a text notice so the model can ask for the file again.

## 1.2.4

### Patch Changes

- [#181](https://github.com/Amarsia/orcha/pull/181) [`79db528`](https://github.com/Amarsia/orcha/commit/79db52846eb75454e65975711dc69e7bfd1bf998) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Include `.orcha/dist/manifest.json` in Next.js Node server traces when using `withOrcha()`, so traced deployments and standalone output can initialize Orcha without the source registry. Existing file-tracing rules are preserved.

## 1.2.3

### Patch Changes

- [#179](https://github.com/Amarsia/orcha/pull/179) [`4f5c7d7`](https://github.com/Amarsia/orcha/commit/4f5c7d7d97d61fe97f328bcf4b4883ae98530ef4) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Set up build tooling in the consuming app on first local dev and during `orchajs init`. Orcha records the tools it adds under `orchaManagedDependencies` and saves them as regular app dependencies so production-only installs can build. The tools stay out of `orchajs`'s install tree, and production builds report any missing tool without trying to install it.

## 1.2.2

### Patch Changes

- [#177](https://github.com/Amarsia/orcha/pull/177) [`9ae3439`](https://github.com/Amarsia/orcha/commit/9ae3439248c76c075017826a2b30a5b2384061b8) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Include structured `error` details (`code`, `message`) and `callId` on projected action items in `SessionHistoryItem`, and use the error message in failed action summaries when present.

## 1.2.1

### Patch Changes

- [#175](https://github.com/Amarsia/orcha/pull/175) [`da44713`](https://github.com/Amarsia/orcha/commit/da44713cd0e36af261e252d936e523624e74b5d0) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Inherit the session's previous `clientCapabilities` by default when `agent.resume(sessionId, content)` omits `clientCapabilities`. Callers can still explicitly pass `clientCapabilities: []` (or a new capability list) to override them for a resumed run.

## 1.2.0

### Minor Changes

- [#173](https://github.com/Amarsia/orcha/pull/173) [`8d61e7f`](https://github.com/Amarsia/orcha/commit/8d61e7fbf0cc8310b511300ceda377448fcdce59) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add automatic context window management with zero-config defaults (`context?: { summary?: "auto" | "disabled"; maxTokens?: number }`):

  - **Multi-stage cache-friendly compaction**: proactively offloads bulky past-run tool outputs into `SessionDataStore` (`Stage 0`), prunes oversized older tool outputs (`Stage 1`), and runs domain-agnostic structured delta summarization (`Stage 2`) with deterministic fallback (`Stage 3`) while preserving prompt cache prefixes.
  - **Lossless history & readable storage keys**: adds `session_history_search` for compacted sessions, deduplicates archived tool storage by reusing existing `_sessionRef` entries, and generates human- and LLM-readable storage keys across actions (`action:<tool>:<argSlug>:<ordinal>`), parsed files (`parsed_file:<fileSlug>_<hash>`), and archived tool outputs.
  - **Provider caching, streaming & token fixes**:
    - Fixes `WeakMap` message cache mutations in Anthropic and Google Gemini providers so cross-turn prompt caching stays intact.
    - Always streams Anthropic requests, raises default output `max_tokens` for modern Claude models (64k), handles `max_tokens` truncated tool inputs cleanly, and auto-enables adaptive thinking on Claude 4.6+ and future models.
    - Fixes AWS Bedrock Converse validation when summarizing history containing prior tool blocks without `toolConfig`.
    - Fixes provider-aware input token projection to avoid double-counting `cacheReadTokens` on OpenAI, Gemini/Vertex, and DeepSeek.

## 1.1.4

### Patch Changes

- [#171](https://github.com/Amarsia/orcha/pull/171) [`58961ee`](https://github.com/Amarsia/orcha/commit/58961ee441520ea199ae0dec2e6cd34acc39e223) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Make `orcha.init()` idempotent across repeated top-level module evaluations (such as Next.js App Router multi-route chunks and `next build`) and support atomic hot-reloading in development when agent instructions, actions, or configuration change under HMR.

## 1.1.3

### Patch Changes

- [#169](https://github.com/Amarsia/orcha/pull/169) [`9c9764f`](https://github.com/Amarsia/orcha/commit/9c9764f3ac4f9704c750c1e76bc4866aba9cf45a) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Remove all `peerDependencies` from `orchajs` to prevent npm `ERESOLVE` install failures across React, Next.js, Vite, Node, and React Native projects (including the `@react-native-async-storage/async-storage` -> `react-native` -> `react@^19.3.0` conflict). Add host-project module resolution fallback for optional runtime packages under strict package managers such as pnpm, and extend `orchajs build` and project loading to automatically install optional sandbox and SQLite dependencies when configured.

## 1.1.2

### Patch Changes

- [#167](https://github.com/Amarsia/orcha/pull/167) [`a4958a1`](https://github.com/Amarsia/orcha/commit/a4958a1eb33d365c56115eb5ef2f71ab92e941bc) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Fix `.orcha/parsed` directory resolution in Node so parsed files stay inside `<storage.directory>/parsed` when `storage.directory` is configured directly to `.orcha` (or any custom directory not ending in `sessions`), instead of escaping one level up into `<projectRoot>/parsed`.

## 1.1.1

### Patch Changes

- [#165](https://github.com/Amarsia/orcha/pull/165) [`62fd3ec`](https://github.com/Amarsia/orcha/commit/62fd3ec0abdc8e1d9b6995b4073722a16d1b2ff7) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Preserve prompt caching across multi-turn orchestrated sessions and eliminate redundant subagent JSON re-typing:

  - **Static `systemPrompt` + ephemeral `sessionWorkspaceIndex`**: Keep orchestrator `systemPrompt` byte-identical across turns instead of mutating it as workspace entries are added, delivering the live workspace inventory after the cached prompt prefix across all providers (Bedrock, Anthropic, OpenAI, Google Gemini, DeepSeek, and Amarsia inference) and placing Bedrock's message `cachePoint` on the latest user/tool turn from Turn 2 onward.
  - **Auto-reference structured subagent outputs & ref-composed `session_write`**: Automatically attach `_sessionRef` to structured subagent outputs ≥ 256 bytes (while keeping them inline with zero context loss), accept structured JSON objects with `{ "ref": "session://..." }` composition directly in `session_write`, and reinforce wrapper/metadata preservation when interleaving `text` and `json` ref blocks in `run_agent`.

## 1.1.0

### Minor Changes

- [#163](https://github.com/Amarsia/orcha/pull/163) [`be7bd5a`](https://github.com/Amarsia/orcha/commit/be7bd5a5ee1ca6f0d093326f079dd1513b0ef1d2) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add universal client-side document parsing, session-linked parsed file storage, and live tool-attached streaming across all providers:

  - **Universal zero-dependency file parsing (`DOCX`, `XLSX`, `PPTX`, `CSV`, `TXT`, `MD`, `JSON`, `XML`, `YAML`, `HTML`)**: Runs directly in Node.js, browsers, Next.js, and React Native using `Uint8Array`/`DataView`, `node:zlib`, Web `DecompressionStream`, and a lightweight pure-JS RFC 1951 raw-deflate fallback with ZIP-bomb guards. Extracts embedded images from image-heavy `.pptx` decks for vision-capable models.
  - **Session-linked storage & cleanup**: Node JSONL sessions store parsed artifacts under `.orcha/parsed/<sessionId>/` without polluting source directories; SQLite, IndexedDB, and React Native store parsed text and inline file blobs directly inside `SessionDataStore` with automatic cleanup via `cleanupSessionParsedFiles`.
  - **Inline client file inputs**: Support `{ data: Uint8Array | ArrayBuffer | string, fileName, mimeType? }` in `AgentInput` for browser and mobile file uploads, plus exported `parseDocumentBytes`, `cleanupSessionParsedFiles`, and `assertSupportedLocalFile`.
  - **Live streaming with tools across all providers**: Stream text tokens live even when tools/actions are attached across Anthropic, OpenAI, Google Gemini, Vertex AI, DeepSeek, Bedrock, and Amarsia inference, while upfront-validating unsupported file types and binary archives before any provider API call.

## 1.0.1

### Patch Changes

- [#161](https://github.com/Amarsia/orcha/pull/161) [`6ea4c3c`](https://github.com/Amarsia/orcha/commit/6ea4c3cb947fe01de98a30a2b4d40ca9872939b6) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Isolate delegated subagent session storage and harden session ref hydration fidelity:

  - Scope each delegated child session's writes and `list()` to its own `sessionId` via `createScopedSessionDataHandle` with read-only parent fallback on `get()`/`resolvePath()`, preventing key collisions across parent, nested, and parallel sibling subagents.
  - Keep tool-less leaf subagents free of injected session workspace tools, parent storage key catalogs, inline input annotations, and `outputSchema` ref wrapping unless they actually receive an offloaded (`> 64 KB`) input.
  - Automatically strip leaked internal `_sessionRef` metadata fields during `hydrateSessionRefs` across tool arguments, `session_write` payloads, and final structured JSON outputs so strict `additionalProperties: false` schemas never fail.
  - Harden session workspace prompt instructions and truncated `session_read` hints to preserve exact expected parameter/output shapes (preventing invented `{ data: { ref } }` wrappers), retain full subagent context, and avoid redundant `session_read` loops.
  - Update Playground subagent storage inspection helpers (`_listSessionData`, `_getSessionData`, `_getSubagentSessionData`) to resolve child-scoped storage entries with parent fallback.

## 1.0.0

### Minor Changes

- [#159](https://github.com/Amarsia/orcha/pull/159) [`9838f7d`](https://github.com/Amarsia/orcha/commit/9838f7d81acd61a766c46eaa2e9606f1a661d10e) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add per-session storage inspection, expandable/collapsible JSONL payloads, inline and workspace-tab storage reference viewing, local timestamps across session headers and history items, and an expanded JSON composer in the Orcha Playground.

### Patch Changes

- Updated dependencies [[`9838f7d`](https://github.com/Amarsia/orcha/commit/9838f7d81acd61a766c46eaa2e9606f1a661d10e)]:
  - @orchajs/playground-ui@0.3.0

## 0.31.0

### Minor Changes

- [#157](https://github.com/Amarsia/orcha/pull/157) [`3af9fbf`](https://github.com/Amarsia/orcha/commit/3af9fbf9a6f932c41c95359344c1ca14a90bf50a) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add `CloudSessionDataStore` with cold-session hydration and durable outbox sync across Node, Browser, and React Native, plus battle-test support for Amarsia Model Gateway and Cloud Storage.

## 0.30.0

### Minor Changes

- [#154](https://github.com/Amarsia/orcha/pull/154) [`08c0816`](https://github.com/Amarsia/orcha/commit/08c0816955aa32c7b8ea20221bb7a42130713707) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add universal session-scoped data storage and `session://` reference protocol:

  - **Tiered Payload Offloading**: Automatically keeps payloads `< 2 KB` inline, writes `2 KB – 32 KB` payloads to session storage while keeping inline data, and offloads payloads `>= 32 KB` (action outputs, subagent outputs, large JSON inputs, and large final structured outputs) to `session://<key>` handles so the LLM context stays compact across multi-turn and multi-run (`session.resume()`) workflows.
  - **Universal `{ "ref": "session://<key>#/<pointer>" }` Protocol**: Models can pass stored payloads or nested JSON Pointer slices inline into local actions, client actions, MCP tools, subagents, and final `outputSchema` JSON responses without re-emitting large payloads. The runtime validates ref syntax/schemas pre-hydration, hydrates all refs transparently before returning or executing tools, and offers a self-healing retry turn if a model emits an invalid URI or JSON Pointer.
  - **Session Storage Tools & Cross-Platform Backends**: Adds built-in `session_read`, `session_write`, `session_list`, and `session_delete` workspace tools backed by `SessionDataStore` across Node JSONL, Node SQLite (`orchajs/sqlite`), Browser IndexedDB, React Native JSONL, and in-memory stores, plus `context.sessionData` inside local actions.
  - **Recoverable Unknown Tool Calls**: Returns an informative `isError: true` tool result with the list of available tools when a model calls an unavailable tool name instead of aborting the run.

## 0.29.3

### Patch Changes

- [#152](https://github.com/Amarsia/orcha/pull/152) [`9ff31a4`](https://github.com/Amarsia/orcha/commit/9ff31a4bb8f967ae935ce63a6f127a0e166d9a51) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Fix provider edge cases across Anthropic, AWS Bedrock, Google Gemini / Vertex AI, and OpenAI:

  - **Anthropic & AWS Bedrock**: Use adaptive thinking only for Claude 4.6+ models and fall back to budget-token thinking (`type: "enabled"`, `budget_tokens`) for Claude 3.7 / 4 / 4.5 models.
  - **Google GenAI & Vertex AI**: Omit `responseMimeType` and `responseJsonSchema` when combining JSON structured output with tool calling (guiding JSON format via system instructions instead) and surface `MALFORMED_FUNCTION_CALL` terminations as retryable `provider_error` failures.
  - **OpenAI**: Avoid crashing when tool-call arguments are truncated due to `incomplete_details.reason === "max_output_tokens"`.

## 0.29.2

### Patch Changes

- [#150](https://github.com/Amarsia/orcha/pull/150) [`b53e9a4`](https://github.com/Amarsia/orcha/commit/b53e9a4f042bd8095fce7611b615e4913311ad9f) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Recompile `orcha/` agent definitions in development and test runtimes instead of loading a stale `.orcha/dist/manifest.json` cache. Precompiled runtimes (`ORCHA_USE_BUILD=1`, `NODE_ENV=production`, or AWS Lambda) continue loading `.orcha/dist/manifest.json` directly.

## 0.29.1

### Patch Changes

- [#148](https://github.com/Amarsia/orcha/pull/148) [`bfaf270`](https://github.com/Amarsia/orcha/commit/bfaf270b7b7efc494dec27f4717c5125343f0614) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add banner asset, rewrite README for 1-shot LLM and framework onboarding, and add npm keywords and author metadata for package discoverability.

## 0.29.0

### Minor Changes

- [#146](https://github.com/Amarsia/orcha/pull/146) [`faa3daf`](https://github.com/Amarsia/orcha/commit/faa3dafbd71d44a5ce3d62ec39295b5dc9878689) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add configurable OpenTelemetry data capture controls, a redaction hook, and standard `OTEL_*` environment variable defaults:

  - Add `telemetry.otel.capture` (`{ content: false, actionIO: false, evaluationDetail: true }`) to opt into `gen_ai.input.messages` / `gen_ai.output.messages` and `gen_ai.tool.call.arguments` / `gen_ai.tool.call.result`, or suppress evaluation explanations/evidence while preserving privacy-safe defaults.
  - Add `telemetry.otel.redact(value, context)` to transform or strip captured attributes before export.
  - Support standard OpenTelemetry environment defaults (`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES`, `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT`), `telemetry.otel.serviceName` / `resourceAttributes`, and `telemetry: { otel: false }` to disable auto-configuration, with explicit config always taking precedence.
  - Document every resource, span, attribute, and event emitted per span type in `README.md`.

## 0.28.3

### Patch Changes

- [#144](https://github.com/Amarsia/orcha/pull/144) [`9ad79eb`](https://github.com/Amarsia/orcha/commit/9ad79eb53537b4a66bf65a50f9dced7664200464) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Optimize direct provider adapters and Amarsia Gateway client for lower latency, connection/credential reuse, and multi-turn prompt caching parity:

  - Add shared `ClientPool<T>` LRU pool and reuse SDK clients across turns and parallel subagents in `vertex-ai`, `google-genai`, and `bedrock`.
  - Map default and explicit reasoning levels to model-appropriate Gemini `thinkingConfig` (`thinkingLevel` for Gemini 3.x, `thinkingBudget` for Gemini 2.5.x, omitted for non-thinking models).
  - Add consistent provider request timeout handling (`src/providers/timeout.ts`) and improve transient retry/error classification.
  - Preserve Amarsia Gateway prompt-cache stability, file content handling, and parallel subagent execution reliability.

## 0.28.2

### Patch Changes

- [#142](https://github.com/Amarsia/orcha/pull/142) [`d38edd2`](https://github.com/Amarsia/orcha/commit/d38edd2f47b0cdf853432f0c222fe8a5d4f74784) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Align `run_agent` and `resume_agent` tool schemas with `agent.run({ content })` using a clear `content[]` block array supporting text, structured JSON (`{ type: "json", data }`), and multimodal file/URL/media blocks, while preserving backward compatibility for legacy `input` calls.

## 0.28.1

### Patch Changes

- [#140](https://github.com/Amarsia/orcha/pull/140) [`da0b33c`](https://github.com/Amarsia/orcha/commit/da0b33c4af550cdf8e16b05207bc9f44eb20606d) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Replace inline `type` import and export specifiers with statement-level `import type` and `export type` declarations so emitted `.d.ts` files remain compatible with older TypeScript compilers.

## 0.28.0

### Minor Changes

- [#138](https://github.com/Amarsia/orcha/pull/138) [`f4d706b`](https://github.com/Amarsia/orcha/commit/f4d706b3dad1e111c6a4d3555da037055110e90a) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add vendor-neutral OpenTelemetry GenAI tracing through a global provider or direct OTLP/HTTP endpoint, including model calls, tools, evaluations, errors, and linked subagent runs.

## 0.27.4

### Patch Changes

- [#136](https://github.com/Amarsia/orcha/pull/136) [`f9c395e`](https://github.com/Amarsia/orcha/commit/f9c395ef5c9ec1d1a6db7534b99360300f455c5e) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Keep unused optional features out of the default Node bundler graph.

  The compiler, provider adapters, QuickJS sandbox, MCP client, and SQLite implementation now load through runtime-only package boundaries when their corresponding feature is used. The default ESM and CommonJS entries remain compatible with zero-config `orcha.init()` while no longer requiring bundlers to resolve unused optional peers or native packages.

  Add an Edge-compatible export condition, preserve the existing lazy `NodeSqliteSessionStore` API, and add consumer-bundle regression coverage for ESM, CommonJS, and zero-config runtime execution.

## 0.27.3

### Patch Changes

- [#134](https://github.com/Amarsia/orcha/pull/134) [`8e21df2`](https://github.com/Amarsia/orcha/commit/8e21df248a698fc55676329a30cbe70511518264) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Support nested subagent chains and cycle detection across the compiler, runtime, and test runner.

  - When an agent is referenced as a subagent of another agent, automatically inherit its own declared `subagents` and `mcp` registrations (or allow inline nested `subagents` declarations).
  - Recursively instantiate nested `RuntimeAgent` subagent trees in `orcha.init()` and `orcha.runTests()`, and allow `subagentHistory()` / `subagentEvents()` to inspect descendant sessions across the hierarchy.
  - Detect and reject circular subagent chains (`A -> B -> C -> A`) at compile and initialization time.

## 0.27.2

### Patch Changes

- [#132](https://github.com/Amarsia/orcha/pull/132) [`fc689bb`](https://github.com/Amarsia/orcha/commit/fc689bbdb9f7cb9b82d0c8484bbe1492190294b3) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Preserve assistant messages and surface root-cause tool failures on structured output errors, and make Amarsia telemetry dispatch fully non-blocking.

  - When an `outputType: "json"` agent returns plain text or invalid JSON, persist the assistant `message.created` event and token usage first, include a preview of the model's response in the error message, and surface any preceding action or subagent failures from the run.
  - Distinguish action parameter validation errors from action `outputSchema` errors, surface real MCP tool error details when `isError` is returned, and safely parse non-JSON provider HTTP error bodies.
  - Make `withAmarsiaTelemetry` completely non-blocking on `append()` and dispatch terminal run telemetry immediately in the background without blocking behind in-flight `running` batches.

## 0.27.1

### Patch Changes

- [#130](https://github.com/Amarsia/orcha/pull/130) [`810a6b8`](https://github.com/Amarsia/orcha/commit/810a6b81de5063d196e4016e95d81e979cf8cf42) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Redact sensitive values from evaluation reasoning, telemetry, and project sync.

  Evaluation judges are instructed not to quote personal data, tax identifiers, financial figures, or secrets. Those values are also stripped from evaluation reasoning and evidence, run errors, and telemetry before they are stored or sent. Project sync now sends only the project directory name and removes credentials embedded in repository URLs.

## 0.27.0

### Minor Changes

- [#128](https://github.com/Amarsia/orcha/pull/128) [`2dbe2e9`](https://github.com/Amarsia/orcha/commit/2dbe2e9da80987c3ac909b79f205c0cb9f4ea765) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Enable zero-bundler-config initialization across Node.js, Next.js, React, and React Native/Expo, automatic `prebuild`/`predev` compilation hooks, and fix the CJS/ESM dual-package singleton hazard:

  - **Zero-config Node.js & Next.js server initialization**: `orcha.init()` compiles `orcha/` automatically on the spot when no precompiled `.orcha/dist/manifest.json` exists — including in production if `.orcha/dist/manifest.json` was not prebuilt and `orcha/` is deployed alongside the server.
  - **Zero-config Browser & React Native**: `orchajs init`, `orchajs dev`, `orchajs build`, and Node `orcha.init()` sync the compiled manifest directly into `orchajs`'s runtime manifest module (`compiled-manifest.js`) and `globalThis`, so `import { orcha } from "orchajs"` works in React, Next.js client components, and React Native / Expo with zero bundler configuration.
  - **Automatic framework target detection & lifecycle hooks**: `orchajs build` and `orchajs dev` auto-detect Next.js, Vite/React, and React Native/Expo targets from the project, and `orchajs init` wires `prebuild` and `predev` in `package.json` so `npm run build` and `npm run dev` compile Orcha automatically.
  - **Shared `globalThis` singletons**: Store `orcha` runtime singletons (`Symbol.for("orchajs.runtime")`), compiler hooks, runtime contexts, and build queues on `globalThis` so ESM (`dist/`) and CommonJS (`dist-cjs/`) always share the exact same state in the same Node process.

## 0.26.1

### Patch Changes

- [#126](https://github.com/Amarsia/orcha/pull/126) [`4fe97bb`](https://github.com/Amarsia/orcha/commit/4fe97bbcc0f6f0560a347533844954b29006861e) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Fix CJS/ESM dual-package singleton hazard during `buildProject()` across Next.js (`withOrcha`), Metro/Expo (`withOrchaMetro`), Webpack (`OrchaWebpackPlugin`), and esbuild (`orchaPlugin`) integrations by storing compiler hooks, the shared Node `orcha` singleton, runtime contexts, and build queues on `globalThis` via `Symbol.for(...)`, and resolving generated production runtime entry imports to the ESM `dist/` output when invoked from `dist-cjs/`.

## 0.26.0

### Minor Changes

- [#124](https://github.com/Amarsia/orcha/pull/124) [`fe3d3e3`](https://github.com/Amarsia/orcha/commit/fe3d3e3969dc9ce814ceb55a08286cfced6c486f) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add multimodal tool result contents for local and client actions.

  - Local actions can return `{ output, contents }` so structured JSON stays
    schema-validated while media and other content items are forwarded to the
    model.
  - Client action resumes accept optional `contents` alongside `output`, with the
    same envelope persisted in session events and provider adapters.
  - Propagate multimodal tool contents through Amarsia-managed inference for
    OpenAI, Anthropic, and Google, and surface a clear
    `unsupported_content_type` error when DeepSeek receives non-text contents.
  - Update AGENTS.md guidance and the playground `visualInspector` agent so the
    multimodal envelope is easy to exercise end to end.

## 0.25.0

### Minor Changes

- [#122](https://github.com/Amarsia/orcha/pull/122) [`a4d2b91`](https://github.com/Amarsia/orcha/commit/a4d2b9170f419dd0146e208b9b50bc4aba090afc) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add Amarsia-managed inference and durable local-first cloud session storage
  across Node.js, browser, Expo, and React Native runtimes.

  - Route model requests through the Amarsia Responses gateway with native
    streaming, structured output, tool calls, reasoning replay, usage metering,
    and build-time provider pruning.
  - Persist cloud sessions through an encrypted, retryable outbox with ordered
    conflict reconciliation, acknowledgement tracking, lifecycle flush APIs, and
    platform-specific durable queues.
  - Record run lifecycle telemetry from invocation start through completion,
    pause, or failure, preserving accumulated usage and actionable errors.
  - Normalize local and remote multimodal files, including PDF-only requests,
    across supported providers.
  - Keep runtime credentials optional during compilation so production builds can
    receive secrets only when the generated application starts.

## 0.24.0

### Minor Changes

- [#120](https://github.com/Amarsia/orcha/pull/120) [`7aabcc1`](https://github.com/Amarsia/orcha/commit/7aabcc13e58d582d372dc0590c6628091058d104) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add MCP client support for agents and subagents. Register named MCP folders directly on each agent, discover all server tools at runtime, and execute namespaced MCP tools through the durable provider tool loop. Streamable HTTP works across Node.js, browser, Expo, and React Native builds, while stdio is available for Node.js targets. The MCP SDK remains optional and is installed only for projects that configure MCP connections.

## 0.23.12

### Patch Changes

- [#118](https://github.com/Amarsia/orcha/pull/118) [`657419c`](https://github.com/Amarsia/orcha/commit/657419c6b90a7764f3a64e43ba3815572fd8efa0) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Automatically install the optional SDK required by each provider selected by an agent or enabled evaluation. Build, development, playground, run, test, and framework integration workflows now add only the missing provider dependencies using the project's package manager before compiling or loading the project. Add `orchajs` as the preferred CLI binary while retaining `orcha` as a backward-compatible alias.

## 0.23.11

### Patch Changes

- [#116](https://github.com/Amarsia/orcha/pull/116) [`6c0738c`](https://github.com/Amarsia/orcha/commit/6c0738cdbd1d3c66f90cee310327162d0a5344f5) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Make `npx orchajs init` a complete one-command setup for existing projects. It installs `orchajs` and development-only compiler and playground tooling with the detected package manager before creating the starter agent files.

## 0.23.10

### Patch Changes

- [#114](https://github.com/Amarsia/orcha/pull/114) [`72954e2`](https://github.com/Amarsia/orcha/commit/72954e231dad49fbcaa9fdb575ba67bbc149f4df) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Flush evaluation telemetry after durable evaluation results are recorded so short-lived and serverless requests report evaluation logs and metrics to Amarsia Analytics before `execution.evaluations` resolves.

## 0.23.9

### Patch Changes

- [#112](https://github.com/Amarsia/orcha/pull/112) [`9288263`](https://github.com/Amarsia/orcha/commit/928826352413d1f655f20c326c7ed98984dd9e05) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Ensure terminal telemetry is projected and dispatched before completed runs return, and make `flushTelemetry()` wait for pending projections so successful runs are not later marked as interrupted.

## 0.23.8

### Patch Changes

- [#110](https://github.com/Amarsia/orcha/pull/110) [`937a3a1`](https://github.com/Amarsia/orcha/commit/937a3a196ef909c932a72005f6920d277c10a01f) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Route playground startup failures through the CLI bootstrapper so missing or outdated development tooling is installed automatically. Require the compatible playground UI release before restarting the playground.

## 0.23.7

### Patch Changes

- [#108](https://github.com/Amarsia/orcha/pull/108) [`d36cb7e`](https://github.com/Amarsia/orcha/commit/d36cb7e6c3f3858f03fbfffacc149b7f2e298a0a) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Fix playground distribution and local CLI execution:

  - Publish the prebundled playground under collision-safe asset names, preventing replacement by the similarly named TypeScript `App.js` output on case-insensitive filesystems.
  - Mark the generated CLI entry point as executable after every build so workspace and file-based installations can run `npx orcha` without manual permission changes.

- Updated dependencies [[`d36cb7e`](https://github.com/Amarsia/orcha/commit/d36cb7e6c3f3858f03fbfffacc149b7f2e298a0a)]:
  - @orchajs/playground-ui@0.2.5

## 0.23.6

### Patch Changes

- [#106](https://github.com/Amarsia/orcha/pull/106) [`a70132d`](https://github.com/Amarsia/orcha/commit/a70132d64bdcfb8278d845f945b560438b08d8ee) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Generate session IDs with filesystem-safe `HH-MM-SS` timestamps so JSONL session storage works on Windows. Existing colon-based session IDs remain valid for backward compatibility.

## 0.23.5

### Patch Changes

- [#104](https://github.com/Amarsia/orcha/pull/104) [`ee45e5f`](https://github.com/Amarsia/orcha/commit/ee45e5fe5b375ad0e3d14f65b204e3412636c16c) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Require the Node 18-compatible playground UI release when automatically installing development tooling, preventing existing Yarn lockfiles from retaining the incompatible 0.2.3 release.

## 0.23.4

### Patch Changes

- [#102](https://github.com/Amarsia/orcha/pull/102) [`f5ca6e6`](https://github.com/Amarsia/orcha/commit/f5ca6e69a0dcc35def3c3037a5fdd7c7c772fa15) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Restore Node.js 18 and 20 installation compatibility by publishing the playground as prebundled browser assets. Playground UI libraries are now build-time dependencies and no longer install the unused Base Web, React Map GL, Mapbox, or Node 22-only JSON parser dependency tree in customer projects.

- Updated dependencies [[`f5ca6e6`](https://github.com/Amarsia/orcha/commit/f5ca6e69a0dcc35def3c3037a5fdd7c7c772fa15)]:
  - @orchajs/playground-ui@0.2.4

## 0.23.3

### Patch Changes

- [#100](https://github.com/Amarsia/orcha/pull/100) [`2ba7594`](https://github.com/Amarsia/orcha/commit/2ba75947fe3daed08fdcf0e555be6f0ae71802ab) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Install development-only playground tooling automatically on the first `orcha playground` run. The CLI detects npm, Yarn, pnpm, or Bun, records the tooling as development dependencies, and restarts the playground after installation.

  Deduplicate agents that are registered both at the project root and as subagents when syncing project metadata to Amarsia, so valid reusable-agent registries connect successfully and can ingest run telemetry.

  Keep the model's system context aligned with the actions available on every runtime turn, preventing agents from incorrectly skipping configured local actions after subagent calls.

## 0.23.2

### Patch Changes

- [#98](https://github.com/Amarsia/orcha/pull/98) [`9a49e87`](https://github.com/Amarsia/orcha/commit/9a49e87155f5e50e4bc9df18cf19cf99f2abd953) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Fix playground startup when the optional UI package is installed by resolving its ESM exports correctly. Ship the UI package with its React runtime dependencies so projects do not need to install them separately.

- Updated dependencies [[`9a49e87`](https://github.com/Amarsia/orcha/commit/9a49e87155f5e50e4bc9df18cf19cf99f2abd953)]:
  - @orchajs/playground-ui@0.2.3

## 0.23.1

### Patch Changes

- [#96](https://github.com/Amarsia/orcha/pull/96) [`f3ed653`](https://github.com/Amarsia/orcha/commit/f3ed653fca1e37152bb7d72818a5fbc997130424) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Discover and compile symlinked action, skill, and evaluation directories. The playground now also displays linked resources and connects enabled linked actions in the agent graph.

## 0.23.0

### Minor Changes

- [#94](https://github.com/Amarsia/orcha/pull/94) [`55353da`](https://github.com/Amarsia/orcha/commit/55353da0e8150ebc0d3174903d1edf015fb6a0b6) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Include privacy-safe evaluation outcomes, evaluator metadata, token usage, rubric scores, thresholds, reasoning, and evidence in Amarsia run telemetry.

## 0.22.0

### Minor Changes

- [#92](https://github.com/Amarsia/orcha/pull/92) [`f39382d`](https://github.com/Amarsia/orcha/commit/f39382d4eeb2160814e259c1b27419ef551fe9d9) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add privacy-safe asynchronous run telemetry for projects configured with an Amarsia key, including usage, latency, status, lineage, action execution details, and sanitized failure metadata across Node, browser, and React Native runtimes. Telemetry now incrementally projects each session after a single initial read, sends browser-safe payload sizes, retries delivery without delaying agent runs, heartbeats active runs so interrupted processes do not leave permanent running records, and provides `flushTelemetry()` for bounded short-lived runtime shutdowns. Provider network failures now preserve safe underlying diagnostics such as timeout, DNS, connection, and TLS causes instead of returning only `fetch failed`, and safe pre-connection failures receive one automatic retry.

## 0.21.0

### Minor Changes

- [#90](https://github.com/Amarsia/orcha/pull/90) [`363429e`](https://github.com/Amarsia/orcha/commit/363429e1d5b80901687a7c0b86312e9bb05b9822) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Run precompiled agents through the same `orchajs` import in Node, browsers,
  Next.js, Expo, and bare React Native. Add Vite, Webpack, Next.js, Expo, and
  Metro integrations, durable IndexedDB and AsyncStorage session stores,
  target-specific action compilation, and optional development-tool peers so
  production installs and client bundles exclude compiler, playground,
  platform-incompatible storage, and unselected provider dependencies.

## 0.20.3

### Patch Changes

- [#88](https://github.com/Amarsia/orcha/pull/88) [`df8bba8`](https://github.com/Amarsia/orcha/commit/df8bba839179c736f193a14fa65d7c6109fa8a94) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Document that manual and unbundled production workflows must include
  `.orcha/dist/**` in the final deployment artifact, including Serverless
  Framework package configuration and artifact verification steps.

## 0.20.2

### Patch Changes

- [#86](https://github.com/Amarsia/orcha/pull/86) [`bb00049`](https://github.com/Amarsia/orcha/commit/bb000497ba7d150aab3011a57563f1de356d7e71) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Emit a compiled runtime manifest from `orcha build` and load it automatically
  from normal `orchajs` imports in AWS Lambda and other production environments.
  This allows unbundled TypeScript deployments to omit agent source directories
  without recompiling agents at runtime.

## 0.20.1

### Patch Changes

- [#84](https://github.com/Amarsia/orcha/pull/84) [`15cc11d`](https://github.com/Amarsia/orcha/commit/15cc11dd55194abe654b8cfc1f973908b25e0b6c) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Prevent application bundlers from resolving optional QuickJS packages when a
  project uses the default native action runtime. Production sandbox builds still
  bundle QuickJS explicitly when the sandbox runtime is selected.

## 0.20.0

### Minor Changes

- [#82](https://github.com/Amarsia/orcha/pull/82) [`c3f5412`](https://github.com/Amarsia/orcha/commit/c3f541225c28772b15e86389ada094fb6b083e82) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add `orchajs/serverless`, which automatically composes Orcha into
  `serverless-esbuild` packaging and deployment builds while rejecting
  configurations that would ship the full development package.

## 0.19.0

### Minor Changes

- [#80](https://github.com/Amarsia/orcha/pull/80) [`6927ee4`](https://github.com/Amarsia/orcha/commit/6927ee45289c0ec364efa9073f8af09a768539f6) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Reduce default install and deployment weight by moving Bedrock, Google, SQLite,
  and QuickJS runtimes behind optional peer dependencies. Remove source maps from
  published builds, add package and provider bundle size budgets, and document
  production Serverless integration requirements.

## 0.18.0

### Minor Changes

- [#78](https://github.com/Amarsia/orcha/pull/78) [`1a97509`](https://github.com/Amarsia/orcha/commit/1a97509dcd8a5d7ed4656da64b5d74721c4f571c) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Support Node.js 18.20.8 as a compatibility runtime while continuing to
  recommend current LTS releases. Replace Node 20-only environment loading,
  abort-signal composition, and recursive file watching; emit Node 18-compatible
  ESM and CommonJS builds; and use Bedrock and SQLite dependency versions that
  install and run on Node 18. Keep the current Google SDK optional because its
  Google GenAI and Vertex AI adapters require Node 20 or newer.

## 0.17.0

### Minor Changes

- [#73](https://github.com/Amarsia/orcha/pull/73) [`efd2061`](https://github.com/Amarsia/orcha/commit/efd2061e226b6204e8437002be1d1bc8ca3c877a) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Publish the Orcha playground React UI as a shared package and have the Orcha playground bundle consume that package source.

## 0.16.0

### Minor Changes

- [#71](https://github.com/Amarsia/orcha/pull/71) [`acdf268`](https://github.com/Amarsia/orcha/commit/acdf2685489e07d95cfbc19ed159a937ec3e5cf8) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add Amarsia project sync support through `orcha.init({ amarsia: { key, endpoint } })`, sending sanitized structural project and agent metadata without credentials, prompts, instructions, test inputs, or action source.

## 0.15.1

### Patch Changes

- [#69](https://github.com/Amarsia/orcha/pull/69) [`3e8b2a0`](https://github.com/Amarsia/orcha/commit/3e8b2a0567e3df579aef1a67ff4b71f7d4febf51) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Point the legacy `main` package entry at the CommonJS build and advertise the
  ESM build through `module`. Older Jest and CommonJS resolvers that do not honor
  conditional exports now load Orcha without parsing ESM as CommonJS.

## 0.15.0

### Minor Changes

- [#67](https://github.com/Amarsia/orcha/pull/67) [`4ec4218`](https://github.com/Amarsia/orcha/commit/4ec4218625c842655270dc1c4b2e09f15dbfe8d0) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Publish a parallel CommonJS build and add `require` conditions for the main
  package, `orchajs/testing`, and `orchajs/esbuild` exports. TypeScript projects
  that compile to CommonJS can now import Orcha without package export errors.

## 0.14.0

### Minor Changes

- [#65](https://github.com/Amarsia/orcha/pull/65) [`a599cee`](https://github.com/Amarsia/orcha/commit/a599cee96c9887cb1c7a9c8383ecf1fc4f5e7ab1) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add an opt-in SQLite session store with JSONL migration and export commands.
  JSONL remains the default storage strategy.

## 0.13.0

### Minor Changes

- [#63](https://github.com/Amarsia/orcha/pull/63) [`22bf4f2`](https://github.com/Amarsia/orcha/commit/22bf4f2ab2b29be0e5d4a4c3d70f5673c1969990) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Auto-discover direct child folders under each agent's `actions`, `skills`, `tests`, and `evaluations` directories. Remove the skill, test, and evaluation registry files and their registration helpers. Every discovered item now supports optional `enabled: false` metadata so WIP folders can remain present without becoming active.

  Local actions now default to `execution: "local"`, and projects default to the native Node.js action runtime. Normal local actions no longer need an `execution` field or top-level `actions.runtime` configuration. Client execution and sandbox runtime remain explicit opt-ins.

  Update the built-in Playground, examples, create-orcha template, coding-agent skill, tests, and documentation for the simplified filesystem conventions. Disabled actions, skills, and evaluations remain visible as disabled in the Playground and are excluded from run graphs.

## 0.12.2

### Patch Changes

- [#61](https://github.com/Amarsia/orcha/pull/61) [`f602cc5`](https://github.com/Amarsia/orcha/commit/f602cc52d7ec857df06f0c74bd361f1f67180d30) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add an installable `orchajs` coding-agent skill with version-aware guidance for creating, configuring, testing, debugging, and operating Orcha agents. Include a self-contained framework reference for projects without a generated `orcha/AGENTS.md`, and document installation and updates through the open Skills CLI.

## 0.12.1

### Patch Changes

- [#59](https://github.com/Amarsia/orcha/pull/59) [`28c5c03`](https://github.com/Amarsia/orcha/commit/28c5c03f3e9976baafdd81e6c3923f3c12c27f04) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Preserve registered subagents when constructing isolated agent test runtimes. Tests that allow natural execution can now use `run_agent` normally and create linked durable child sessions instead of failing with an unavailable-action error. Playground session transcripts now show the underlying run error message directly beneath failed runs.

## 0.12.0

### Minor Changes

- [#57](https://github.com/Amarsia/orcha/pull/57) [`3aa1c70`](https://github.com/Amarsia/orcha/commit/3aa1c70acd459a856142e49480f79d46252a0bee) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Allow agent tests to combine mocked and live actions. Actions configured in a test continue to use deterministic mock responses, while unmocked local actions execute through their compiled runtime. Unmocked client actions are rejected because the test runner has no attached application client.

  Live-action warnings are included in terminal output, machine-readable reports, durable session events, and the Playground. Action expectations now capture both mocked client calls and live local calls.

  Test input can now reference a JSON file path relative to the test case directory. The referenced file is loaded as the normal agent input object, allowing large inputs to remain in reusable fixtures instead of being duplicated in `index.json`.

  Add a play button to test-case nodes in the Playground graph so individual tests can be started directly from the graph with loading and result status feedback.

## 0.11.0

### Minor Changes

- [#55](https://github.com/Amarsia/orcha/pull/55) [`4b0431f`](https://github.com/Amarsia/orcha/commit/4b0431fae72b39913c6be7e769a60c4982ee914f) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add the built-in `orcha playground` developer interface and migrate newly scaffolded projects to use it.

  The playground provides hot-reloaded agent discovery, instructions, actions, skills, evaluations, test execution, subagent configuration, run graphs, and a tabbed session workspace. Session transcripts render model Markdown and structured JSON, expose action, skill, evaluation, and subagent events, and allow navigation into child sessions.

  Session lists and open transcripts now update live when JSONL files change, including writes made by other processes. Running sessions display an activity indicator, evaluation rows expose their passed or failed result without expansion, transcripts follow the latest event automatically, and wide JSON or code content can be scrolled horizontally.

  The local playground server includes host and origin validation, mutation-token protection, paginated session APIs, and server-sent event streams for parent and subagent sessions. Playground UI dependencies remain development-only and are not included in user application bundles.

  `create-orcha` projects now use the built-in playground instead of shipping a separate frontend and server implementation.

## 0.10.0

### Minor Changes

- [#53](https://github.com/Amarsia/orcha/pull/53) [`6c0d217`](https://github.com/Amarsia/orcha/commit/6c0d2177156c8f4e527e9e7906cd59ec1a789fcc) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add `orcha playground`, a bundled localhost React and Base Web interface for
  exploring registered agents, source instructions, actions, skills,
  evaluations, model-backed tests, durable sessions, live execution events, and
  linked subagent transcripts.

  Include a dedicated subagent list tab and role-labelled, compact Cursor-style
  trace disclosures for model reasoning, tool responses, actions, skills,
  evaluations, and client waits.

  Render model reasoning and text responses as Markdown while preserving
  structured model output as formatted JSON.

  Add a per-agent topology graph connecting the main agent to its registered
  skills, test cases, actions, evaluations, and subagents, powered by React Flow
  with panning, zoom, fit-to-view, workflow edges, readable rectangular nodes,
  and a run-oriented hierarchy.

  Expose lineage-checked `agent.subagentEvents()` alongside
  `subagentHistory()` so observability interfaces can render a child's complete
  reasoning, action, skill, evaluation, and message timeline.

  The playground hot reloads `orcha/**`, reports invalid edits in the interface,
  loads credentials through the standalone CLI, and is excluded from production
  `orcha build` output.

  Protect paid model, action, and test execution routes with strict host and
  same-origin validation plus a per-process mutation token.

  Simplify new `create-orcha` projects to use the built-in playground instead of
  shipping and maintaining a generated server, HTML, CSS, frontend JavaScript,
  or playground build pipeline.

## 0.9.0

### Minor Changes

- [#51](https://github.com/Amarsia/orcha/pull/51) [`c640e49`](https://github.com/Amarsia/orcha/commit/c640e4957c7853627af0f427812e7a94d5d1641a) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Load `.env` from the project root for standalone Orcha CLI commands while
  preserving environment variables already supplied by the process. Library and
  production-bundle imports remain side-effect free and consume the host
  application's existing `process.env`.

  Report output-token exhaustion as an explicit failed run for both text and
  structured JSON agents. Truncated JSON is preserved as incomplete assistant
  content instead of being misreported as an invalid structured response, and
  the failure includes the output type and configured token limit.

  Improve human-readable `orcha run` output with a chronological execution
  trace, action and subagent statuses, child action summaries, and direct paths
  to every parent and subagent JSONL log. `--json` remains machine-readable.

## 0.8.0

### Minor Changes

- [#49](https://github.com/Amarsia/orcha/pull/49) [`6cf947e`](https://github.com/Amarsia/orcha/commit/6cf947e032984cd300df80b89d77c52b69067213) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Organize durable JSONL logs by agent and include a compact, sortable UTC timestamp
  in generated session IDs. Default Node storage now writes sessions to
  `.orcha/sessions/<agentName>/ses_<timestamp>_<uuid>.jsonl`, including test
  sessions and private subagent sessions. Existing flat session logs remain
  readable and resumable in their original location.

## 0.7.1

### Patch Changes

- [#47](https://github.com/Amarsia/orcha/pull/47) [`0d85800`](https://github.com/Amarsia/orcha/commit/0d8580052362535fa961b3f385cb175fa7d8a4ba) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Allow `run_agent` to accept the same text and multimodal content input as a
  normal agent run. Parent agents can forward local files, URLs, images, audio,
  video, and mixed content to linked child sessions. Local paths resolve from
  the configured Orcha project root without copying encoded bytes into tool
  arguments or logs.

## 0.7.0

### Minor Changes

- [#45](https://github.com/Amarsia/orcha/pull/45) [`605c6ff`](https://github.com/Amarsia/orcha/commit/605c6fffdc826a715587e166e48145b6c12c17ef) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add first-class local file and URL content inputs. Orcha now accepts
  `{ filePath }` and `{ url }` content, infers common MIME types, loads and
  encodes bytes only while constructing provider requests, and persists only
  local paths and MIME metadata in durable session history.

  Native actions now compile project-relative JavaScript and TypeScript imports,
  package imports, transitive dependencies, and Node.js built-ins into
  self-contained development and production runtimes.

## 0.6.2

### Patch Changes

- [#43](https://github.com/Amarsia/orcha/pull/43) [`afd3977`](https://github.com/Amarsia/orcha/commit/afd39778ce94984269ad1cc0eb4def18b47c8b3a) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Include actionable Bedrock tool-argument diagnostics with the sent tool
  definition, expected schema, received payload boundaries, size and hash, model
  and request identifiers, retry guidance, and the Orcha issue URL. Preserve
  structured provider error details in failed run results and durable session
  events.

## 0.6.1

### Patch Changes

- [#41](https://github.com/Amarsia/orcha/pull/41) [`0bd7319`](https://github.com/Amarsia/orcha/commit/0bd7319b55dc55f536dcb1da8792b7a7d912891a) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Compile native local actions for Node.js so trusted actions can import built-in
  modules such as `node:fs`, and configure the development playground and newly
  generated projects to use native action execution.

## 0.6.0

### Minor Changes

- [#39](https://github.com/Amarsia/orcha/pull/39) [`b242c9c`](https://github.com/Amarsia/orcha/commit/b242c9c4aa3356f5ca5d2ab7bfec57086c9ff688) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add first-class durable parent and subagent orchestration.

  Agents now declare a required human-readable `name` and may add an optional
  `description`.
  Top-level registrations may explicitly attach private subagents while the
  same agent can remain independently registered and accessible through
  `orcha.<agentName>`.

  Parent models receive built-in tools to start, continue, and inspect only the
  child sessions they initiated. Each child has an independent durable session
  linked to its parent, while the parent exposes
  `waiting_for_subagent` during synchronous child execution and receives child
  responses as normal tool results.

  Add lineage-checked `subagentHistory()`, explicit initiated, paused, resumed,
  completed, and failed lifecycle events, history projections, a configurable
  child-count limit that defaults to 10, and first-class `pause()` behavior.
  Parent pauses cascade through active children, abort provider streams, preserve
  partial assistant output, and resume as a new run with complete history.

  Update the project generator with a working parent/subagent example,
  subagent inspection endpoints and UI, complete documentation, and the
  compatible OrchaJS release range.

## 0.5.0

### Minor Changes

- [#36](https://github.com/Amarsia/orcha/pull/36) [`ff9d873`](https://github.com/Amarsia/orcha/commit/ff9d873bde4e18c197919c8cf25d252e9b2bee71) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Improve the Orcha development and inspection contract:

  - Add dedicated evaluator instructions so evaluations can keep a short human-facing description separate from the detailed judge prompt. Existing configurations continue to use `description` as a fallback.
  - Add `agent.events()` for paginated access to canonical durable session events through the configured storage adapter, allowing observability and debugging interfaces to remain independent of JSONL or any other persistence strategy.
  - Add `listTests()` discovery with complete registered test definitions for development interfaces.
  - Report an explicit OpenAI error when structured output exhausts `max_output_tokens` before producing valid JSON.

## 0.4.0

### Minor Changes

- [#34](https://github.com/Amarsia/orcha/pull/34) [`a44d38c`](https://github.com/Amarsia/orcha/commit/a44d38c157624989f887b3226404eaaa8a66f489) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add a lightweight, agent-friendly Orcha CLI.

  `orcha init` now safely creates a minimal registered agent and a comprehensive
  `AGENTS.md` construction reference. The generated guide documents every
  registry, provider, agent, action, skill, test, evaluation, and local-runtime
  option; explains compilation, durable execution, replay, and context
  projection; and specifies the exact payload stored for every JSONL event.

  `orcha dev` performs offline registry validation and watches agent files,
  `orcha run` executes or resumes a selected agent, and `orcha test` runs all
  tests or a selected agent or case. Run and test commands support
  machine-readable JSON output for automation and coding agents.

  Client and mocked test action results also preserve the documented `isError`
  marker when results are persisted and returned to providers.

## 0.3.0

### Minor Changes

- [#32](https://github.com/Amarsia/orcha/pull/32) [`ebaa5c0`](https://github.com/Amarsia/orcha/commit/ebaa5c0ebab2845d4abe51fe9ab52c70e9fa1bf3) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add registered LLM-judged agent evaluations.

  Agents can register evaluation folders through `evaluations/index.js`. Each
  evaluation defines its judge provider and model alongside predefined metrics
  and score thresholds. Enabled evaluations score the cumulative durable session
  after every completed run and return normalized scores, reasoning, evidence,
  usage, and pass status separately from the agent result.

  Evaluation lifecycle and results are persisted as durable session events.
  Registered evaluations also run during agent tests, where judge errors and
  missed metric thresholds fail the test without changing production agent
  completion semantics.

### Patch Changes

- [#32](https://github.com/Amarsia/orcha/pull/32) [`ebaa5c0`](https://github.com/Amarsia/orcha/commit/ebaa5c0ebab2845d4abe51fe9ab52c70e9fa1bf3) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Run registered agent evaluations asynchronously.

  Completed agent runs now resolve `execution.result` without waiting for LLM
  judges. Applications can optionally await `execution.evaluations`, while agent
  tests continue to await all registered evaluations and enforce their metric
  thresholds. Evaluation lifecycle events and results remain durably persisted
  in the session log.

## 0.2.0

### Minor Changes

- [#30](https://github.com/Amarsia/orcha/pull/30) [`e1f873c`](https://github.com/Amarsia/orcha/commit/e1f873c6cbc3f1b7e8f275442b55cdf78e704083) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add registered, lazily loaded agent skills.

  Agents can register skill folders through `skills/index.js`. Each skill keeps
  compact discovery metadata in `index.json` and detailed procedures in
  `instructions.md`. Orcha exposes the catalog through the provider-neutral
  model contract and handles `load_skill` internally without executing local
  code or pausing for client action results.

  Loaded skills are recorded as session-scoped `skill.loaded` events and remain
  active across durable `resume()` calls and provider changes. Production
  bundles include only explicitly registered skills.

## 0.1.0

### Minor Changes

- [#26](https://github.com/Amarsia/orcha/pull/26) [`b45c3c7`](https://github.com/Amarsia/orcha/commit/b45c3c7b3085bb1e9f68a8fdc6d43c0b667d8d74) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add filesystem-convention tests for compiled agents.

  Agents can register case folders through `tests/index.js`. Each JSON test case
  defines an input, simulated responses for the agent's complete action set, and
  deterministic status, output, text, and action-call expectations. Missing or
  unknown actions fail validation so tests cannot silently execute undeclared or
  real action implementations.

  The new `runTests()` API from `orchajs/testing` executes registered cases
  through the same durable `run()` and `resume()` lifecycle used by applications.
  Local and client actions are simulated through client-action pauses, while
  complete JSONL logs are retained in an isolated test-run directory. Reports
  include assertion details, usage, duration, and session IDs.

  `orcha build` now runs the registered agent test suite before producing a
  bundle and aborts when a test fails.

- [#24](https://github.com/Amarsia/orcha/pull/24) [`425f1e6`](https://github.com/Amarsia/orcha/commit/425f1e6e111e6bbdda49452108d15453f0a18430) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add Amazon Bedrock as a built-in provider through AWS's ConverseStream API.

  Agents can select `"bedrock"` and provide a Bedrock model ID, inference-profile
  ID, or ARN while retaining the same Orcha run, streaming, session, action, and
  resume APIs used by every other provider. The adapter uses Bedrock's common
  message and tool contract so compatible Claude, Nova, Llama, Mistral, Cohere,
  and other hosted model families can share one integration.

  Bedrock uses the standard AWS credential chain by default, including local AWS
  profiles, environment credentials, container credentials, and attached IAM
  roles. Applications can alternatively provide an access key, secret key, and
  optional session token explicitly.

  The adapter normalizes streamed text, reasoning text and signatures, fragmented
  tool inputs, tool results, structured JSON output, cache usage, finish reasons,
  and provider errors. User-supplied reasoning effort values are forwarded
  unchanged for adaptive-thinking Anthropic models.

  Production builds include the AWS SDK and credential chain only when a compiled
  agent uses Bedrock. A security-compliance scenario is included in the
  development playground.

- [#18](https://github.com/Amarsia/orcha/pull/18) [`867eb34`](https://github.com/Amarsia/orcha/commit/867eb348aecb5fdc21ab56cc8d75e790893955cd) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add DeepSeek as a built-in provider through its official Chat Completions API.

  Agents can select `"deepseek"` while retaining the same Orcha run, streaming,
  session, action, and resume APIs used by every other provider. The adapter
  normalizes streamed text, plaintext reasoning, fragmented function calls,
  tool results, JSON output, token usage, cache usage, finish reasons, and
  provider errors.

  When `reasoningLevel` is configured, its value is forwarded unchanged as
  DeepSeek's `reasoning_effort` and thinking mode is enabled. DeepSeek reasoning
  content is stored as normalized text and replayed in subsequent tool and
  conversation turns as required by the provider.

  DeepSeek currently accepts text input and text or JSON agent output through
  Orcha. Unsupported multimodal input and direct image or audio output fail
  explicitly instead of being silently transformed.

  Production builds include the DeepSeek adapter only when a compiled agent uses
  it. A DeepSeek Reasoner incident-analysis scenario is included in the
  development playground.

- [#9](https://github.com/Amarsia/orcha/pull/9) [`dda9613`](https://github.com/Amarsia/orcha/commit/dda961364c8e7eb6da5a308303876316a592d88e) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Expand the OrchaJS runtime with durable agent sessions and local actions.

  - Support client-action pausing and tool-result submission through `resume()`.
  - Add multimodal input, immutable prompt variables, session names, and metadata.
  - Add agent-scoped `get()`, `history()`, `list()`, and `update()` session APIs.
  - Add standardized Orcha errors and sanitized public session history.
  - Stream cumulative model output snapshots while preserving a final result promise.
  - Compile and hash filesystem-defined local actions during project builds.
  - Add explicit native and isolated QuickJS sandbox action runtimes.
  - Exclude QuickJS from native production bundles.

- [#1](https://github.com/Amarsia/orcha/pull/1) [`bfdb9eb`](https://github.com/Amarsia/orcha/commit/bfdb9eb488311218fe8d326ca17612b264313007) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add the first OrchaJS alpha foundation: filesystem agent compilation, an
  Anthropic runtime, durable JSONL sessions, structured outputs, and automatic
  esbuild production integration.

- [#16](https://github.com/Amarsia/orcha/pull/16) [`7101aca`](https://github.com/Amarsia/orcha/commit/7101aca18c26cca44e0a10998efd6add902b98ae) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add Google GenAI as a built-in provider using Google's official `@google/genai`
  SDK and the Gemini Developer API.

  Agents can now select `"googlegenai"` without changing Orcha's run, streaming,
  session, action, or resume APIs. The adapter translates Orcha's normalized
  messages, Gemini Files API and inline multimodal inputs, function declarations,
  function calls and results, JSON Schema output, token usage, finish reasons,
  and streamed text.

  Google reasoning levels are forwarded unchanged to Gemini's `thinkingLevel`
  field. Returned reasoning text and opaque thought signatures are persisted so
  durable tool loops can replay Gemini responses correctly, while ordinary text
  messages remain provider-neutral. Sessions can continue across Anthropic,
  OpenAI, and Google models through the same normalized context projection.

  Direct image and audio agent outputs remain explicit unsupported capabilities.
  Gemini media input accepts base64 data URIs, Gemini Files API URIs, and Google
  Cloud Storage URIs; arbitrary public URLs must be uploaded to Gemini Files
  before use.

  Production compilation now includes only the provider adapters selected by the
  project's compiled agents, so applications that do not use Google do not bundle
  the Google SDK or its dependencies.

- [#12](https://github.com/Amarsia/orcha/pull/12) [`8cbdb7d`](https://github.com/Amarsia/orcha/commit/8cbdb7d21fe7de2150321ef5b059e558e7a3b0b3) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add a provider-neutral runtime contract for built-in model adapters.

  - Normalize messages, reasoning, tool calls, tool results, streaming, usage, stop reasons, and errors before they reach the runtime.
  - Move Anthropic request and response translation behind the built-in provider adapter boundary.
  - Persist provider-neutral assistant and tool messages while retaining compatibility with existing Anthropic-shaped session logs.
  - Reject unsupported provider capabilities explicitly instead of silently degrading behavior.

- [#14](https://github.com/Amarsia/orcha/pull/14) [`fe75f01`](https://github.com/Amarsia/orcha/commit/fe75f01fd03e560647110a27df86287244a02123) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add OpenAI as a built-in provider through the Responses API.

  - Register OpenAI with the compiler and built-in provider dispatcher so agents can select `"provider": "openai"` without changing runtime APIs.
  - Translate text, image, and file inputs plus assistant history through the provider-neutral message contract.
  - Support local and client function calls, function results, multi-round tool execution, durable pause/resume, and provider-independent session logs.
  - Stream cumulative text snapshots from OpenAI server-sent events while preserving the normalized final result promise.
  - Support strict JSON Schema output with Orcha's existing structured-output validation.
  - Pass user-supplied reasoning effort strings through unchanged, request readable reasoning summaries when configured, and persist normalized summaries with opaque replay data.
  - Normalize response IDs, completion reasons, input/output/reasoning/cache token usage, refusals, API errors, and incomplete responses.
  - Return a retryable failed run when a model exhausts its output-token budget instead of reporting an empty successful result.
  - Preserve provider provenance so durable sessions can continue after switching models or providers.
  - Share a robust server-sent event parser across the Anthropic and OpenAI adapters.
  - Add integration coverage for streaming, multimodal input, structured output, reasoning, tool execution, token exhaustion, and cross-provider continuation.

- [#22](https://github.com/Amarsia/orcha/pull/22) [`3db236c`](https://github.com/Amarsia/orcha/commit/3db236ce6cb545c839537622e9aa6931a68f01de) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Request and persist provider-returned reasoning text without enabling
  reasoning by default.

  Google GenAI and Vertex AI now request thought summaries without overriding
  the model's reasoning level. OpenAI requests automatic reasoning summaries and
  replay metadata without setting an effort level.

  Anthropic and DeepSeek continue to enable reasoning only when an agent supplies
  `reasoningLevel`. User-supplied values pass through unchanged. Every adapter
  stores reasoning text whenever its provider returns it, allowing reasoning
  token usage to be matched with the available provider-exposed explanation.

- [#20](https://github.com/Amarsia/orcha/pull/20) [`82b2a38`](https://github.com/Amarsia/orcha/commit/82b2a38126501cac433bb6190dcf24bd3d74b88b) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add Vertex AI as a built-in provider using Google's official `@google/genai`
  Node SDK.

  Vertex agents use the same normalized messages, streaming snapshots, reasoning,
  function calls, structured output, usage, durable sessions, and cross-provider
  continuation contract as Gemini Developer API agents. Both Google backends now
  share one Gemini protocol implementation instead of maintaining duplicate
  request and response translations.

  Configure Vertex with a Google Cloud project and location. Authentication uses
  Google Application Default Credentials by default, including credentials
  provided through `GOOGLE_APPLICATION_CREDENTIALS`. Service-account
  `clientEmail` and `privateKey` values can instead be supplied explicitly in the
  provider configuration.

  Production compilation includes the Node SDK and Google Cloud authentication
  dependencies only when a compiled agent selects `"vertexai"`. Other provider
  bundles remain unaffected.

  The development playground includes a Vertex-powered payment-risk agent with a
  sandboxed transaction lookup.

### Patch Changes

- [#26](https://github.com/Amarsia/orcha/pull/26) [`b45c3c7`](https://github.com/Amarsia/orcha/commit/b45c3c7b3085bb1e9f68a8fdc6d43c0b667d8d74) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Make agent test outcomes visible and durable. Build output now lists every
  registered test with its status, duration, and session ID. Test executions use
  `ses_test_` session IDs, write alongside normal session JSONL files, and append
  a `test.completed` event containing the suite identity and assertion results.

## 0.1.0-next.9

### Minor Changes

- [#26](https://github.com/Amarsia/orcha/pull/26) [`b45c3c7`](https://github.com/Amarsia/orcha/commit/b45c3c7b3085bb1e9f68a8fdc6d43c0b667d8d74) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add filesystem-convention tests for compiled agents.

  Agents can register case folders through `tests/index.js`. Each JSON test case
  defines an input, simulated responses for the agent's complete action set, and
  deterministic status, output, text, and action-call expectations. Missing or
  unknown actions fail validation so tests cannot silently execute undeclared or
  real action implementations.

  The new `runTests()` API from `orchajs/testing` executes registered cases
  through the same durable `run()` and `resume()` lifecycle used by applications.
  Local and client actions are simulated through client-action pauses, while
  complete JSONL logs are retained in an isolated test-run directory. Reports
  include assertion details, usage, duration, and session IDs.

  `orcha build` now runs the registered agent test suite before producing a
  bundle and aborts when a test fails.

### Patch Changes

- [#26](https://github.com/Amarsia/orcha/pull/26) [`b45c3c7`](https://github.com/Amarsia/orcha/commit/b45c3c7b3085bb1e9f68a8fdc6d43c0b667d8d74) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Make agent test outcomes visible and durable. Build output now lists every
  registered test with its status, duration, and session ID. Test executions use
  `ses_test_` session IDs, write alongside normal session JSONL files, and append
  a `test.completed` event containing the suite identity and assertion results.

## 0.1.0-next.8

### Minor Changes

- [#24](https://github.com/Amarsia/orcha/pull/24) [`425f1e6`](https://github.com/Amarsia/orcha/commit/425f1e6e111e6bbdda49452108d15453f0a18430) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add Amazon Bedrock as a built-in provider through AWS's ConverseStream API.

  Agents can select `"bedrock"` and provide a Bedrock model ID, inference-profile
  ID, or ARN while retaining the same Orcha run, streaming, session, action, and
  resume APIs used by every other provider. The adapter uses Bedrock's common
  message and tool contract so compatible Claude, Nova, Llama, Mistral, Cohere,
  and other hosted model families can share one integration.

  Bedrock uses the standard AWS credential chain by default, including local AWS
  profiles, environment credentials, container credentials, and attached IAM
  roles. Applications can alternatively provide an access key, secret key, and
  optional session token explicitly.

  The adapter normalizes streamed text, reasoning text and signatures, fragmented
  tool inputs, tool results, structured JSON output, cache usage, finish reasons,
  and provider errors. User-supplied reasoning effort values are forwarded
  unchanged for adaptive-thinking Anthropic models.

  Production builds include the AWS SDK and credential chain only when a compiled
  agent uses Bedrock. A security-compliance scenario is included in the
  development playground.

## 0.1.0-next.7

### Minor Changes

- [#22](https://github.com/Amarsia/orcha/pull/22) [`3db236c`](https://github.com/Amarsia/orcha/commit/3db236ce6cb545c839537622e9aa6931a68f01de) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Request and persist provider-returned reasoning text without enabling
  reasoning by default.

  Google GenAI and Vertex AI now request thought summaries without overriding
  the model's reasoning level. OpenAI requests automatic reasoning summaries and
  replay metadata without setting an effort level.

  Anthropic and DeepSeek continue to enable reasoning only when an agent supplies
  `reasoningLevel`. User-supplied values pass through unchanged. Every adapter
  stores reasoning text whenever its provider returns it, allowing reasoning
  token usage to be matched with the available provider-exposed explanation.

## 0.1.0-next.6

### Minor Changes

- [#20](https://github.com/Amarsia/orcha/pull/20) [`82b2a38`](https://github.com/Amarsia/orcha/commit/82b2a38126501cac433bb6190dcf24bd3d74b88b) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add Vertex AI as a built-in provider using Google's official `@google/genai`
  Node SDK.

  Vertex agents use the same normalized messages, streaming snapshots, reasoning,
  function calls, structured output, usage, durable sessions, and cross-provider
  continuation contract as Gemini Developer API agents. Both Google backends now
  share one Gemini protocol implementation instead of maintaining duplicate
  request and response translations.

  Configure Vertex with a Google Cloud project and location. Authentication uses
  Google Application Default Credentials by default, including credentials
  provided through `GOOGLE_APPLICATION_CREDENTIALS`. Service-account
  `clientEmail` and `privateKey` values can instead be supplied explicitly in the
  provider configuration.

  Production compilation includes the Node SDK and Google Cloud authentication
  dependencies only when a compiled agent selects `"vertexai"`. Other provider
  bundles remain unaffected.

  The development playground includes a Vertex-powered payment-risk agent with a
  sandboxed transaction lookup.

## 0.1.0-next.5

### Minor Changes

- [#18](https://github.com/Amarsia/orcha/pull/18) [`867eb34`](https://github.com/Amarsia/orcha/commit/867eb348aecb5fdc21ab56cc8d75e790893955cd) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add DeepSeek as a built-in provider through its official Chat Completions API.

  Agents can select `"deepseek"` while retaining the same Orcha run, streaming,
  session, action, and resume APIs used by every other provider. The adapter
  normalizes streamed text, plaintext reasoning, fragmented function calls,
  tool results, JSON output, token usage, cache usage, finish reasons, and
  provider errors.

  When `reasoningLevel` is configured, its value is forwarded unchanged as
  DeepSeek's `reasoning_effort` and thinking mode is enabled. DeepSeek reasoning
  content is stored as normalized text and replayed in subsequent tool and
  conversation turns as required by the provider.

  DeepSeek currently accepts text input and text or JSON agent output through
  Orcha. Unsupported multimodal input and direct image or audio output fail
  explicitly instead of being silently transformed.

  Production builds include the DeepSeek adapter only when a compiled agent uses
  it. A DeepSeek Reasoner incident-analysis scenario is included in the
  development playground.

## 0.1.0-next.4

### Minor Changes

- [#16](https://github.com/Amarsia/orcha/pull/16) [`7101aca`](https://github.com/Amarsia/orcha/commit/7101aca18c26cca44e0a10998efd6add902b98ae) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add Google GenAI as a built-in provider using Google's official `@google/genai`
  SDK and the Gemini Developer API.

  Agents can now select `"googlegenai"` without changing Orcha's run, streaming,
  session, action, or resume APIs. The adapter translates Orcha's normalized
  messages, Gemini Files API and inline multimodal inputs, function declarations,
  function calls and results, JSON Schema output, token usage, finish reasons,
  and streamed text.

  Google reasoning levels are forwarded unchanged to Gemini's `thinkingLevel`
  field. Returned reasoning text and opaque thought signatures are persisted so
  durable tool loops can replay Gemini responses correctly, while ordinary text
  messages remain provider-neutral. Sessions can continue across Anthropic,
  OpenAI, and Google models through the same normalized context projection.

  Direct image and audio agent outputs remain explicit unsupported capabilities.
  Gemini media input accepts base64 data URIs, Gemini Files API URIs, and Google
  Cloud Storage URIs; arbitrary public URLs must be uploaded to Gemini Files
  before use.

  Production compilation now includes only the provider adapters selected by the
  project's compiled agents, so applications that do not use Google do not bundle
  the Google SDK or its dependencies.

## 0.1.0-next.3

### Minor Changes

- [#14](https://github.com/Amarsia/orcha/pull/14) [`fe75f01`](https://github.com/Amarsia/orcha/commit/fe75f01fd03e560647110a27df86287244a02123) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add OpenAI as a built-in provider through the Responses API.

  - Register OpenAI with the compiler and built-in provider dispatcher so agents can select `"provider": "openai"` without changing runtime APIs.
  - Translate text, image, and file inputs plus assistant history through the provider-neutral message contract.
  - Support local and client function calls, function results, multi-round tool execution, durable pause/resume, and provider-independent session logs.
  - Stream cumulative text snapshots from OpenAI server-sent events while preserving the normalized final result promise.
  - Support strict JSON Schema output with Orcha's existing structured-output validation.
  - Pass user-supplied reasoning effort strings through unchanged, request readable reasoning summaries when configured, and persist normalized summaries with opaque replay data.
  - Normalize response IDs, completion reasons, input/output/reasoning/cache token usage, refusals, API errors, and incomplete responses.
  - Return a retryable failed run when a model exhausts its output-token budget instead of reporting an empty successful result.
  - Preserve provider provenance so durable sessions can continue after switching models or providers.
  - Share a robust server-sent event parser across the Anthropic and OpenAI adapters.
  - Add integration coverage for streaming, multimodal input, structured output, reasoning, tool execution, token exhaustion, and cross-provider continuation.

## 0.1.0-next.2

### Minor Changes

- [#12](https://github.com/Amarsia/orcha/pull/12) [`8cbdb7d`](https://github.com/Amarsia/orcha/commit/8cbdb7d21fe7de2150321ef5b059e558e7a3b0b3) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add a provider-neutral runtime contract for built-in model adapters.

  - Normalize messages, reasoning, tool calls, tool results, streaming, usage, stop reasons, and errors before they reach the runtime.
  - Move Anthropic request and response translation behind the built-in provider adapter boundary.
  - Persist provider-neutral assistant and tool messages while retaining compatibility with existing Anthropic-shaped session logs.
  - Reject unsupported provider capabilities explicitly instead of silently degrading behavior.

## 0.1.0-next.1

### Minor Changes

- [#9](https://github.com/Amarsia/orcha/pull/9) [`dda9613`](https://github.com/Amarsia/orcha/commit/dda961364c8e7eb6da5a308303876316a592d88e) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Expand the OrchaJS runtime with durable agent sessions and local actions.

  - Support client-action pausing and tool-result submission through `resume()`.
  - Add multimodal input, immutable prompt variables, session names, and metadata.
  - Add agent-scoped `get()`, `history()`, `list()`, and `update()` session APIs.
  - Add standardized Orcha errors and sanitized public session history.
  - Compile and hash filesystem-defined local actions during project builds.
  - Add explicit native and isolated QuickJS sandbox action runtimes.
  - Exclude QuickJS from native production bundles.

## 0.1.0-next.0

### Minor Changes

- [#1](https://github.com/Amarsia/orcha/pull/1) [`bfdb9eb`](https://github.com/Amarsia/orcha/commit/bfdb9eb488311218fe8d326ca17612b264313007) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add the first OrchaJS alpha foundation: filesystem agent compilation, an
  Anthropic runtime, durable JSONL sessions, structured outputs, and automatic
  esbuild production integration.
