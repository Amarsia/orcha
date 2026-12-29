# Action files: tracking

Compile actions into real JavaScript files that import their libraries from
`node_modules`, like a regular framework.

**Status:** Phases 1 to 3 done, except the real Lambda test (after publish)
**Release:** next minor, 1.5.0. All phases are finished before publishing

## Why

Orcha bundles every npm library into every action, stores the result as a
string inside the agent manifest, and repeats it for each shared subagent. The
manifest is then written into both `bundle.js` and `manifest.json`.

In a reported project, 10 unique actions were stored 61 times and pushed a
Lambda package over the 250 MB unzipped limit.

## What a new user should get

- **Setup:** works with no new options or configuration
- **Performance:** fast startup, and an action loads only when it is called
- **Deployment:** small output, and clear errors that name the fix

Existing users will be helped through the upgrade directly, so this release
does not carry compatibility code for older build output.

## Design

```text
.orcha/dist/
  manifest.json       config and action references only
  actions/<name>-<hash>.cjs  each unique action once
  bundle.js           self-contained, for bundler integrations
```

- Libraries load from the project's `node_modules`, once per process.
- The action's own module state still resets on every call.
- Action code is not minified.
- A library is bundled into the action file when it is an ES module, missing
  from `dependencies`, or would resolve to a different version.
- Libraries are also bundled when the project uses a framework or build tool
  that can deploy without `node_modules`. Users do not configure this.
- `orchajs build` also writes the output inside `node_modules/orchajs`, so it
  is deployed wherever the package is. The runtime checks `.orcha/dist` first.
  Workspace, linked and read-only installs use `.orcha/dist` only.
- Browser, React Native and `bundle.js` output stays self-contained. Sandboxed
  actions are text files next to the manifest.
- `withOrcha` keeps libraries bundled, because Next.js can leave them out of a
  deployment.

## Measured on the reported project

Node 22.13 on an Apple laptop. Code was loaded, but the actions were not run on
real documents. Lambda will differ.

| Measure | 1.4.0 | New design |
|---|---|---|
| Action code | 46.3 MB | 0.53 MB |
| `manifest.json` | 48 MB | 1.4 MB |
| `bundle.js` | 47 MB | About 11 MB (estimate) |
| Parse manifest and build signature | 231 ms | 7 ms |
| Memory: startup plus one heavy action | 625-647 MB | 52-74 MB |
| First call: PDF / document action | 66 / 78 ms | 68 / 94 ms |
| Later calls: PDF / document action | 8 / 42 ms | Under 1 ms |

Reported project, built on both versions:

| Output | 1.4.0 | 1.5.0 after Phase 1 |
|---|---|---|
| `.orcha/dist` | 96 MB | 49 MB (47 MB is `bundle.js`) |
| `manifest.json` | 48 MB | 1.3 MB |
| Action files | - | 0.8 MB |
| Copy inside `node_modules/orchajs` | - | 2.1 MB |

Its 10 actions gave identical results on both versions across 33 calls,
including real PDF and docx files. Its Lambda packages all of `.orcha/dist` but
never loads `bundle.js`, which Phase 2 shrinks to 10.6 MB.

## Known behavior changes

- A deployment that copies only `manifest.json` out of `.orcha/dist` fails at
  startup and must copy the whole directory.
- A deployment that reinstalls `node_modules` after `orchajs build` must also
  copy `.orcha/dist`.
- `orchajs run`, `test` and `playground` now write to `.orcha/dist`, so they
  run the same action files as production.
- A library's own state persists between calls and is shared with the app.
- Projects must be rebuilt after upgrading.
- Only the Node build writes `manifest.json`; browser and React Native builds
  write `manifest.<target>.json`. `orchajs build` now always includes the Node
  target. A server that relied only on a Vite, Webpack or Metro plugin build
  must run `orchajs build`.

- An app that minifies its own server bundle also renames functions and classes
  inside actions in `bundle.js`, as it does for the rest of the app.

- Bundlers now process browser and React Native action code, so an app's
  minifier renames functions and classes inside actions.
- In a browser or React Native app, reading a file by its path fails with a
  clear error. Attached files work as before.
- An app without a plugin that uses a Google agent must run `orchajs build`.
- On the Next.js edge runtime, sessions are kept in memory for the life of the
  process. Use cloud storage when a session must survive across requests.

## Existing sessions must keep working

This blocks the release if it fails.

- The session file format does not change.
- `sourceHash` is calculated from the same fully bundled code as 1.4.0, even
  though libraries are no longer written into the action file. An unchanged
  action keeps its hash, so a session interrupted after that action completed
  can still resume.
- As in 1.4.0, the hash changes if the action, a library it uses, or the
  esbuild version changes.

## How we work

1. Build one phase.
2. Anuj runs the build and tests that phase's platforms.
3. Fix what fails and retest, then start the next phase.

---

## Phase 1: Compiler and Node runtime

- [x] Compile each action folder once per build
- [x] Write action files and a manifest that references them
- [x] Keep libraries external, with the bundling fallbacks above
- [x] Load an action file on its first call
- [x] Check at `init()` that referenced files exist
- [x] Write files safely in dev and remove stale ones
- [x] Next.js: bundle libraries and trace `actions/`
- [x] Copy output into the installed package
- [x] Fix the zero-config browser manifest never reaching a normal install
- [x] Tests in `tests/action-files.test.mjs`

**Test**
- [x] `npm test` in the Orcha repo
- [x] Playground: dev, prebuilt and `bundle.js` runs; storage on five providers
- [x] New project from `create-orcha`: install, dev, build, production start
- [x] Node ESM and CommonJS apps
- [x] Hono on Node
- [x] Bun
- [x] Next.js server routes, including standalone output
- [ ] Unbundled AWS Lambda: after publishing and upgrading the reported project.
      A read-only copy without the source folder passes locally
- [x] `orchajs run`, `test` and `playground`
- [x] `orchajs dev`
- [x] Editing an action in dev picks up the change
- [x] Missing action file or library gives a clear error
- [x] 1.4.0 sessions on the new build: read history, continue a finished
      session, resume one paused for a client action, and resume one interrupted
      after an action completed
- [x] Every `sourceHash` in the reported project matches its 1.4.0 build
- [x] Reported project: sizes, and its PDF and document actions run

## Phase 2: Bundled Node output

- [x] Include each unique action once in `bundle.js`, as a function
- [x] Minify action code apart from the runtime, without renaming, so function
      and class names survive

Sharing libraries between actions was dropped. On the reported project it saved
about 0.3 MB more and added a lot of complexity.

| Reported project | 1.4.0 | 1.5.0 |
|---|---|---|
| `bundle.js` | 47 MB | 10.6 MB |
| Importing `bundle.js` | 0.28 s, 462 MB memory | 0.11 s, 152 MB memory |

**Test**
- [x] Standalone `bundle.js` runs without `node_modules`, native and sandbox
- [x] esbuild plugin: five Hono templates and the playground
- [x] Reported project: same results and hashes as 1.4.0 from `bundle.js`
- [x] `serverless-esbuild`: packaged handler runs, as on 1.4.0

## Phase 3: Browser, React Native and sandbox

- [x] Include each unique action once, as a function, in the browser and React
      Native bundles and in the copy inside `node_modules/orchajs`
- [x] Run browser actions without `new Function`; create the two optional
      loaders' `new Function` only on use, so strict pages can load Orcha
- [x] Import the browser action executor normally, so apps with no plugin can
      run actions
- [x] Store sandboxed actions once, as files `manifest.json` points to

| Small app, one `pdf-lib` action, two agents | 1.4.0 | 1.5.0 |
|---|---|---|
| Vite / Webpack plugin output | 1.9 MB | 0.65 MB |
| Expo iOS bundle | 2.03 MB | 0.75 MB |
| Page with `script-src 'self'` | Blocked | Runs |

**Test**
- [x] React with Vite and with Webpack, and Vite with no plugin, in Chrome
- [x] Next.js client components, Turbopack and Webpack
- [ ] Next.js edge runtime
- [x] React Native with Expo: export, Hermes compile, action code run in Node.
      No device, and no full agent run
- [x] Sandboxed actions: a real run, and memory, timeout and network limits

Build bugs found here are fixed below.

## Phase 4: New user experience and release

- [ ] `orchajs build` prints per-action sizes and warns about large ones
- [ ] README and both `AGENTS.md` guides cover deployment for each platform
- [ ] `create-orcha` template matches the new output
- [ ] Add a project with shared subagents and a heavy library to `size:check`
- [ ] Changeset for 1.5.0 with the behavior changes above
- [ ] Fresh-project test on every platform, then publish

---

## Browser build fixes

Found while testing Phase 3. All three behaved the same on 1.4.0.

- [x] Browser and React Native builds contained `node:` imports for reading
      files. Node now registers that code at startup, so those builds never
      include it
- [x] Turbopack could not render a client component that imports Orcha on the
      server, because it tried to bundle paths only known at runtime
- [x] Without a plugin, Vite needed every provider SDK installed. The build now
      adds the Google provider only when an agent uses it

- [x] Next.js edge runtime: the route built, then failed because IndexedDB is
      missing. Sessions now use memory when IndexedDB is unavailable

**Test**
- [x] Webpack, Next.js with Webpack, and Expo build with no `node:` workaround
- [x] Vite with no plugin and no `@google/genai`; an attached docx is read
- [x] A Google agent builds without a plugin and reaches the provider
- [x] Turbopack renders a client component that imports Orcha on the server
- [x] Node still reads and parses a docx from disk
- [x] Next.js edge route completes an agent run with an action

## Also in 1.5.0

- [x] Stop reinstalling the MCP SDK on every build and CLI run. Its root cannot
      be resolved, so the installed check now resolves what Orcha imports.

## Later

- [x] `create-orcha` template moved from the deprecated `gpt-5-mini` to
      `gpt-5.4-mini`
- [ ] Playground: while an action has a syntax error, a run says "Orcha has not
      been initialized" instead of showing the error (not compared with 1.4.0)
- [ ] Playground: `gpt-5-mini` is deprecated, and the battle test expects an old
      storage key format
- [ ] `devOnly` agents excluded from production builds
- [ ] Skip `bundle.js` when nothing uses it

## Log

| Date | Phase | Result |
|---|---|---|
| 2026-12-28 | Planning | Audit complete, action files chosen over code inside JSON |
| 2026-12-28 | 0 | Measured with libraries external. Shipping by default in 1.5.0 |
| 2026-12-28 | 1 | Code written, types pass. Reported project: 61 of 61 hashes match, manifest 1.4 MB, action files 0.8 MB. Not built or run end to end yet |
| 2026-12-29 | 1 | 146 + 4 tests pass. Playground passes on 1.4.0 sessions, all loading modes and storage. Open battle failures: stale storage key expectation, and two subagent cases not compared with 1.4.0 |
| 2026-12-29 | 1 | Five Hono templates and `amarsia-app` pass. Fixed: a browser build overwrote the Node manifest, so Next.js apps got no action files. Standalone Next.js now runs an action from its file |
| 2026-12-29 | 1 | Dev reload, `create-orcha`, Node ESM and CommonJS, Bun, imitated deployments and the reported project pass. Both subagent battle cases also fail on 1.4.0 |
| 2026-12-29 | 2 | Each action once in `bundle.js`. Fixed during testing: leaving the runtime unrenamed crashed a Hono template whose build adds its own `createRequire` import |
| 2026-12-29 | 3 | Browser, React Native and sandbox output hold each action once. Three existing build bugs found |
| 2026-12-29 | 3 | Fixed the three browser build bugs. Edge runtime still open |
| 2026-12-29 | 3 | Edge runtime keeps sessions in memory when IndexedDB is missing |
