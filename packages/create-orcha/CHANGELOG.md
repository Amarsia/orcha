# create-orcha

## 0.4.8

### Patch Changes

- [#190](https://github.com/Amarsia/orcha/pull/190) [`e35a126`](https://github.com/Amarsia/orcha/commit/e35a12622c1ff6f12713a39179f548c9d705cfe9) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Each action is now compiled once into `.orcha/dist/actions` and loads its libraries from `node_modules`, which makes builds much smaller. Existing sessions keep working.

  In browser and React Native builds that minify, functions and classes inside actions can now be renamed. Use `instanceof` instead of comparing names.

  If your own deploy script copies only `manifest.json`, copy the whole `.orcha/dist` directory instead.

  `create-orcha` now starts new projects on the current OrchaJS and playground versions.

## 0.4.7

### Patch Changes

- [`c5793d4`](https://github.com/Amarsia/orcha/commit/c5793d48176c17b99194772e3d5ae66714de2026) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Document per-agent `runLimits` and related 1.2–1.4 settings in AGENTS.md, and install compiler tools as app dependencies in the README.

## 0.4.6

### Patch Changes

- [#148](https://github.com/Amarsia/orcha/pull/148) [`bfaf270`](https://github.com/Amarsia/orcha/commit/bfaf270b7b7efc494dec27f4717c5125343f0614) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add banner asset, rewrite README for 1-shot LLM and framework onboarding, and add npm keywords and author metadata for package discoverability.

## 0.4.5

### Patch Changes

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

## 0.4.4

### Patch Changes

- [#118](https://github.com/Amarsia/orcha/pull/118) [`657419c`](https://github.com/Amarsia/orcha/commit/657419c6b90a7764f3a64e43ba3815572fd8efa0) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Automatically install the optional SDK required by each provider selected by an agent or enabled evaluation. Build, development, playground, run, test, and framework integration workflows now add only the missing provider dependencies using the project's package manager before compiling or loading the project. Add `orchajs` as the preferred CLI binary while retaining `orcha` as a backward-compatible alias.

## 0.4.3

### Patch Changes

- [#90](https://github.com/Amarsia/orcha/pull/90) [`363429e`](https://github.com/Amarsia/orcha/commit/363429e1d5b80901687a7c0b86312e9bb05b9822) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Run precompiled agents through the same `orchajs` import in Node, browsers,
  Next.js, Expo, and bare React Native. Add Vite, Webpack, Next.js, Expo, and
  Metro integrations, durable IndexedDB and AsyncStorage session stores,
  target-specific action compilation, and optional development-tool peers so
  production installs and client bundles exclude compiler, playground,
  platform-incompatible storage, and unselected provider dependencies.

## 0.4.2

### Patch Changes

- [#88](https://github.com/Amarsia/orcha/pull/88) [`df8bba8`](https://github.com/Amarsia/orcha/commit/df8bba839179c736f193a14fa65d7c6109fa8a94) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Document that manual and unbundled production workflows must include
  `.orcha/dist/**` in the final deployment artifact, including Serverless
  Framework package configuration and artifact verification steps.

## 0.4.1

### Patch Changes

- [#78](https://github.com/Amarsia/orcha/pull/78) [`1a97509`](https://github.com/Amarsia/orcha/commit/1a97509dcd8a5d7ed4656da64b5d74721c4f571c) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Support Node.js 18.20.8 as a compatibility runtime while continuing to
  recommend current LTS releases. Replace Node 20-only environment loading,
  abort-signal composition, and recursive file watching; emit Node 18-compatible
  ESM and CommonJS builds; and use Bedrock and SQLite dependency versions that
  install and run on Node 18. Keep the current Google SDK optional because its
  Google GenAI and Vertex AI adapters require Node 20 or newer.

## 0.4.0

### Minor Changes

- [#63](https://github.com/Amarsia/orcha/pull/63) [`22bf4f2`](https://github.com/Amarsia/orcha/commit/22bf4f2ab2b29be0e5d4a4c3d70f5673c1969990) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Auto-discover direct child folders under each agent's `actions`, `skills`, `tests`, and `evaluations` directories. Remove the skill, test, and evaluation registry files and their registration helpers. Every discovered item now supports optional `enabled: false` metadata so WIP folders can remain present without becoming active.

  Local actions now default to `execution: "local"`, and projects default to the native Node.js action runtime. Normal local actions no longer need an `execution` field or top-level `actions.runtime` configuration. Client execution and sandbox runtime remain explicit opt-ins.

  Update the built-in Playground, examples, create-orcha template, coding-agent skill, tests, and documentation for the simplified filesystem conventions. Disabled actions, skills, and evaluations remain visible as disabled in the Playground and are excluded from run graphs.

## 0.3.1

### Patch Changes

- [#57](https://github.com/Amarsia/orcha/pull/57) [`3aa1c70`](https://github.com/Amarsia/orcha/commit/3aa1c70acd459a856142e49480f79d46252a0bee) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Allow agent tests to combine mocked and live actions. Actions configured in a test continue to use deterministic mock responses, while unmocked local actions execute through their compiled runtime. Unmocked client actions are rejected because the test runner has no attached application client.

  Live-action warnings are included in terminal output, machine-readable reports, durable session events, and the Playground. Action expectations now capture both mocked client calls and live local calls.

  Test input can now reference a JSON file path relative to the test case directory. The referenced file is loaded as the normal agent input object, allowing large inputs to remain in reusable fixtures instead of being duplicated in `index.json`.

  Add a play button to test-case nodes in the Playground graph so individual tests can be started directly from the graph with loading and result status feedback.

## 0.3.0

### Minor Changes

- [#55](https://github.com/Amarsia/orcha/pull/55) [`4b0431f`](https://github.com/Amarsia/orcha/commit/4b0431fae72b39913c6be7e769a60c4982ee914f) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add the built-in `orcha playground` developer interface and migrate newly scaffolded projects to use it.

  The playground provides hot-reloaded agent discovery, instructions, actions, skills, evaluations, test execution, subagent configuration, run graphs, and a tabbed session workspace. Session transcripts render model Markdown and structured JSON, expose action, skill, evaluation, and subagent events, and allow navigation into child sessions.

  Session lists and open transcripts now update live when JSONL files change, including writes made by other processes. Running sessions display an activity indicator, evaluation rows expose their passed or failed result without expansion, transcripts follow the latest event automatically, and wide JSON or code content can be scrolled horizontally.

  The local playground server includes host and origin validation, mutation-token protection, paginated session APIs, and server-sent event streams for parent and subagent sessions. Playground UI dependencies remain development-only and are not included in user application bundles.

  `create-orcha` projects now use the built-in playground instead of shipping a separate frontend and server implementation.

## 0.2.0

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

## 0.1.6

### Patch Changes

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

## 0.1.5

### Patch Changes

- [#49](https://github.com/Amarsia/orcha/pull/49) [`6cf947e`](https://github.com/Amarsia/orcha/commit/6cf947e032984cd300df80b89d77c52b69067213) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Organize durable JSONL logs by agent and include a compact, sortable UTC timestamp
  in generated session IDs. Default Node storage now writes sessions to
  `.orcha/sessions/<agentName>/ses_<timestamp>_<uuid>.jsonl`, including test
  sessions and private subagent sessions. Existing flat session logs remain
  readable and resumable in their original location.

## 0.1.4

### Patch Changes

- [#47](https://github.com/Amarsia/orcha/pull/47) [`0d85800`](https://github.com/Amarsia/orcha/commit/0d8580052362535fa961b3f385cb175fa7d8a4ba) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Allow `run_agent` to accept the same text and multimodal content input as a
  normal agent run. Parent agents can forward local files, URLs, images, audio,
  video, and mixed content to linked child sessions. Local paths resolve from
  the configured Orcha project root without copying encoded bytes into tool
  arguments or logs.

## 0.1.3

### Patch Changes

- [#45](https://github.com/Amarsia/orcha/pull/45) [`605c6ff`](https://github.com/Amarsia/orcha/commit/605c6fffdc826a715587e166e48145b6c12c17ef) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Add first-class local file and URL content inputs. Orcha now accepts
  `{ filePath }` and `{ url }` content, infers common MIME types, loads and
  encodes bytes only while constructing provider requests, and persists only
  local paths and MIME metadata in durable session history.

  Native actions now compile project-relative JavaScript and TypeScript imports,
  package imports, transitive dependencies, and Node.js built-ins into
  self-contained development and production runtimes.

## 0.1.2

### Patch Changes

- [#41](https://github.com/Amarsia/orcha/pull/41) [`0bd7319`](https://github.com/Amarsia/orcha/commit/0bd7319b55dc55f536dcb1da8792b7a7d912891a) Thanks [@anuj-sia](https://github.com/anuj-sia)! - Compile native local actions for Node.js so trusted actions can import built-in
  modules such as `node:fs`, and configure the development playground and newly
  generated projects to use native action execution.

## 0.1.1

### Patch Changes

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

## 0.1.0

### Minor Changes

- Launch the `create-orcha` project generator with support for both
  `npm create orcha@latest` and `npx create-orcha`.

  Generated projects include a complete Node.js and TypeScript application,
  three example agents, durable session inspection, server and client actions,
  lazy-loaded skills, deterministic tests, model-graded evaluations, multimodal
  input, production scripts, and the framework-free Orcha playground.
  The generated `orcha/AGENTS.md` contains the complete canonical project guide
  used by `orcha init`, covering every supported convention and runtime contract.

  The dependency-free CLI validates destinations before writing, never
  overwrites non-empty directories, substitutes a valid npm project name and
  compatible `orchajs` release, and safely avoids nested Git repositories. It
  does not install dependencies or generate `node_modules`; developers retain
  control of installation. Git initialization can be disabled with `--no-git`.
