#!/usr/bin/env node

import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { loadBuildTool, prepareBuildTooling } from "./build-tooling.js";
import type { EmittedProject } from "./compiler/action-files.js";
import { buildProject } from "./compiler/build-project.js";
import { initializeProject } from "./initialize-project.js";
import { orcha } from "./orcha.js";
import type { OrchaClient } from "./orcha.js";
import { startPlayground } from "./playground/server.js";
import { loadProject } from "./project-loader.js";
import { getOrchaRuntimeContext } from "./runtime/context.js";
import { manifestFileName } from "./runtime/manifest-path.js";
import { createSessionStore } from "./storage/create-store.js";
import type { SessionStorageStrategy } from "./storage/create-store.js";
import {
  exportSessionJsonl,
  migrateSessionStore,
} from "./storage/migrate.js";
import { sessionAgentDirectoryName } from "./storage/node-jsonl.js";
import { runTests } from "./testing.js";
import type {
  AgentContentInput,
  AgentInput,
  AgentRuntime,
  CompiledAgentManifest,
  EvaluationResult,
  RunResult,
  SessionEvent,
  SessionHistory,
  ToolResult,
} from "./types.js";

const command = process.argv[2];
const commandArguments = process.argv.slice(3);
const projectRoot = process.cwd();

switch (command) {
  case "init":
    assertNoArguments(commandArguments, "init");
    await initializeProject(projectRoot);
    break;
  case "dev":
    await watchProject(
      projectRoot,
      parseDevTargets(commandArguments),
    );
    break;
  case "run":
    await runAgent(projectRoot, commandArguments);
    break;
  case "test":
    await testAgents(projectRoot, commandArguments);
    break;
  case "playground":
    await runPlayground(projectRoot, commandArguments);
    break;
  case "migrate-storage":
    await migrateStorage(projectRoot, commandArguments);
    break;
  case "export-session":
    await exportSession(projectRoot, commandArguments);
    break;
  case "build": {
    const parsed = parseArguments(
      commandArguments,
      new Set(["--target"]),
      new Set(),
    );
    if (parsed.positionals.length > 0) {
      throw new Error(
        "Usage: orchajs build [--target node|browser|react-native|all]",
      );
    }
    const targets = parseBuildTargets(
      projectRoot,
      parsed.values.get("--target"),
    );
    for (const target of targets) {
      const outputPath = await buildProject({
        projectRoot,
        target,
        clean: true,
        onActionsWritten: printActionFiles,
      });
      console.log(`Built ${relative(projectRoot, outputPath)}`);
    }
    break;
  }
  case "help":
  case "--help":
  case "-h":
  case undefined:
    printUsage();
    break;
  default:
    throw new Error(`Unknown command "${command}". Run "orchajs --help".`);
}

function printActionFiles({ files, libraries }: EmittedProject): void {
  if (files.size === 0) {
    return;
  }
  const sizes = [...files.entries()]
    .map(([file, contents]) => ({
      file,
      bytes: Buffer.byteLength(contents),
    }))
    .sort((left, right) => right.bytes - left.bytes);
  const bytes = sizes.reduce((total, action) => total + action.bytes, 0);
  console.log(
    `Built ${files.size} action file${files.size === 1 ? "" : "s"} (${formatActionSize(bytes)}), libraries ${libraries === "external" ? "loaded from node_modules where possible" : "bundled for this project's build tool"}`,
  );
  for (const action of sizes) {
    console.log(`  ${action.file}  ${formatActionSize(action.bytes)}`);
  }
  for (const action of sizes) {
    // An action this large usually has a library bundled into it.
    if (action.bytes >= 1_000_000) {
      console.warn(
        `Warning: ${action.file} is ${formatActionSize(action.bytes)}. A library used only by this action is probably bundled into it. Add that library to dependencies if it should load from node_modules.`,
      );
    }
  }
}

function formatActionSize(bytes: number): string {
  return bytes < 1_000_000
    ? `${Math.max(1, Math.ceil(bytes / 1_000))} KB`
    : `${(bytes / 1_000_000).toFixed(1)} MB`;
}

async function watchProject(
  projectRoot: string,
  targets: Array<"node" | "browser" | "react-native">,
): Promise<void> {
  const registryDirectory = resolve(projectRoot, "orcha");
  if (!existsSync(registryDirectory)) {
    throw new Error('Missing "orcha/". Run "orchajs init" first.');
  }
  await prepareBuildTooling(projectRoot, { watch: true, development: true });
  const { watch } = loadBuildTool("chokidar", projectRoot);

  let validating = false;
  let validateAgain = false;
  let timer: NodeJS.Timeout | undefined;
  const validate = async (): Promise<void> => {
    if (validating) {
      validateAgain = true;
      return;
    }
    validating = true;
    try {
      for (const target of targets) {
        await buildProject({ projectRoot, target });
      }
      const manifestRaw = await readFile(
        resolve(projectRoot, ".orcha/dist", manifestFileName(targets[0]!)),
        "utf8",
      );
      const manifest = JSON.parse(manifestRaw) as {
        agents?: Record<string, unknown>;
      };
      const agents = Object.keys(manifest.agents ?? {});
      console.log(
        `[orcha] valid — ${agents.length} agent${agents.length === 1 ? "" : "s"}: ${agents.join(", ") || "none"}`,
      );
    } catch (error) {
      console.error(
        `[orcha] invalid — ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      validating = false;
      if (validateAgain) {
        validateAgain = false;
        void validate();
      }
    }
  };

  await validate();
  console.log(
    `[orcha] watching orcha/** for ${targets.join(", ")}`,
  );
  const watcher = watch(registryDirectory, { ignoreInitial: true }).on(
    "all",
    () => {
      clearTimeout(timer);
      timer = setTimeout(() => void validate(), 75);
    },
  );
  await new Promise<void>((resolveStop) => {
    const stop = (): void => {
      clearTimeout(timer);
      void watcher.close().then(() => resolveStop());
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

async function runAgent(
  projectRoot: string,
  arguments_: string[],
): Promise<void> {
  const parsed = parseArguments(arguments_, new Set([
    "--input",
    "--input-file",
    "--session",
    "--tool-results",
  ]));
  const agentName = parsed.positionals[0];
  if (!agentName || parsed.positionals.length > 1) {
    throw new Error(
      'Usage: orchajs run <agent> (--input "…" | --input-file request.json) [--session <id>] [--json]',
    );
  }
  await loadProject(projectRoot);
  const agent = (orcha as OrchaClient)[agentName] as
    | AgentRuntime
    | undefined;
  if (!agent || !(agentName in orcha.getCompiledBundle().agents)) {
    throw new Error(`Unknown agent "${agentName}".`);
  }

  const sessionId = parsed.values.get("--session");
  const toolResultsPath = parsed.values.get("--tool-results");
  if (toolResultsPath && (
    parsed.values.has("--input") ||
    parsed.values.has("--input-file")
  )) {
    throw new Error(
      "--tool-results cannot be combined with --input or --input-file.",
    );
  }

  const previousSequence = sessionId
    ? (await agent.events(sessionId, { pageSize: 1 })).throughSequence
    : 0;
  let execution: ReturnType<AgentRuntime["run"]>;
  if (toolResultsPath) {
    if (!sessionId) {
      throw new Error("--tool-results requires --session.");
    }
    execution = agent.resume(sessionId, {
      toolResults: await readToolResults(
        resolve(projectRoot, toolResultsPath),
      ),
    });
  } else {
    const input = await readAgentInput(parsed, projectRoot);
    execution = sessionId
      ? agent.resume(sessionId, normalizeResumeInput(input))
      : agent.run(input);
  }
  const result = await execution.result;
  const evaluations = await execution.evaluations;
  if (parsed.flags.has("--json")) {
    console.log(JSON.stringify({ result, evaluations }));
  } else {
    await printExecutionTrace(
      projectRoot,
      agent,
      result.sessionId,
      previousSequence,
    );
    await printRunResult(projectRoot, agentName, result, evaluations);
  }
  if (result.status === "failed") {
    process.exitCode = 1;
  }
}

async function testAgents(
  projectRoot: string,
  arguments_: string[],
): Promise<void> {
  const parsed = parseArguments(arguments_, new Set());
  if (parsed.positionals.length > 1) {
    throw new Error(
      "Usage: orchajs test [agent | agent/test] [--json]",
    );
  }
  const selector = parsed.positionals[0];
  const [agent, test, extra] = selector?.split("/") ?? [];
  if (extra || (selector?.includes("/") && (!agent || !test))) {
    throw new Error(
      'Test selector must be an agent name or "agent/test".',
    );
  }
  await loadProject(projectRoot);
  const report = await runTests(orcha, {
    ...(agent ? { agent } : {}),
    ...(test ? { test } : {}),
    ...(!parsed.flags.has("--json")
      ? {
          onWarning: (warning) => {
            console.warn(
              `WARN ${warning.agent}/${warning.test}: ${warning.message}`,
            );
          },
        }
      : {}),
  });
  if (parsed.flags.has("--json")) {
    console.log(JSON.stringify(report));
  } else {
    console.log(`Agent tests: ${report.passed}/${report.total} passed`);
    for (const testCase of report.cases) {
      const sessionLink = testCase.sessionPath
        ? formatStorageLink(testCase.sessionPath)
        : testCase.sessionId;
      console.log(
        `${testCase.status === "passed" ? "PASS" : "FAIL"} ${testCase.agent}/${testCase.name} (${testCase.durationMs}ms) ${sessionLink}`,
      );
      for (const assertion of testCase.assertions) {
        if (!assertion.passed) {
          console.error(`  ${assertion.message}`);
        }
      }
    }
  }
  if (report.status === "failed") {
    process.exitCode = 1;
  }
}

async function runPlayground(
  projectRoot: string,
  arguments_: string[],
): Promise<void> {
  const parsed = parseArguments(
    arguments_,
    new Set(["--host", "--port"]),
    new Set(["--no-open"]),
  );
  if (parsed.positionals.length > 0) {
    throw new Error(
      "Usage: orchajs playground [--host localhost] [--port 4310] [--no-open]",
    );
  }
  const portValue = parsed.values.get("--port");
  const port = portValue ? Number.parseInt(portValue, 10) : 4310;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("--port must be an integer between 1 and 65535.");
  }
  await startPlayground({
    projectRoot,
    host: parsed.values.get("--host") ?? "localhost",
    port,
    open: !parsed.flags.has("--no-open"),
  });
}

async function migrateStorage(
  projectRoot: string,
  arguments_: string[],
): Promise<void> {
  const parsed = parseArguments(
    arguments_,
    new Set(["--to", "--agent"]),
    new Set(),
  );
  if (parsed.positionals.length > 0) {
    throw new Error(
      "Usage: orchajs migrate-storage --to <sqlite | node-jsonl> [--agent <name>]",
    );
  }
  const destinationStrategy = storageStrategy(parsed.values.get("--to"));
  const sourceStrategy: SessionStorageStrategy =
    destinationStrategy === "sqlite" ? "node-jsonl" : "sqlite";

  await loadProject(projectRoot);
  const context = getOrchaRuntimeContext(orcha);
  const manifests = allAgentManifests(context.bundle.agents);
  const requestedAgent = parsed.values.get("--agent");
  const selected = requestedAgent
    ? manifests.filter((manifest) => manifest.key === requestedAgent)
    : manifests;
  if (selected.length === 0) {
    throw new Error(`Unknown agent "${requestedAgent}".`);
  }

  let sessions = 0;
  let events = 0;
  for (const manifest of selected) {
    const options = {
      directory: context.configuration.storage?.directory,
      projectRoot,
      agentName: manifest.key,
    };
    const result = await migrateSessionStore(
      createSessionStore({ ...options, strategy: sourceStrategy }),
      createSessionStore({ ...options, strategy: destinationStrategy }),
    );
    sessions += result.sessions;
    events += result.events;
  }
  console.log(
    `Migrated ${events} event${events === 1 ? "" : "s"} across ${sessions} session${sessions === 1 ? "" : "s"} from ${sourceStrategy} to ${destinationStrategy}.`,
  );
}

async function exportSession(
  projectRoot: string,
  arguments_: string[],
): Promise<void> {
  const parsed = parseArguments(
    arguments_,
    new Set(["--output"]),
    new Set(),
  );
  const [agentName, sessionId] = parsed.positionals;
  if (!agentName || !sessionId || parsed.positionals.length !== 2) {
    throw new Error(
      "Usage: orchajs export-session <agent> <sessionId> [--output <path>]",
    );
  }

  await loadProject(projectRoot);
  const context = getOrchaRuntimeContext(orcha);
  const manifest = allAgentManifests(context.bundle.agents)
    .find((item) => item.key === agentName);
  if (!manifest) {
    throw new Error(`Unknown agent "${agentName}".`);
  }
  const store = createSessionStore({
    strategy: context.configuration.storage?.strategy,
    directory: context.configuration.storage?.directory,
    projectRoot,
    agentName: manifest.key,
  });
  const outputPath = resolve(
    projectRoot,
    parsed.values.get("--output") ?? `${sessionId}.jsonl`,
  );
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(
    outputPath,
    await exportSessionJsonl(store, sessionId),
    "utf8",
  );
  console.log(`Exported ${relative(projectRoot, outputPath)}`);
}

function storageStrategy(value: string | undefined): SessionStorageStrategy {
  if (value === "sqlite" || value === "node-jsonl") {
    return value;
  }
  throw new Error('--to must be either "sqlite" or "node-jsonl".');
}

function allAgentManifests(
  agents: Record<string, CompiledAgentManifest>,
): CompiledAgentManifest[] {
  const manifests = new Map<string, CompiledAgentManifest>();
  const visit = (manifest: CompiledAgentManifest): void => {
    manifests.set(manifest.key, manifest);
    for (const child of Object.values(manifest.subagents ?? {})) {
      visit(child);
    }
  };
  for (const manifest of Object.values(agents)) {
    visit(manifest);
  }
  return [...manifests.values()];
}

interface ParsedArguments {
  positionals: string[];
  flags: Set<string>;
  values: Map<string, string>;
}

function parseDevTargets(
  arguments_: string[],
): Array<"node" | "browser" | "react-native"> {
  const parsed = parseArguments(
    arguments_,
    new Set(["--target"]),
    new Set(),
  );
  if (parsed.positionals.length > 0) {
    throw new Error(
      "Usage: orchajs dev [--target node|browser|react-native|all]",
    );
  }
  return parseBuildTargets(process.cwd(), parsed.values.get("--target"));
}

function parseBuildTargets(
  projectRoot: string,
  value: string | undefined,
): Array<"node" | "browser" | "react-native"> {
  if (value === "all") {
    return ["browser", "react-native", "node"];
  }
  if (value !== undefined) {
    return [parseBuildTarget(value)];
  }
  return detectProjectTargets(projectRoot);
}

function detectProjectTargets(
  projectRoot: string,
): Array<"node" | "browser" | "react-native"> {
  let dependencies: Record<string, unknown> = {};
  const packagePath = resolve(projectRoot, "package.json");
  if (existsSync(packagePath)) {
    try {
      const pkg = JSON.parse(readFileSync(packagePath, "utf8")) as {
        dependencies?: Record<string, unknown>;
        devDependencies?: Record<string, unknown>;
      };
      dependencies = {
        ...(pkg.dependencies ?? {}),
        ...(pkg.devDependencies ?? {}),
      };
    } catch {
      // ignore invalid package.json
    }
  }

  const hasNext =
    "next" in dependencies ||
    existsSync(resolve(projectRoot, "next.config.ts")) ||
    existsSync(resolve(projectRoot, "next.config.mjs")) ||
    existsSync(resolve(projectRoot, "next.config.js"));
  const hasBrowserApp =
    hasNext ||
    "vite" in dependencies ||
    "react-dom" in dependencies ||
    existsSync(resolve(projectRoot, "vite.config.ts")) ||
    existsSync(resolve(projectRoot, "vite.config.js")) ||
    existsSync(resolve(projectRoot, "webpack.config.js"));
  const hasReactNative =
    "react-native" in dependencies ||
    "expo" in dependencies ||
    existsSync(resolve(projectRoot, "metro.config.js"));

  const targets: Array<"node" | "browser" | "react-native"> = [];
  if (hasBrowserApp) {
    targets.push("browser");
  }
  if (hasReactNative) {
    targets.push("react-native");
  }
  // A browser or mobile app can have a server in the same project.
  targets.push("node");
  return targets;
}

function parseBuildTarget(
  value: string | undefined,
): "node" | "browser" | "react-native" {
  if (
    value === undefined ||
    value === "node" ||
    value === "browser" ||
    value === "react-native"
  ) {
    return value ?? "node";
  }
  throw new Error(
    `Unknown build target "${value}". Expected node, browser, or react-native.`,
  );
}

function parseArguments(
  arguments_: string[],
  valueOptions: Set<string>,
  flagOptions: Set<string> = new Set(["--json"]),
): ParsedArguments {
  const parsed: ParsedArguments = {
    positionals: [],
    flags: new Set(),
    values: new Map(),
  };
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (!argument.startsWith("--")) {
      parsed.positionals.push(argument);
      continue;
    }
    if (flagOptions.has(argument)) {
      parsed.flags.add(argument);
      continue;
    }
    if (!valueOptions.has(argument)) {
      throw new Error(`Unknown option "${argument}".`);
    }
    const value = arguments_[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`Option "${argument}" requires a value.`);
    }
    parsed.values.set(argument, value);
    index += 1;
  }
  return parsed;
}

async function readAgentInput(
  parsed: ParsedArguments,
  projectRoot: string,
): Promise<AgentInput | AgentContentInput> {
  const inline = parsed.values.get("--input");
  const inputFile = parsed.values.get("--input-file");
  if (inline && inputFile) {
    throw new Error("--input and --input-file cannot be combined.");
  }
  if (inline !== undefined) {
    return inline;
  }
  if (inputFile) {
    return parseInput(
      await readFile(resolve(projectRoot, inputFile), "utf8"),
    );
  }
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return parseInput(Buffer.concat(chunks).toString("utf8"));
  }
  throw new Error(
    'Provide --input, --input-file, or pipe input through stdin.',
  );
}

function parseInput(value: string): AgentInput | AgentContentInput {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error("Agent input cannot be empty.");
  }
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    return trimmed;
  }
  const parsed: unknown = JSON.parse(trimmed);
  if (Array.isArray(parsed)) {
    return parsed as AgentContentInput;
  }
  if (parsed && typeof parsed === "object") {
    if ("content" in parsed) {
      return parsed as AgentInput;
    }
    if (
      "filePath" in parsed ||
      "url" in parsed ||
      "fileUri" in parsed ||
      "file_uri" in parsed ||
      "type" in parsed
    ) {
      return parsed as AgentContentInput;
    }
  }
  throw new Error(
    'Structured input must be a content item/array or an object with "content".',
  );
}

function normalizeResumeInput(
  input: AgentInput | AgentContentInput,
): AgentContentInput | { content: AgentInput["content"] } {
  return typeof input === "object" &&
    input !== null &&
    !Array.isArray(input) &&
    "content" in input
    ? { content: input.content }
    : input;
}

async function readToolResults(path: string): Promise<ToolResult[]> {
  const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
  const results =
    Array.isArray(parsed)
      ? parsed
      : parsed &&
          typeof parsed === "object" &&
          "toolResults" in parsed &&
          Array.isArray(parsed.toolResults)
        ? parsed.toolResults
        : undefined;
  if (!results) {
    throw new Error(
      'Tool results must be an array or an object with "toolResults".',
    );
  }
  return results as ToolResult[];
}

async function printRunResult(
  projectRoot: string,
  agentName: string,
  result: RunResult,
  evaluations: EvaluationResult[],
): Promise<void> {
  console.log(JSON.stringify(result, null, 2));
  if (evaluations.length > 0) {
    console.log("Evaluations:");
    console.log(JSON.stringify(evaluations, null, 2));
  }
  console.log(
    `Session log: ${formatStorageLink(await sessionLogPath(projectRoot, agentName, result.sessionId))}`,
  );
}

async function printExecutionTrace(
  projectRoot: string,
  agent: AgentRuntime,
  sessionId: string,
  afterSequence: number,
): Promise<void> {
  const events = await readAllEvents(agent, sessionId);
  const currentEvents = events.filter(
    (event) => event.sequence > afterSequence,
  );
  console.log("Execution trace:");
  for (const event of currentEvents) {
    const line = traceLine(event);
    if (line) {
      console.log(`  ${line}`);
    }
  }

  const children = new Map<string, string>();
  for (const event of events) {
    if (
      event.type === "subagent.initiated" &&
      typeof event.data.agent === "string" &&
      typeof event.data.sessionId === "string"
    ) {
      children.set(event.data.sessionId, event.data.agent);
    }
  }
  if (children.size === 0) {
    return;
  }

  console.log("Subagents:");
  for (const [childSessionId, childAgent] of children) {
    const history = await readAllSubagentHistory(agent, childSessionId);
    console.log(
      `  ${childAgent} — ${history.runStatus ?? history.status}`,
    );
    for (const item of history.items) {
      if (
        (item.type === "action" || item.type === "skill") &&
        item.name
      ) {
        console.log(
          `    ${item.type === "action" ? "Action" : "Skill"} ${item.name} — ${item.status ?? "completed"}${formatDuration(item.durationMs)}`,
        );
      }
    }
    console.log(
      `    Log: ${formatStorageLink(await sessionLogPath(projectRoot, childAgent, childSessionId))}`,
    );
  }

}

async function readAllEvents(
  agent: AgentRuntime,
  sessionId: string,
): Promise<SessionEvent[]> {
  const first = await agent.events(sessionId, {
    page: 1,
    pageSize: 100,
  });
  const events = [...first.events];
  for (let page = 2; (page - 1) * 100 < first.total; page += 1) {
    const result = await agent.events(sessionId, {
      page,
      pageSize: 100,
      throughSequence: first.throughSequence,
    });
    events.unshift(...result.events);
  }
  return events;
}

async function readAllSubagentHistory(
  agent: AgentRuntime,
  childSessionId: string,
): Promise<SessionHistory> {
  const first = await agent.subagentHistory(childSessionId, {
    page: 1,
    pageSize: 100,
  });
  const items = [...first.items];
  for (let page = 2; (page - 1) * 100 < first.total; page += 1) {
    const result = await agent.subagentHistory(childSessionId, {
      page,
      pageSize: 100,
    });
    items.unshift(...result.items);
  }
  return { ...first, items };
}

function traceLine(event: SessionEvent): string | undefined {
  const name =
    typeof event.data.name === "string" ? event.data.name : undefined;
  const agent =
    typeof event.data.agent === "string" ? event.data.agent : undefined;
  switch (event.type) {
    case "run.started":
      return `Run ${event.run ?? ""} started (${String(event.data.provider)}/${String(event.data.model)}).`;
    case "skill.loaded":
      return `Skill ${name ?? "unknown"} loaded.`;
    case "evaluation.requested":
      return `Evaluation ${name ?? "unknown"} started.`;
    case "evaluation.completed":
      return `Evaluation ${name ?? "unknown"} completed${formatDuration(event.data.durationMs)}.`;
    case "evaluation.failed":
      return `Evaluation ${name ?? "unknown"} failed${formatDuration(event.data.durationMs)}.`;
    case "action.requested":
      return `Action ${name ?? "unknown"} started.`;
    case "action.completed":
      return `Action ${name ?? "unknown"} completed${formatDuration(event.data.durationMs)}.`;
    case "action.failed":
      return `Action ${name ?? "unknown"} failed${formatDuration(event.data.durationMs)}.`;
    case "subagent.initiated":
      return `Subagent ${agent ?? "unknown"} started.`;
    case "subagent.resumed":
      return `Subagent ${agent ?? "unknown"} resumed.`;
    case "subagent.completed":
      return `Subagent ${agent ?? "unknown"} completed.`;
    case "subagent.paused":
      return `Subagent ${agent ?? "unknown"} paused (${String(event.data.status)}).`;
    case "subagent.failed":
      return `Subagent ${agent ?? "unknown"} failed.`;
    case "client_action.requested":
      return `Waiting for ${clientActionNames(event)}.`;
    case "client_action.resolved":
      return "Client action resolved.";
    case "run.completed":
      return `Run completed${formatDuration(event.data.durationMs)}.`;
    case "run.paused":
      return `Run paused (${String(event.data.status)}).`;
    case "run.failed":
      return `Run failed: ${eventErrorMessage(event)}.`;
    default:
      return undefined;
  }
}

function clientActionNames(event: SessionEvent): string {
  if (!Array.isArray(event.data.calls)) {
    return "client action";
  }
  const names = event.data.calls
    .map((call) =>
      call &&
      typeof call === "object" &&
      "name" in call &&
      typeof call.name === "string"
        ? call.name
        : undefined,
    )
    .filter((name): name is string => name !== undefined);
  return names.length > 0 ? names.join(", ") : "client action";
}

function eventErrorMessage(event: SessionEvent): string {
  const error = event.data.error;
  return error &&
    typeof error === "object" &&
    "message" in error &&
    typeof error.message === "string"
    ? error.message
    : "unknown error";
}

function formatDuration(value: unknown): string {
  return typeof value === "number" ? ` (${value}ms)` : "";
}

function formatStorageLink(path: string): string {
  return path.endsWith(".jsonl") ? `${path}:1` : path;
}

async function sessionLogPath(
  projectRoot: string,
  agentName: string,
  sessionId: string,
): Promise<string> {
  const configuration = getOrchaRuntimeContext(orcha).configuration.storage;
  if (configuration?.strategy === "sqlite") {
    return relative(
      projectRoot,
      resolve(
        projectRoot,
        configuration.directory ?? ".orcha/sessions",
        "orcha-sqlite.db",
      ),
    );
  }
  return relative(
    projectRoot,
    resolve(
      projectRoot,
      configuration?.directory ?? ".orcha/sessions",
      sessionAgentDirectoryName(agentName),
      `${sessionId}.jsonl`,
    ),
  );
}

function assertNoArguments(
  arguments_: string[],
  command: string,
): void {
  if (arguments_.length > 0) {
    throw new Error(`Usage: orchajs ${command}`);
  }
}

function printUsage(): void {
  console.log(
    [
      "Usage: orchajs <command>",
      "",
      "Commands:",
      "  init                         Add Orcha to the current project",
      "  dev [--target <runtime>]     Build and watch orcha/**",
      "  run <agent> [options]        Execute or resume an agent",
      "  test [agent | agent/test]    Run agent tests",
      "  playground [options]         Open the local agent playground",
      "  migrate-storage --to <type>  Copy sessions between JSONL and SQLite",
      "  export-session <agent> <id>  Export one session as JSONL",
      "  build [--target <runtime>]   Build for node, browser, or react-native",
      "",
      "Run and test support --json for machine-readable output.",
    ].join("\n"),
  );
}
