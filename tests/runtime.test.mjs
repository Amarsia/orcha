import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { build } from "esbuild";
import { buildProject } from "../dist/compiler/build-project.js";
import { compileRegistry } from "../dist/compiler/compile.js";
import { loadProjectEnvironment } from "../dist/env.js";
import { orchaPlugin } from "../dist/integrations/esbuild.js";
import { generateBedrockContent } from "../dist/providers/bedrock.js";
import { generateProviderResponse } from "../dist/providers/index.js";
import {
  createProviderTimeout,
  PROVIDER_REQUEST_TIMEOUT_MS,
} from "../dist/providers/timeout.js";
import { createLocalActionContext } from "../dist/runtime/actions/context.js";
import { createOrcha as createRuntimeOrcha } from "../dist/runtime/create-orcha.js";
import { setMcpClientFactory } from "../dist/runtime/mcp/client.js";
import { nodeRuntimePlatform } from "../dist/runtime/platform-node.js";
import {
  migrateSessionStore,
  NodeJsonlSessionStore,
  NodeSqliteSessionStore,
} from "../dist/index.js";
import { listTests, runTests } from "../dist/testing.js";

const executeFile = promisify(execFile);
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const createOrcha = (resolveBundle, generateProviderResponse) =>
  createRuntimeOrcha(
    resolveBundle,
    generateProviderResponse,
    nodeRuntimePlatform,
  );
const sqliteAvailable = await import("better-sqlite3").then(
  () => true,
  () => false,
);
const googleProvidersAvailable = await import("@google/genai/web").then(
  () => true,
  () => false,
);

test("exposes every public entry point to CommonJS consumers", async () => {
  const require = createRequire(import.meta.url);
  const packageMetadata = JSON.parse(
    await readFile(resolve(repositoryRoot, "package.json"), "utf8"),
  );
  const main = require("orchajs");
  const legacyMain = require(resolve(repositoryRoot, packageMetadata.main));
  const testing = require("orchajs/testing");
  const esbuild = require("orchajs/esbuild");
  const serverless = require("orchajs/serverless");
  const vite = require("orchajs/vite");
  const webpack = require("orchajs/webpack");
  const next = require("orchajs/next");
  const metro = require("orchajs/metro");
  const expo = require("orchajs/expo");

  assert.equal(packageMetadata.main, "./dist-cjs/index.js");
  assert.equal(packageMetadata.module, "./dist/index.js");
  assert.equal(packageMetadata.bin.orchajs, "dist/bin.js");
  assert.equal(packageMetadata.bin.orcha, "dist/bin.js");
  assert.equal(typeof main.orcha.init, "function");
  assert.equal(typeof legacyMain.orcha.init, "function");
  assert.equal(typeof main.NodeJsonlSessionStore, "function");
  assert.equal(typeof testing.listTests, "function");
  assert.equal(typeof testing.runTests, "function");
  assert.equal(typeof esbuild.orchaPlugin, "function");
  assert.equal(typeof serverless, "function");
  assert.equal(typeof vite.orchaVitePlugin, "function");
  assert.equal(typeof webpack.OrchaWebpackPlugin, "function");
  assert.equal(typeof next.withOrcha, "function");
  assert.equal(typeof metro.withOrchaMetro, "function");
  assert.equal(typeof expo.withOrchaExpo, "function");

  const commonJsFiles = await collectFiles(
    resolve(repositoryRoot, "dist-cjs"),
    (name) => name.endsWith(".js"),
  );
  for (const path of commonJsFiles) {
    assert.doesNotMatch(
      await readFile(path, "utf8"),
      /require\((["'])node:/,
      `${path} must use CommonJS-compatible built-in module specifiers`,
    );
  }
});

test("combines caller and timeout signals without Node 20 APIs", async () => {
  const caller = new AbortController();
  const context = createLocalActionContext({
    action: {
      name: "fetch_record",
      description: "Fetch a record.",
      execution: "local",
      parameters: {},
      directoryName: "fetchRecord",
      permissions: { network: ["127.0.0.1"] },
    },
    configuration: { runtime: "native" },
    sessionId: "ses_node18",
    metadata: {},
    idempotencyKey: "node18",
  });

  caller.abort();
  await assert.rejects(
    context.fetch("http://127.0.0.1", { signal: caller.signal }),
    (error) => error instanceof Error && error.name === "AbortError",
  );
});

test("SQLite session storage scopes events by agent", {
  skip: sqliteAvailable ? false : "better-sqlite3 is not installed",
}, async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orcha-sqlite-"));
  try {
    const alpha = new NodeSqliteSessionStore(
      ".orcha/sessions",
      root,
      "alpha",
    );
    const beta = new NodeSqliteSessionStore(
      ".orcha/sessions",
      root,
      "beta",
    );
    const event = {
      sequence: 1,
      type: "session.created",
      timestamp: "2026-09-30T00:00:00.000Z",
      data: { agent: "alpha" },
    };

    await alpha.append("ses_shared", [event]);

    assert.deepEqual(await alpha.read("ses_shared"), [event]);
    assert.deepEqual(await alpha.listSessionIds(), ["ses_shared"]);
    assert.deepEqual(await beta.read("ses_shared"), []);
    assert.deepEqual(await beta.listSessionIds(), []);
    assert.equal(
      await alpha.describeLocation("ses_shared"),
      resolve(root, ".orcha/sessions/orcha-sqlite.db"),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("JSONL storage persists cloud acknowledgements across instances", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orcha-jsonl-ack-"));
  try {
    const first = new NodeJsonlSessionStore(
      ".orcha/sessions",
      root,
      "support",
    );
    await first.setCloudAcknowledgement("ses_ack", 7);
    await first.setCloudAcknowledgement("ses_ack", 3);
    const restarted = new NodeJsonlSessionStore(
      ".orcha/sessions",
      root,
      "support",
    );
    await Promise.all([
      first.setCloudAcknowledgement("ses_ack", 9),
      restarted.setCloudAcknowledgement("ses_ack", 8),
    ]);
    assert.equal(await restarted.getCloudAcknowledgement("ses_ack"), 9);
    assert.deepEqual(await restarted.listSessionIds(), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("JSONL storage seeks bounded event tails through a durable index", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orcha-jsonl-tail-"));
  try {
    const store = new NodeJsonlSessionStore(
      ".orcha/sessions",
      root,
      "support",
    );
    const events = Array.from({ length: 250 }, (_, index) => ({
      sequence: index + 1,
      type: "message.created",
      timestamp: "2026-09-30T00:00:00.000Z",
      data: { index },
    }));
    await store.append("ses_tail", events);
    const path = await store.describeLocation("ses_tail");
    const source = await readFile(path, "utf8");
    await writeFile(path, `!${source.slice(1)}`, "utf8");
    const restarted = new NodeJsonlSessionStore(
      ".orcha/sessions",
      root,
      "support",
    );
    assert.deepEqual(
      await restarted.readAfterSequence("ses_tail", 200, 25),
      events.slice(200, 225),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("SQLite storage persists agent-scoped cloud acknowledgements", {
  skip: sqliteAvailable ? false : "better-sqlite3 is not installed",
}, async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orcha-sqlite-ack-"));
  try {
    const alpha = new NodeSqliteSessionStore(
      ".orcha/sessions",
      root,
      "alpha",
    );
    const beta = new NodeSqliteSessionStore(
      ".orcha/sessions",
      root,
      "beta",
    );
    await alpha.setCloudAcknowledgement("ses_ack", 4);
    await alpha.setCloudAcknowledgement("ses_ack", 2);
    assert.equal(await alpha.getCloudAcknowledgement("ses_ack"), 4);
    assert.equal(await beta.getCloudAcknowledgement("ses_ack"), 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("session storage migration is idempotent in both directions", {
  skip: sqliteAvailable ? false : "better-sqlite3 is not installed",
}, async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orcha-storage-migration-"));
  try {
    const jsonl = new NodeJsonlSessionStore(
      ".orcha/sessions",
      root,
      "testAgent",
    );
    const sqlite = new NodeSqliteSessionStore(
      ".orcha/sessions",
      root,
      "testAgent",
    );
    const events = [
      {
        sequence: 1,
        type: "session.created",
        timestamp: "2026-09-30T00:00:00.000Z",
        data: { agent: "testAgent" },
      },
      {
        sequence: 2,
        type: "run.started",
        timestamp: "2026-09-30T00:00:01.000Z",
        run: 1,
        data: { status: "running" },
      },
    ];
    await jsonl.append("ses_migrate", events);

    assert.deepEqual(
      await migrateSessionStore(jsonl, sqlite),
      { sessions: 1, events: 2 },
    );
    assert.deepEqual(await sqlite.read("ses_migrate"), events);
    assert.deepEqual(
      await migrateSessionStore(jsonl, sqlite),
      { sessions: 1, events: 0 },
    );
    assert.deepEqual(
      await migrateSessionStore(sqlite, jsonl),
      { sessions: 1, events: 0 },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("writes a useful JSONL timeline for a successful model run", async () => {
  const fixture = await createRuntimeFixture();
  try {
    const execution = fixture.client.testAgent.run("hello");
    assert.match(execution.sessionId, /^ses_/);
    const result = await execution.result;

    assert.equal(result.status, "completed");
    assert.equal(execution.sessionId, result.sessionId);
    assert.equal(result.output, "mock-response-1");
    assert.deepEqual(result.usage, {
      inputTokens: 7,
      outputTokens: 3,
      reasoningTokens: null,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
    });

    const events = await readSessionEvents(fixture.root, result.sessionId);
    assert.deepEqual(
      events.map((event) => event.type),
      [
        "session.created",
        "run.started",
        "message.created",
        "message.created",
        "run.completed",
      ],
    );
    assert.deepEqual(
      events.map((event) => event.sequence),
      [1, 2, 3, 4, 5],
    );
    assert.equal(events[3].data.role, "assistant");
    assert.equal(events[3].data.responseId, "msg_mock_1");
    assert.equal(events[3].data.stopReason, "end_turn");
    assert.equal(typeof events[3].data.durationMs, "number");
    assert.equal(events[4].data.status, "completed");
    assert.match(fixture.requests[0].system, /## Available actions/);
    assert.match(fixture.requests[0].system, /calculate_invoice_total/);
    assert.doesNotMatch(
      fixture.requests[0].system,
      /request_invoice_approval/,
    );
  } finally {
    await fixture.dispose();
  }
});

test("loads discovered skills lazily and keeps them active across runs", async () => {
  const fixture = await createRuntimeFixture(
    (_requests, index) =>
      index <= 2
        ? {
            id: `msg_load_skill_${index}`,
            stop_reason: "tool_use",
            content: [
              {
                type: "tool_use",
                id: `toolu_load_skill_${index}`,
                name: "load_skill",
                input: { name: "incident_triage" },
              },
            ],
          }
        : {
            id: `msg_skill_complete_${index}`,
            stop_reason: "end_turn",
            content: [{ type: "text", text: `skill-response-${index}` }],
          },
    {
      skills: {
        incident_triage: {
          name: "incident_triage",
          directoryName: "incidentTriage",
          description: "Triage degraded production services.",
          triggers: ["A service has elevated latency or errors."],
          instructions:
            "Inspect confirmed telemetry before recommending mitigation.",
        },
      },
    },
  );
  try {
    const first = await fixture.client.testAgent.run("Checkout is slow.").result;

    assert.equal(first.status, "completed");
    assert.match(fixture.requests[0].system, /incident_triage/);
    assert.match(fixture.requests[0].system, /elevated latency or errors/);
    assert.doesNotMatch(
      fixture.requests[0].system,
      /Inspect confirmed telemetry/,
    );
    assert.deepEqual(
      fixture.requests[0].tools.find(
        (tool) => tool.name === "load_skill",
      ).input_schema.properties.name.enum,
      ["incident_triage"],
    );
    assert.match(
      fixture.requests[1].system,
      /Inspect confirmed telemetry before recommending mitigation/,
    );
    assert.equal(
      fixture.requests[2].system.match(
        /Inspect confirmed telemetry before recommending mitigation/g,
      ).length,
      1,
    );

    const firstEvents = await readSessionEvents(
      fixture.root,
      first.sessionId,
    );
    const skillEvents = firstEvents.filter(
      (event) => event.type === "skill.loaded",
    );
    assert.equal(
      firstEvents.filter(
        (event) => event.type === "skill.requested",
      ).length,
      2,
    );
    assert.equal(skillEvents.length, 2);
    assert.equal(skillEvents[0].data.name, "incident_triage");
    assert.equal(skillEvents[0].data.alreadyLoaded, false);
    assert.equal(skillEvents[1].data.alreadyLoaded, true);
    assert.equal("run" in skillEvents[0], false);
    const history = await fixture.client.testAgent.history(first.sessionId);
    assert.equal(
      history.items.some(
        (item) =>
          item.type === "skill" &&
          item.name === "incident_triage",
      ),
      true,
    );

    const resumed = await fixture.client.testAgent.resume(
      first.sessionId,
      "Continue.",
    ).result;
    assert.equal(resumed.status, "completed");
    assert.match(
      fixture.requests[3].system,
      /Inspect confirmed telemetry before recommending mitigation/,
    );
    const resumedEvents = await readSessionEvents(
      fixture.root,
      first.sessionId,
    );
    assert.equal(
      resumedEvents.filter((event) => event.type === "skill.loaded").length,
      2,
    );
  } finally {
    await fixture.dispose();
  }
});

test("returns failed skill loads to the model without failing the run", async () => {
  const fixture = await createRuntimeFixture(
    (_requests, index) =>
      index === 1
        ? {
            id: "msg_unknown_skill",
            stop_reason: "tool_use",
            content: [
              {
                type: "tool_use",
                id: "toolu_unknown_skill",
                name: "load_skill",
                input: { name: "unknown_skill" },
              },
            ],
          }
        : {
            id: "msg_unknown_skill_recovered",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Skill unavailable." }],
          },
    {
      skills: {
        known_skill: {
          name: "known_skill",
          directoryName: "knownSkill",
          description: "A known procedure.",
          instructions: "Follow the known procedure.",
        },
      },
    },
  );
  try {
    const result = await fixture.client.testAgent.run("Load a skill.").result;

    assert.equal(result.status, "completed");
    assert.equal(result.output, "Skill unavailable.");
    const events = await readSessionEvents(fixture.root, result.sessionId);
    assert.equal(
      events.some((event) => event.type === "skill.requested"),
      true,
    );
    assert.equal(
      events.some((event) => event.type === "skill.failed"),
      true,
    );
    assert.equal(
      events.some((event) => event.type === "skill.loaded"),
      false,
    );
    const toolResult = fixture.requests[1].messages
      .flatMap((message) =>
        Array.isArray(message.content) ? message.content : [],
      )
      .find((block) => block.type === "tool_result");
    assert.equal(toolResult.is_error, true);
  } finally {
    await fixture.dispose();
  }
});

test("evaluates every completed run against registered model-graded metrics", async () => {
  let releaseEvaluation = () => {};
  const evaluationGate = new Promise((resolveGate) => {
    releaseEvaluation = resolveGate;
  });
  const fixture = await createRuntimeFixture(
    async (_requests, index) => {
      if (index === 1) {
        return {
          id: "msg_subject",
          stop_reason: "end_turn",
          content: [
            {
              type: "text",
              text: "The confirmed status is processing.",
            },
          ],
        };
      }
      await evaluationGate;
      return {
        id: "msg_evaluator",
        stop_reason: "end_turn",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              metrics: [
                {
                  name: "groundedness",
                  score: 0.95,
                  reasoning:
                    "The response labels the status as confirmed for client@example.com ($12,500.00).",
                  evidence: [
                    "The confirmed status is processing for SSN 123-45-6789.",
                  ],
                },
              ],
            }),
          },
        ],
      };
    },
    {
      evaluations: {
        response_quality: {
          name: "response_quality",
          directoryName: "responseQuality",
          enabled: true,
          provider: "anthropic",
          model: "claude-evaluator",
          instructions: "Judge only whether confirmed facts are identified.",
          metrics: [
            {
              name: "groundedness",
              description:
                "The response distinguishes confirmed facts from assumptions.",
              threshold: 0.8,
            },
          ],
        },
      },
    },
  );
  try {
    const execution = fixture.client.testAgent.run(
      "What is the subscription status?",
    );
    const result = await execution.result;

    assert.equal(result.status, "completed");
    assert.equal(result.output, "The confirmed status is processing.");
    const pendingEvents = await readSessionEvents(
      fixture.root,
      result.sessionId,
    );
    assert.equal(
      pendingEvents.some(
        (event) => event.type === "evaluation.requested",
      ),
      true,
    );
    assert.equal(
      pendingEvents.some(
        (event) => event.type === "evaluation.completed",
      ),
      false,
    );
    releaseEvaluation();
    const evaluations = await execution.evaluations;
    assert.equal(evaluations.length, 1);
    assert.equal(evaluations[0].status, "passed");
    assert.equal(evaluations[0].metrics[0].score, 0.95);
    assert.equal(evaluations[0].metrics[0].passed, true);
    assert.doesNotMatch(
      evaluations[0].metrics[0].reasoning,
      /client@example\.com|12,500/,
    );
    assert.doesNotMatch(
      evaluations[0].metrics[0].evidence[0],
      /123-45-6789/,
    );
    assert.match(
      fixture.requests[1].system,
      /impartial evaluator/,
    );
    assert.match(
      fixture.requests[1].system,
      /Never expose, repeat, or quote any sensitive information in reasoning or evidence/,
    );
    assert.match(
      JSON.stringify(fixture.requests[1].messages),
      /Judge only whether confirmed facts are identified/,
    );
    assert.equal(fixture.requests[1].model, "claude-evaluator");

    const events = await readSessionEvents(fixture.root, result.sessionId);
    assert.equal(
      events.some((event) => event.type === "evaluation.requested"),
      true,
    );
    assert.equal(
      events.some((event) => event.type === "evaluation.completed"),
      true,
    );
  } finally {
    releaseEvaluation();
    await fixture.dispose();
  }
});

test("fails agent tests when evaluation thresholds are missed", async () => {
  const fixture = await createRuntimeFixture(
    (_requests, index) =>
      index === 1
        ? {
            id: "msg_test_subject",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "I think it is fine." }],
          }
        : {
            id: "msg_test_evaluator",
            stop_reason: "end_turn",
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  metrics: [
                    {
                      name: "groundedness",
                      score: 0.2,
                      reasoning:
                        "The response provides no supporting evidence.",
                      evidence: ["I think it is fine."],
                    },
                  ],
                }),
              },
            ],
          },
    {
      evaluations: {
        response_quality: {
          name: "response_quality",
          directoryName: "responseQuality",
          enabled: true,
          provider: "anthropic",
          model: "claude-evaluator",
          metrics: [
            {
              name: "groundedness",
              description: "The response is supported by session evidence.",
              threshold: 0.8,
            },
          ],
        },
      },
    },
  );
  try {
    const testsDirectory = resolve(
      fixture.root,
      "orcha/testAgent/tests",
    );
    await writeProjectFiles(testsDirectory, {
      "quality/index.json": JSON.stringify({
        input: { content: "Assess the available evidence." },
        actions: {
          calculate_invoice_total: { responses: [] },
          request_invoice_approval: { responses: [] },
        },
        expect: { status: "completed", actions: [] },
      }),
    });

    const report = await runTests(fixture.client);

    assert.equal(report.status, "failed");
    assert.equal(report.cases[0].evaluations[0].status, "failed");
    assert.equal(
      report.cases[0].assertions.some(
        (assertion) =>
          assertion.path === "evaluations.response_quality" &&
          assertion.passed === false,
      ),
      true,
    );
  } finally {
    await fixture.dispose();
  }
});

test("auto-discovers enabled skills and evaluations", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-skills-"));
  try {
    await writeProjectFiles(root, {
      "agent/index.json": JSON.stringify({
        name: "Test Agent",
        description: "Exercise compiled skills and evaluations.",
        provider: "anthropic",
        model: "claude-test",
      }),
      "agent/instructions.md": "You are a test agent.",
      "agent/actions/draft/index.json": JSON.stringify({
        enabled: false,
      }),
      "agent/skills/incidentTriage/index.json": JSON.stringify({
        name: "incident_triage",
        description: "Triage degraded production services.",
        triggers: ["A service is degraded."],
      }),
      "agent/skills/incidentTriage/instructions.md":
        "Inspect confirmed telemetry first.",
      "agent/skills/draft/index.json": JSON.stringify({
        enabled: false,
      }),
      "agent/evaluations/responseQuality/index.json": JSON.stringify({
        name: "response_quality",
        description: "Response correctness.",
        instructions: "Judge the response against the recorded evidence.",
        provider: "openai",
        model: "gpt-evaluator",
        metrics: [
          {
            name: "correctness",
            description: "The response is correct.",
            threshold: 0.8,
          },
        ],
      }),
      "agent/evaluations/draft/index.json": JSON.stringify({
        enabled: false,
      }),
    });

    const bundle = compileRegistry({ testAgent: "./agent" }, root);

    assert.deepEqual(Object.keys(bundle.agents.testAgent.skills), [
      "incident_triage",
    ]);
    assert.deepEqual(
      bundle.agents.testAgent.skills.incident_triage,
      {
        name: "incident_triage",
        description: "Triage degraded production services.",
        triggers: ["A service is degraded."],
        directoryName: "incidentTriage",
        instructions: "Inspect confirmed telemetry first.",
      },
    );
    assert.deepEqual(
      Object.keys(bundle.agents.testAgent.evaluations),
      ["response_quality"],
    );
    assert.deepEqual(
      bundle.agents.testAgent.evaluations.response_quality,
      {
        name: "response_quality",
        description: "Response correctness.",
        instructions: "Judge the response against the recorded evidence.",
        provider: "openai",
        model: "gpt-evaluator",
        metrics: [
          {
            name: "correctness",
            description: "The response is correct.",
            threshold: 0.8,
          },
        ],
        enabled: true,
        directoryName: "responseQuality",
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("compiles explicitly registered private subagents", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-subagents-"));
  try {
    await writeProjectFiles(root, {
      "coordinator/index.json": JSON.stringify({
        name: "Coordinator",
        provider: "anthropic",
        model: "claude-test",
      }),
      "coordinator/instructions.md": "Coordinate the final response.",
      "researcher/index.json": JSON.stringify({
        name: "Researcher",
        provider: "openai",
        model: "gpt-test",
      }),
      "researcher/instructions.md": "Return verified findings.",
    });

    const bundle = compileRegistry(
      {
        coordinator: {
          path: "./coordinator",
          subagents: {
            researcher: "./researcher",
          },
        },
      },
      root,
    );

    assert.deepEqual(Object.keys(bundle.agents), ["coordinator"]);
    assert.equal(bundle.agents.coordinator.key, "coordinator");
    assert.equal(bundle.agents.coordinator.name, "Coordinator");
    assert.equal(
      bundle.agents.coordinator.subagents.researcher.key,
      "researcher",
    );
    assert.equal(
      bundle.agents.coordinator.subagents.researcher.description,
      undefined,
    );
    assert.equal(bundle.agents.coordinator.subagentPolicy.maxPerRun, 10);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("compiles and runs nested subagent chains and rejects circular subagent chains", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-nested-subagents-"));
  try {
    await writeProjectFiles(root, {
      "documentParser/index.json": JSON.stringify({
        name: "Document Parser",
        provider: "anthropic",
        model: "parser-model",
      }),
      "documentParser/instructions.md": "Parse the document.",
      "taxAxisAnalysis/index.json": JSON.stringify({
        name: "Tax Axis Analysis",
        provider: "anthropic",
        model: "analysis-model",
      }),
      "taxAxisAnalysis/instructions.md": "Analyze tax data.",
      "taxAxisPipelineTester/index.json": JSON.stringify({
        name: "Tax Axis Pipeline Tester",
        provider: "anthropic",
        model: "pipeline-model",
      }),
      "taxAxisPipelineTester/instructions.md":
        "Orchestrate documentParser and taxAxisAnalysis.",
      "nkskTester/index.json": JSON.stringify({
        name: "NKSK Tester",
        provider: "anthropic",
        model: "nksk-model",
      }),
      "nkskTester/instructions.md": "Invoke taxAxisPipelineTester.",
    });

    const registrations = {
      documentParser: "./documentParser",
      taxAxisAnalysis: "./taxAxisAnalysis",
      taxAxisPipelineTester: {
        path: "./taxAxisPipelineTester",
        subagents: {
          documentParser: "./documentParser",
          taxAxisAnalysis: "./taxAxisAnalysis",
        },
      },
      nkskTester: {
        path: "./nkskTester",
        subagents: {
          taxAxisPipelineTester: "./taxAxisPipelineTester",
        },
      },
    };
    const bundle = compileRegistry(registrations, root);

    assert.deepEqual(
      Object.keys(
        bundle.agents.nkskTester.subagents.taxAxisPipelineTester.subagents,
      ),
      ["documentParser", "taxAxisAnalysis"],
    );

    const usage = {
      inputTokens: 1,
      outputTokens: 1,
      reasoningTokens: null,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    const seenModels = [];
    const client = createOrcha(
      () => bundle,
      async (_provider, _configuration, request) => {
        seenModels.push(request.model);
        if (
          request.model === "nksk-model" &&
          seenModels.filter((m) => m === "nksk-model").length === 1
        ) {
          const call = {
            type: "tool_call",
            callId: "call_pipeline_1",
            name: "run_agent",
            arguments: {
              agent: "taxAxisPipelineTester",
              input: "Run the pipeline.",
            },
          };
          return {
            output: "",
            stopReason: "tool_call",
            content: [call],
            toolCalls: [call],
            usage,
          };
        }
        if (
          request.model === "pipeline-model" &&
          seenModels.filter((m) => m === "pipeline-model").length === 1
        ) {
          const call = {
            type: "tool_call",
            callId: "call_parser_1",
            name: "run_agent",
            arguments: {
              agent: "documentParser",
              input: "Parse this PDF.",
            },
          };
          return {
            output: "",
            stopReason: "tool_call",
            content: [call],
            toolCalls: [call],
            usage,
          };
        }
        if (request.model === "parser-model") {
          return {
            output: "Parsed document chunks.",
            stopReason: "end_turn",
            content: [{ type: "text", text: "Parsed document chunks." }],
            toolCalls: [],
            usage,
          };
        }
        if (request.model === "pipeline-model") {
          return {
            output: "Pipeline finished with parsed chunks.",
            stopReason: "end_turn",
            content: [
              { type: "text", text: "Pipeline finished with parsed chunks." },
            ],
            toolCalls: [],
            usage,
          };
        }
        return {
          output: "NKSK verified pipeline output.",
          stopReason: "end_turn",
          content: [{ type: "text", text: "NKSK verified pipeline output." }],
          toolCalls: [],
          usage,
        };
      },
    );
    client.init({
      root,
      providers: { anthropic: "test-key" },
      agents: registrations,
    });

    const result = await client.nkskTester.run("Start nested test.").result;
    assert.equal(result.status, "completed");
    assert.equal(result.output, "NKSK verified pipeline output.");
    assert.deepEqual(seenModels, [
      "nksk-model",
      "pipeline-model",
      "parser-model",
      "pipeline-model",
      "nksk-model",
    ]);

    assert.throws(
      () =>
        compileRegistry(
          {
            agentA: {
              path: "./nkskTester",
              subagents: { agentB: "./taxAxisPipelineTester" },
            },
            agentB: {
              path: "./taxAxisPipelineTester",
              subagents: { agentC: "./documentParser" },
            },
            agentC: {
              path: "./documentParser",
              subagents: { agentA: "./nkskTester" },
            },
          },
          root,
        ),
      /Circular subagent registration detected: agentA -> agentB -> agentC -> agentA\./,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("compiles named MCP connections for agents and subagents", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-mcp-"));
  try {
    await writeProjectFiles(root, {
      "coordinator/index.json": JSON.stringify({
        name: "Coordinator",
        provider: "anthropic",
        model: "claude-test",
      }),
      "coordinator/instructions.md": "Coordinate the response.",
      "researcher/index.json": JSON.stringify({
        name: "Researcher",
        provider: "openai",
        model: "gpt-test",
      }),
      "researcher/instructions.md": "Research the request.",
      "mcp/github/index.json": JSON.stringify({
        transport: "streamable-http",
        url: "https://mcp.example.com",
        headers: {
          Authorization: "Bearer ${GITHUB_MCP_TOKEN}",
        },
      }),
      "mcp/local/index.json": JSON.stringify({
        transport: "stdio",
        command: "node",
        args: ["server.mjs"],
      }),
    });

    const bundle = compileRegistry(
      {
        coordinator: {
          path: "./coordinator",
          mcp: { github: "./mcp/github" },
          subagents: {
            researcher: {
              path: "./researcher",
              mcp: { github: "./mcp/github" },
            },
          },
        },
      },
      root,
      "native",
      "browser",
    );

    assert.equal(
      bundle.agents.coordinator.mcpServers.github.url,
      "https://mcp.example.com",
    );
    assert.equal(
      bundle.agents.coordinator.subagents.researcher.mcpServers.github.key,
      "github",
    );
    assert.throws(
      () =>
        compileRegistry(
          {
            coordinator: {
              path: "./coordinator",
              mcp: { local: "./mcp/local" },
            },
          },
          root,
          "native",
          "react-native",
        ),
      /stdio.*only available for the node target/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("discovers and executes MCP tools through the provider tool loop", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-mcp-runtime-"));
  const mcpCalls = [];
  const providerRequests = [];
  setMcpClientFactory(async (_server, credentials) => {
    assert.equal(credentials.MCP_TOKEN, "secret");
    return {
      async listTools() {
        return [
          {
            name: "get_issue",
            description: "Get one issue.",
            inputSchema: {
              type: "object",
              properties: { key: { type: "string" } },
              required: ["key"],
            },
          },
        ];
      },
      async callTool(name, arguments_) {
        mcpCalls.push({ name, arguments: arguments_ });
        return { output: { title: "Fix MCP" } };
      },
      async close() {},
    };
  });
  const usage = {
    inputTokens: 1,
    outputTokens: 1,
    reasoningTokens: null,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  let round = 0;
  const client = createOrcha(
    () => ({
      schemaVersion: 1,
      agents: {
        support: {
          key: "support",
          name: "Support",
          provider: "anthropic",
          model: "test-model",
          systemPrompt: "Use available tools.",
          outputType: "text",
          actions: {},
          skills: {},
          evaluations: {},
          mcpServers: {
            github: {
              key: "github",
              directoryName: "./mcp/github",
              transport: "streamable-http",
              url: "https://mcp.example.com",
            },
          },
          subagents: {},
        },
      },
    }),
    async (_provider, _configuration, request) => {
      providerRequests.push(request);
      round += 1;
      if (round === 1) {
        const toolCall = {
          type: "tool_call",
          callId: "mcp_1",
          name: "github__get_issue",
          arguments: { key: "ORC-1" },
        };
        return {
          output: "",
          stopReason: "tool_call",
          content: [toolCall],
          toolCalls: [toolCall],
          usage,
        };
      }
      return {
        output: "Issue loaded.",
        stopReason: "end_turn",
        content: [{ type: "text", text: "Issue loaded." }],
        toolCalls: [],
        usage,
      };
    },
  );
  client.init({
    root,
    providers: { anthropic: "test-key" },
    agents: { support: "./support" },
    mcp: { credentials: { MCP_TOKEN: "secret" } },
  });

  try {
    const result = await client.support.run("Load ORC-1").result;
    assert.equal(result.status, "completed");
    assert.equal(providerRequests[0].tools[0].name, "github__get_issue");
    assert.deepEqual(mcpCalls, [
      { name: "get_issue", arguments: { key: "ORC-1" } },
    ]);
    const events = await client.support.events(result.sessionId);
    assert.ok(
      events.events.some(
        (event) =>
          event.type === "action.completed" &&
          event.data.source === "mcp",
      ),
    );
  } finally {
    await client.support._close?.();
    await rm(root, { recursive: true, force: true });
  }
});

test("runs a private subagent in a linked durable session", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-subagent-runtime-"));
  const requests = [];
  const usage = {
    inputTokens: 1,
    outputTokens: 1,
    reasoningTokens: null,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  const childManifest = {
    key: "researcher",
    name: "Researcher",
    provider: "anthropic",
    model: "child-model",
    systemPrompt: "Research the delegated task.",
    outputType: "text",
    actions: {},
    skills: {},
    evaluations: {},
    subagents: {},
  };
  const bundle = {
    schemaVersion: 1,
    agents: {
      coordinator: {
        key: "coordinator",
        name: "Coordinator",
        provider: "anthropic",
        model: "parent-model",
        systemPrompt: "Delegate research when needed.",
        outputType: "text",
        actions: {},
        skills: {},
        evaluations: {},
        subagentPolicy: { maxPerRun: 10 },
        subagents: { researcher: childManifest },
      },
      otherCoordinator: {
        key: "otherCoordinator",
        name: "Other Coordinator",
        provider: "anthropic",
        model: "other-parent-model",
        systemPrompt: "Coordinate unrelated work.",
        outputType: "text",
        actions: {},
        skills: {},
        evaluations: {},
        subagentPolicy: { maxPerRun: 10 },
        subagents: { researcher: childManifest },
      },
    },
  };
  const client = createOrcha(
    () => bundle,
    async (_provider, _configuration, request) => {
      requests.push(request);
      if (request.model === "child-model") {
        return {
          output: "Verified child finding.",
          stopReason: "end_turn",
          content: [{ type: "text", text: "Verified child finding." }],
          toolCalls: [],
          usage,
        };
      }
      if (requests.filter((item) => item.model === "parent-model").length <= 2) {
        const toolCall = {
          type: "tool_call",
          callId: "delegate_1",
          name: "run_agent",
          arguments: {
            agent: "researcher",
            input: [
              {
                filePath: "./evidence/claim.pdf",
              },
            ],
          },
        };
        return {
          output: "",
          stopReason: "tool_call",
          content: [toolCall],
          toolCalls: [toolCall],
          usage,
        };
      }
      return {
        output: "Parent used the verified finding.",
        stopReason: "end_turn",
        content: [
          { type: "text", text: "Parent used the verified finding." },
        ],
        toolCalls: [],
        usage,
      };
    },
  );
  client.init({
    root,
    providers: { anthropic: "test-key" },
    agents: {
      coordinator: {
        path: "./coordinator",
        subagents: { researcher: "./researcher" },
      },
      otherCoordinator: {
        path: "./otherCoordinator",
        subagents: { researcher: "./researcher" },
      },
    },
  });

  try {
    const result = await client.coordinator.run("Research this.").result;
    assert.equal(result.status, "completed");
    assert.equal(result.output, "Parent used the verified finding.");

    const parentEvents = await readSessionEvents(root, result.sessionId);
    assert.deepEqual(
      parentEvents
        .filter((event) => event.type.startsWith("subagent."))
        .map((event) => event.type),
      ["subagent.initiated", "subagent.completed"],
    );
    const childSessionId = parentEvents.find(
      (event) => event.type === "subagent.initiated",
    ).data.sessionId;
    const childHistory = await client.coordinator.subagentHistory(
      childSessionId,
    );
    const childEvents = await client.coordinator.subagentEvents(
      childSessionId,
      { pageSize: 100 },
    );
    assert.equal(childHistory.lineage.parentSessionId, result.sessionId);
    assert.equal(childHistory.lineage.parentCallId, "delegate_1");
    assert.equal(childHistory.lastOutput, "Verified child finding.");
    assert.equal(childEvents.agent, "researcher");
    assert.equal(
      childEvents.events.some((event) => event.type === "run.completed"),
      true,
    );
    await assert.rejects(
      client.otherCoordinator.subagentHistory(childSessionId),
      /was not found for agent "otherCoordinator"/,
    );
    assert.equal(
      requests.filter((request) => request.model === "child-model").length,
      1,
    );
    const childRequest = requests.find(
      (request) => request.model === "child-model",
    );
    assert.deepEqual(childRequest.messages[0].content, [
      {
        type: "text",
        text: "Process the attached content according to your agent instructions.",
      },
      {
        type: "file",
        filePath: resolve(root, "evidence/claim.pdf"),
        mimeType: "application/pdf",
      },
    ]);
    assert.equal(
      requests.at(-1).messages
        .flatMap((message) =>
          message.role === "tool" ? message.results : [],
        )
        .some(
          (toolResult) =>
            toolResult.output.childSessionId === childSessionId &&
            toolResult.output.output === "Verified child finding.",
        ),
      true,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("run_agent exposes a fixed content[] block schema and supports text and json blocks", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-subagent-json-block-"));
  const usage = {
    inputTokens: 1,
    outputTokens: 1,
    reasoningTokens: null,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  const bundle = {
    schemaVersion: 1,
    agents: {
      coordinator: {
        key: "coordinator",
        name: "Coordinator",
        provider: "anthropic",
        model: "parent-model",
        systemPrompt: "Delegate structured tasks.",
        outputType: "text",
        actions: {},
        skills: {},
        evaluations: {},
        mcpServers: {},
        subagentPolicy: { maxPerRun: 10 },
        subagents: {
          specialist: {
            key: "specialist",
            name: "Specialist",
            provider: "anthropic",
            model: "child-model",
            systemPrompt: "Handle structured payload.",
            outputType: "text",
            actions: {},
            skills: {},
            evaluations: {},
            mcpServers: {},
            subagents: {},
          },
        },
      },
    },
  };
  const requests = [];
  const client = createOrcha(
    () => bundle,
    async (_provider, _configuration, request) => {
      requests.push(request);
      if (request.model === "child-model") {
        return {
          output: "Processed order ORD-42.",
          stopReason: "end_turn",
          content: [{ type: "text", text: "Processed order ORD-42." }],
          toolCalls: [],
          usage,
        };
      }
      if (requests.filter((item) => item.model === "parent-model").length === 1) {
        const call = {
          type: "tool_call",
          callId: "call_json_block",
          name: "run_agent",
          arguments: {
            agent: "specialist",
            content: [
              { type: "text", text: "Inspect this order." },
              {
                type: "json",
                data: { orderId: "ORD-42", flags: ["expedited", "vip"] },
              },
            ],
          },
        };
        return {
          output: "",
          stopReason: "tool_call",
          content: [call],
          toolCalls: [call],
          usage,
        };
      }
      return {
        output: "Done: Processed order ORD-42.",
        stopReason: "end_turn",
        content: [{ type: "text", text: "Done: Processed order ORD-42." }],
        toolCalls: [],
        usage,
      };
    },
  );
  client.init({
    root,
    providers: { anthropic: "test-key" },
    agents: {
      coordinator: {
        path: "./coordinator",
        subagents: { specialist: "./specialist" },
      },
    },
  });

  try {
    const result = await client.coordinator.run({
      content: [
        { type: "text", text: "Check order." },
        { type: "json", data: { orderId: "ORD-42" } },
      ],
    }).result;
    assert.equal(result.status, "completed");
    assert.equal(result.output, "Done: Processed order ORD-42.");

    const parentFirstRequest = requests.find(
      (request) => request.model === "parent-model",
    );
    const runAgentTool = parentFirstRequest.tools.find(
      (tool) => tool.name === "run_agent",
    );
    assert.deepEqual(runAgentTool.parameters.required, ["agent", "content"]);
    assert.equal(runAgentTool.parameters.properties.content.type, "array");

    const childRequest = requests.find(
      (request) => request.model === "child-model",
    );
    assert.deepEqual(childRequest.messages[0].content, [
      { type: "text", text: "Inspect this order." },
      {
        type: "text",
        text: JSON.stringify(
          { orderId: "ORD-42", flags: ["expedited", "vip"] },
          null,
          2,
        ),
      },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("allows a parent to complete while its child waits for a client action", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-paused-child-"));
  let parentCalls = 0;
  const usage = {
    inputTokens: 1,
    outputTokens: 1,
    reasoningTokens: null,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  const bundle = {
    schemaVersion: 1,
    agents: {
      coordinator: {
        key: "coordinator",
        name: "Coordinator",
        provider: "anthropic",
        model: "parent-model",
        systemPrompt: "Use the specialist when useful.",
        outputType: "text",
        actions: {},
        skills: {},
        evaluations: {},
        subagentPolicy: { maxPerRun: 10 },
        subagents: {
          specialist: {
            key: "specialist",
            name: "Specialist",
            provider: "anthropic",
            model: "child-model",
            systemPrompt: "Request confirmation when needed.",
            outputType: "text",
            actions: {
              request_confirmation: {
                name: "request_confirmation",
                directoryName: "requestConfirmation",
                description: "Request confirmation from the parent.",
                execution: "client",
                parameters: {
                  type: "object",
                  properties: {
                    question: { type: "string" },
                  },
                  required: ["question"],
                },
              },
            },
            skills: {},
            evaluations: {},
            subagents: {},
          },
        },
      },
    },
  };
  const client = createOrcha(
    () => bundle,
    async (_provider, _configuration, request) => {
      if (request.model === "child-model") {
        const toolCall = {
          type: "tool_call",
          callId: "confirmation_1",
          name: "request_confirmation",
          arguments: { question: "May I use the unverified source?" },
        };
        return {
          output: "",
          stopReason: "tool_call",
          content: [toolCall],
          toolCalls: [toolCall],
          usage,
        };
      }
      parentCalls += 1;
      if (parentCalls === 1) {
        const toolCall = {
          type: "tool_call",
          callId: "delegate_paused_child",
          name: "run_agent",
          arguments: {
            agent: "specialist",
            input: "Investigate the source.",
          },
        };
        return {
          output: "",
          stopReason: "tool_call",
          content: [toolCall],
          toolCalls: [toolCall],
          usage,
        };
      }
      return {
        output: "I completed without the unverified source.",
        stopReason: "end_turn",
        content: [
          {
            type: "text",
            text: "I completed without the unverified source.",
          },
        ],
        toolCalls: [],
        usage,
      };
    },
  );
  client.init({
    root,
    providers: { anthropic: "test-key" },
    agents: {
      coordinator: {
        path: "./coordinator",
        subagents: { specialist: "./specialist" },
      },
    },
  });

  try {
    const result = await client.coordinator.run("Investigate this.").result;
    assert.equal(result.status, "completed");
    assert.equal(result.output, "I completed without the unverified source.");

    const events = await readSessionEvents(root, result.sessionId);
    const pausedChild = events.find(
      (event) => event.type === "subagent.paused",
    );
    assert.equal(pausedChild.data.status, "waiting_for_client_action");
    assert.equal(pausedChild.data.clientToolCalls[0].name, "request_confirmation");
    assert.equal(
      events.some(
        (event) =>
          event.type === "run.paused" &&
          event.data.status === "waiting_for_subagent",
      ),
      false,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("recovers an interrupted delegation without creating another child", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-subagent-recovery-"));
  const sessionsDirectory = resolve(root, ".orcha/sessions");
  await Promise.all([
    mkdir(resolve(sessionsDirectory, "coordinator"), { recursive: true }),
    mkdir(resolve(sessionsDirectory, "researcher"), { recursive: true }),
  ]);
  const parentSessionId = "ses_interrupted_parent";
  const childSessionId = "ses_completed_child";
  const timestamp = "2026-09-18T00:00:00.000Z";
  const usage = {
    inputTokens: 1,
    outputTokens: 1,
    reasoningTokens: null,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  const parentEvents = [
    {
      sequence: 1,
      type: "session.created",
      timestamp,
      data: {
        schemaVersion: 1,
        sessionId: parentSessionId,
        agent: "coordinator",
        status: "active",
        metadata: {},
        variables: {},
      },
    },
    {
      sequence: 2,
      type: "run.started",
      timestamp,
      run: 1,
      data: {
        status: "running",
        agent: "coordinator",
        provider: "anthropic",
        model: "parent-model",
        clientCapabilities: [],
      },
    },
    {
      sequence: 3,
      type: "message.created",
      timestamp,
      run: 1,
      data: {
        role: "user",
        content: [{ type: "text", text: "Research this." }],
      },
    },
    {
      sequence: 4,
      type: "message.created",
      timestamp,
      run: 1,
      data: {
        role: "assistant",
        status: "completed",
        provider: "anthropic",
        model: "parent-model",
        content: [
          {
            type: "tool_call",
            callId: "delegate_recovery",
            name: "run_agent",
            arguments: {
              agent: "researcher",
              input: "Verify the claim.",
            },
          },
        ],
        usage,
      },
    },
    {
      sequence: 5,
      type: "subagent.initiated",
      timestamp,
      run: 1,
      data: {
        callId: "delegate_recovery",
        agent: "researcher",
        sessionId: childSessionId,
        status: "running",
      },
    },
  ];
  const childEvents = [
    {
      sequence: 1,
      type: "session.created",
      timestamp,
      data: {
        schemaVersion: 1,
        sessionId: childSessionId,
        agent: "researcher",
        status: "active",
        metadata: {},
        variables: {},
        lineage: {
          origin: "delegated",
          parentAgent: "coordinator",
          parentSessionId,
          parentCallId: "delegate_recovery",
        },
      },
    },
    {
      sequence: 2,
      type: "run.started",
      timestamp,
      run: 1,
      data: {
        status: "running",
        agent: "researcher",
        provider: "anthropic",
        model: "child-model",
        clientCapabilities: [],
      },
    },
    {
      sequence: 3,
      type: "message.created",
      timestamp,
      run: 1,
      data: {
        role: "user",
        content: [{ type: "text", text: "Verify the claim." }],
      },
    },
    {
      sequence: 4,
      type: "message.created",
      timestamp,
      run: 1,
      data: {
        role: "assistant",
        status: "completed",
        provider: "anthropic",
        model: "child-model",
        content: [{ type: "text", text: "Verified before restart." }],
        usage,
      },
    },
    {
      sequence: 5,
      type: "run.completed",
      timestamp,
      run: 1,
      data: { status: "completed", durationMs: 1, usage },
    },
  ];
  await Promise.all([
    writeFile(
      resolve(sessionsDirectory, "coordinator", `${parentSessionId}.jsonl`),
      `${parentEvents.map((event) => JSON.stringify(event)).join("\n")}\n`,
    ),
    writeFile(
      resolve(sessionsDirectory, "researcher", `${childSessionId}.jsonl`),
      `${childEvents.map((event) => JSON.stringify(event)).join("\n")}\n`,
    ),
  ]);

  const requests = [];
  const childManifest = {
    key: "researcher",
    name: "Researcher",
    provider: "anthropic",
    model: "child-model",
    systemPrompt: "Verify delegated claims.",
    outputType: "text",
    actions: {},
    skills: {},
    evaluations: {},
    subagents: {},
  };
  const bundle = {
    schemaVersion: 1,
    agents: {
      coordinator: {
        key: "coordinator",
        name: "Coordinator",
        provider: "anthropic",
        model: "parent-model",
        systemPrompt: "Use recovered child results.",
        outputType: "text",
        actions: {},
        skills: {},
        evaluations: {},
        subagentPolicy: { maxPerRun: 10 },
        subagents: { researcher: childManifest },
      },
    },
  };
  const client = createOrcha(
    () => bundle,
    async (_provider, _configuration, request) => {
      requests.push(request);
      return {
        output: "Recovered the existing result.",
        stopReason: "end_turn",
        content: [
          { type: "text", text: "Recovered the existing result." },
        ],
        toolCalls: [],
        usage,
      };
    },
  );
  client.init({
    root,
    providers: { anthropic: "test-key" },
    agents: {
      coordinator: {
        path: "./coordinator",
        subagents: { researcher: "./researcher" },
      },
    },
  });

  try {
    const result = await client.coordinator.resume(parentSessionId).result;
    assert.equal(result.status, "completed");
    assert.equal(result.output, "Recovered the existing result.");
    assert.deepEqual(
      requests[0].messages.map((message) => message.role),
      ["user", "assistant", "tool", "user"],
    );
    assert.equal(
      requests[0].messages[2].results[0].output.childSessionId,
      childSessionId,
    );

    const events = await readSessionEvents(root, parentSessionId);
    assert.equal(
      events.filter((event) => event.type === "subagent.initiated").length,
      1,
    );
    const recovered = events.find(
      (event) =>
        event.type === "subagent.completed" &&
        event.data.recovered === true,
    );
    assert.equal(recovered.data.sessionId, childSessionId);
    assert.deepEqual(
      events.filter((event) => event.type === "run.started").map((event) => event.run),
      [1, 2],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("pauses active provider work and resumes in a new run with partial history", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-pause-runtime-"));
  let releaseStarted;
  const started = new Promise((resolveStarted) => {
    releaseStarted = resolveStarted;
  });
  const requests = [];
  const bundle = {
    schemaVersion: 1,
    agents: {
      testAgent: {
        key: "testAgent",
        name: "Test Agent",
        provider: "anthropic",
        model: "test-model",
        systemPrompt: "Continue from durable history.",
        outputType: "text",
        actions: {},
        skills: {},
        evaluations: {},
        subagents: {},
      },
    },
  };
  const client = createOrcha(
    () => bundle,
    async (_provider, _configuration, request) => {
      requests.push(request);
      if (requests.length === 1) {
        request.publishOutput("Partial streamed answer");
        releaseStarted();
        await new Promise((resolveRequest, rejectRequest) => {
          request.signal.addEventListener(
            "abort",
            () => rejectRequest(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }
      return {
        output: "Completed after resume.",
        stopReason: "end_turn",
        content: [{ type: "text", text: "Completed after resume." }],
        toolCalls: [],
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          reasoningTokens: null,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      };
    },
  );
  client.init({
    root,
    providers: { anthropic: "test-key" },
    agents: { testAgent: "./testAgent" },
  });

  try {
    const execution = client.testAgent.run("Start the answer.");
    await started;
    const sessionId = execution.snapshot.sessionId;
    const paused = await client.testAgent.pause(sessionId);
    assert.equal(paused.status, "paused");
    assert.equal((await execution.result).status, "paused");

    const resumed = await client.testAgent.resume(sessionId).result;
    assert.equal(resumed.status, "completed");
    assert.equal(resumed.output, "Completed after resume.");
    assert.deepEqual(
      requests[1].messages.map((message) => message.role),
      ["user", "assistant", "user"],
    );
    assert.equal(requests[1].messages[1].content[0].text, "Partial streamed answer");
    assert.equal(requests[1].messages[2].content[0].text, "Continue.");

    const events = await readSessionEvents(root, sessionId);
    const partial = events.find(
      (event) =>
        event.type === "message.created" &&
        event.data.role === "assistant" &&
        event.data.status === "incomplete",
    );
    assert.equal(partial.data.content[0].text, "Partial streamed answer");
    assert.deepEqual(
      events.filter((event) => event.type === "run.started").map((event) => event.run),
      [1, 2],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("initializes a safe agent-friendly Orcha project", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-cli-init-"));
  const cliPath = resolve(repositoryRoot, "dist/cli.js");
  try {
    await executeFile(process.execPath, [cliPath, "init"], {
      cwd: root,
    });

    const agentConfiguration = JSON.parse(
      await readFile(
        resolve(root, "orcha/exampleAgent/index.json"),
        "utf8",
      ),
    );
    assert.equal(agentConfiguration.name, "Example Agent");
    assert.equal(
      agentConfiguration.description,
      "Answer general questions clearly and concisely.",
    );
    assert.equal(agentConfiguration.maxTokens, 10240);
    assert.match(
      await readFile(resolve(root, "orcha/index.ts"), "utf8"),
      /exampleAgent/,
    );
    const agentGuide = await readFile(
      resolve(root, "AGENTS.md"),
      "utf8",
    );
    assert.match(agentGuide, /## Actions/);
    assert.match(agentGuide, /## Skills/);
    assert.match(agentGuide, /## Tests/);
    assert.match(agentGuide, /## Evaluations/);
    assert.match(agentGuide, /## Core execution model/);
    assert.match(agentGuide, /Exact event payloads/);
    assert.match(agentGuide, /## How Orcha works behind the scenes/);
    assert.equal(
      await readFile(resolve(root, ".gitignore"), "utf8"),
      ".orcha/\n",
    );

    await writeFile(
      resolve(root, "orcha/exampleAgent/instructions.md"),
      "Keep this instruction.\n",
      "utf8",
    );
    await executeFile(process.execPath, [cliPath, "init"], {
      cwd: root,
    });
    assert.equal(
      await readFile(
        resolve(root, "orcha/exampleAgent/instructions.md"),
        "utf8",
      ),
      "Keep this instruction.\n",
    );
    assert.equal(
      await readFile(resolve(root, ".gitignore"), "utf8"),
      ".orcha/\n",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loads project .env values without overriding process environment", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-env-"));
  const loadedName = `ORCHA_ENV_LOADED_${Date.now()}`;
  const existingName = `ORCHA_ENV_EXISTING_${Date.now()}`;
  process.env[existingName] = "from-process";
  try {
    await writeFile(
      resolve(root, ".env"),
      `${loadedName}=from-file\n${existingName}=from-file\n`,
      "utf8",
    );

    loadProjectEnvironment(root);

    assert.equal(process.env[loadedName], "from-file");
    assert.equal(process.env[existingName], "from-process");
  } finally {
    delete process.env[loadedName];
    delete process.env[existingName];
    await rm(root, { recursive: true, force: true });
  }
});

test("loads project .env before compiling the registry", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-build-env-"));
  const keyName = `ORCHA_BUILD_KEY_${Date.now()}`;
  delete process.env[keyName];
  try {
    await writeFixtureProject(root, "https://example.com");
    await writeFile(
      resolve(root, ".env"),
      `${keyName}=project-key\n`,
      "utf8",
    );
    await writeFile(
      resolve(root, "orcha/index.ts"),
      [
        'import { orcha } from "orchajs";',
        "orcha.init({",
        `  amarsia: { key: process.env.${keyName} ?? "", inference: true },`,
        '  agents: { testAgent: "./testAgent" },',
        "});",
        "",
      ].join("\n"),
      "utf8",
    );
    await mkdir(resolve(root, "node_modules"), { recursive: true });
    await symlink(repositoryRoot, resolve(root, "node_modules/orchajs"), "dir");

    await buildProject({ projectRoot: root });

    assert.equal(process.env[keyName], "project-key");
  } finally {
    delete process.env[keyName];
    await rm(root, { recursive: true, force: true });
  }
});

test("streams cumulative model snapshots and preserves the final result", async () => {
  const fixture = await createRuntimeFixture(() => ({
    streamText: ["Hello", " world"],
  }));
  try {
    const execution = fixture.client.testAgent.run("hello");
    const snapshotsPromise = collectStream(execution.stream);
    const result = await execution.result;
    const snapshots = await snapshotsPromise;

    assert.equal(result.status, "completed");
    assert.equal(result.output, "Hello world");
    assert.equal(execution.snapshot, result);
    assert.deepEqual(
      snapshots.map((snapshot) => snapshot.status),
      ["streaming", "streaming", "completed"],
    );
    assert.deepEqual(
      snapshots
        .filter((snapshot) => snapshot.status === "streaming")
        .map((snapshot) => snapshot.output),
      ["Hello", "Hello world"],
    );
    assert.equal(snapshots.at(-1), result);
  } finally {
    await fixture.dispose();
  }
});

test("runs OpenAI Responses with streaming and normalized local tools", async () => {
  const fixture = await createRuntimeFixture(
    (_requests, index) =>
      index === 1
        ? {
            id: "resp_openai_tool",
            status: "completed",
            output: [
              {
                type: "function_call",
                id: "fc_openai_1",
                call_id: "call_openai_1",
                name: "calculate_invoice_total",
                arguments: JSON.stringify({
                  hours: 2,
                  hourlyRate: 100,
                  taxRate: 0.1,
                  currency: "USD",
                }),
                status: "completed",
              },
            ],
          }
        : {
            id: "resp_openai_complete",
            status: "completed",
            streamText: ["The total", " is $220."],
            output: [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [
                  {
                    type: "output_text",
                    text: "The total is $220.",
                    annotations: [],
                  },
                ],
              },
            ],
          },
    { provider: "openai" },
  );
  try {
    const execution = fixture.client.testAgent.run("Calculate it.");
    const snapshotsPromise = collectStream(execution.stream);
    const result = await execution.result;
    const snapshots = await snapshotsPromise;

    assert.equal(result.status, "completed");
    assert.equal(result.output, "The total is $220.");
    assert.deepEqual(
      snapshots
        .filter((snapshot) => snapshot.status === "streaming")
        .map((snapshot) => snapshot.output),
      ["The total", "The total is $220."],
    );
    assert.deepEqual(fixture.requests[1].input.at(-1), {
      type: "function_call_output",
      call_id: "call_openai_1",
      output:
        '{"subtotal":200,"tax":20,"total":220,"currency":"USD"}',
    });
    assert.equal(
      fixture.requests[1].input.some(
        (item) =>
          item.type === "function_call" &&
          item.call_id === "call_openai_1",
      ),
      true,
    );
    assert.deepEqual(fixture.requests[0].reasoning, {
      summary: "auto",
    });
    assert.deepEqual(fixture.requests[0].include, [
      "reasoning.encrypted_content",
    ]);

    const events = await readSessionEvents(fixture.root, result.sessionId);
    const toolCall = events.find(
      (event) =>
        event.type === "message.created" &&
        event.data.role === "assistant" &&
        event.data.content.some?.(
          (block) => block.type === "tool_call",
        ),
    );
    assert.equal(toolCall.data.provider, "openai");
    assert.equal(toolCall.data.stopReason, "tool_call");
  } finally {
    await fixture.dispose();
  }
});

test("maps OpenAI multimodal input, structured output, reasoning, and usage", async () => {
  const outputSchema = {
    type: "object",
    properties: {
      accepted: { type: "boolean" },
    },
    required: ["accepted"],
    additionalProperties: false,
  };
  const fixture = await createRuntimeFixture(
    () => ({
      id: "resp_openai_structured",
      status: "completed",
      streamText: ['{"accepted":', "true}"],
      output: [
        {
          type: "reasoning",
          id: "rs_openai_structured",
          summary: [
            {
              type: "summary_text",
              text: "Checked the supplied content.",
            },
          ],
          encrypted_content: "opaque-structured-reasoning",
          status: "completed",
        },
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [
            {
              type: "output_text",
              text: '{"accepted":true}',
              annotations: [],
            },
          ],
        },
      ],
    }),
    {
      provider: "openai",
      outputType: "json",
      outputSchema,
      reasoningLevel: "low",
    },
  );
  try {
    const result = await fixture.client.testAgent.run({
      content: [
        { type: "text", text: "Inspect these files." },
        {
          type: "image",
          mimeType: "image/png",
          fileUri: "https://example.com/image.png",
        },
        {
          type: "url",
          mimeType: "application/pdf",
          fileUri: "https://example.com/document.pdf",
        },
      ],
    }).result;

    assert.equal(result.status, "completed");
    assert.deepEqual(result.output, { accepted: true });
    assert.deepEqual(result.usage, {
      inputTokens: 7,
      outputTokens: 3,
      reasoningTokens: 1,
      cacheReadTokens: 2,
      cacheWriteTokens: 0,
    });
    assert.deepEqual(fixture.requests[0].reasoning, {
      effort: "low",
      summary: "auto",
    });
    assert.deepEqual(fixture.requests[0].include, [
      "reasoning.encrypted_content",
    ]);
    assert.deepEqual(fixture.requests[0].text, {
      format: {
        type: "json_schema",
        name: "orcha_output",
        schema: outputSchema,
        strict: true,
      },
    });
    assert.deepEqual(fixture.requests[0].input[0].content, [
      { type: "input_text", text: "Inspect these files." },
      {
        type: "input_image",
        image_url: "https://example.com/image.png",
        detail: "auto",
      },
      {
        type: "input_file",
        file_url: "https://example.com/document.pdf",
      },
    ]);
    const events = await readSessionEvents(fixture.root, result.sessionId);
    assert.deepEqual(events[3].data.content[0], {
      type: "reasoning",
      text: "Checked the supplied content.",
      replay: {
        providerId: "rs_openai_structured",
        opaqueData: "opaque-structured-reasoning",
      },
    });
  } finally {
    await fixture.dispose();
  }
});

test(
  "runs Google GenAI streaming with normalized local tools",
  { skip: !googleProvidersAvailable },
  async () => {
  const fixture = await createRuntimeFixture(
    (_requests, index) =>
      index === 1
        ? {
            chunks: [
              {
                responseId: "google_tool_response",
                candidates: [
                  {
                    content: {
                      role: "model",
                      parts: [
                        {
                          functionCall: {
                            id: "google_call_1",
                            name: "calculate_invoice_total",
                            args: {
                              hours: 2,
                              hourlyRate: 100,
                              taxRate: 0.1,
                              currency: "USD",
                            },
                          },
                          thoughtSignature: "google-tool-signature",
                        },
                      ],
                    },
                    finishReason: "STOP",
                  },
                ],
              },
            ],
          }
        : {
            chunks: [
              {
                responseId: "google_complete_response",
                candidates: [
                  {
                    content: {
                      role: "model",
                      parts: [{ text: "The total" }],
                    },
                  },
                ],
              },
              {
                responseId: "google_complete_response",
                candidates: [
                  {
                    content: {
                      role: "model",
                      parts: [{ text: " is $220." }],
                    },
                    finishReason: "STOP",
                  },
                ],
              },
            ],
          },
    { provider: "googlegenai" },
  );
  try {
    const execution = fixture.client.testAgent.run("Calculate it.");
    const snapshotsPromise = collectStream(execution.stream);
    const result = await execution.result;
    const snapshots = await snapshotsPromise;

    assert.equal(result.status, "completed");
    assert.equal(result.output, "The total is $220.");
    assert.deepEqual(
      snapshots
        .filter((snapshot) => snapshot.status === "streaming")
        .map((snapshot) => snapshot.output),
      ["The total", "The total is $220."],
    );
    assert.deepEqual(
      fixture.requests[0].generationConfig.thinkingConfig,
      { includeThoughts: true },
    );
    assert.deepEqual(
      fixture.requests[1].contents.at(-2).parts[0],
      {
        functionCall: {
          id: "google_call_1",
          name: "calculate_invoice_total",
          args: {
            hours: 2,
            hourlyRate: 100,
            taxRate: 0.1,
            currency: "USD",
          },
        },
        thoughtSignature: "google-tool-signature",
      },
    );
    assert.deepEqual(
      fixture.requests[1].contents.at(-1).parts,
      [
        {
          functionResponse: {
            id: "google_call_1",
            name: "calculate_invoice_total",
            response: {
              subtotal: 200,
              tax: 20,
              total: 220,
              currency: "USD",
            },
          },
        },
      ],
    );

    const events = await readSessionEvents(fixture.root, result.sessionId);
    const toolCallMessage = events.find(
      (event) =>
        event.type === "message.created" &&
        event.data.role === "assistant" &&
        event.data.content.some?.(
          (block) => block.type === "tool_call",
        ),
    );
    assert.deepEqual(toolCallMessage.data.content[0], {
      type: "tool_call",
      callId: "google_call_1",
      name: "calculate_invoice_total",
      arguments: {
        hours: 2,
        hourlyRate: 100,
        taxRate: 0.1,
        currency: "USD",
      },
      replay: {
        providerId: "google_call_1",
        opaqueData: "google-tool-signature",
      },
    });
  } finally {
    await fixture.dispose();
  }
  },
);

test(
  "maps Google GenAI multimodal, JSON, reasoning, and usage",
  { skip: !googleProvidersAvailable },
  async () => {
  const outputSchema = {
    type: "object",
    properties: {
      accepted: { type: "boolean" },
    },
    required: ["accepted"],
    additionalProperties: false,
  };
  const fixture = await createRuntimeFixture(
    () => ({
      chunks: [
        {
          responseId: "google_structured_response",
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  {
                    text: "Checked the supplied content.",
                    thought: true,
                    thoughtSignature: "google-reasoning-signature",
                  },
                  { text: '{"accepted":true}' },
                ],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 7,
            candidatesTokenCount: 3,
            thoughtsTokenCount: 2,
            cachedContentTokenCount: 1,
            totalTokenCount: 12,
          },
        },
      ],
    }),
    {
      provider: "googlegenai",
      outputType: "json",
      outputSchema,
      reasoningLevel: "LOW",
      actions: {},
    },
  );
  try {
    const result = await fixture.client.testAgent.run({
      content: [
        { type: "text", text: "Inspect these files." },
        {
          type: "image",
          mimeType: "image/png",
          fileUri: "data:image/png;base64,aW1hZ2U=",
        },
        {
          type: "url",
          mimeType: "application/pdf",
          fileUri:
            "https://generativelanguage.googleapis.com/v1beta/files/document",
        },
      ],
    }).result;

    assert.equal(result.status, "completed");
    assert.deepEqual(result.output, { accepted: true });
    assert.deepEqual(result.usage, {
      inputTokens: 7,
      outputTokens: 3,
      reasoningTokens: 2,
      cacheReadTokens: 1,
      cacheWriteTokens: 0,
    });
    assert.deepEqual(fixture.requests[0].generationConfig.thinkingConfig, {
      thinkingLevel: "LOW",
      includeThoughts: true,
    });
    assert.equal(
      fixture.requests[0].generationConfig.responseMimeType,
      "application/json",
    );
    assert.deepEqual(
      fixture.requests[0].generationConfig.responseJsonSchema,
      outputSchema,
    );
    assert.deepEqual(fixture.requests[0].contents[0].parts, [
      { text: "Inspect these files." },
      {
        inlineData: {
          mimeType: "image/png",
          data: "aW1hZ2U=",
        },
      },
      {
        fileData: {
          mimeType: "application/pdf",
          fileUri:
            "https://generativelanguage.googleapis.com/v1beta/files/document",
        },
      },
    ]);

    const events = await readSessionEvents(fixture.root, result.sessionId);
    assert.deepEqual(events[3].data.content[0], {
      type: "reasoning",
      text: "Checked the supplied content.",
      replay: {
        opaqueData: "google-reasoning-signature",
      },
    });
    assert.deepEqual(events[3].data.content[1], {
      type: "text",
      text: '{"accepted":true}',
    });
  } finally {
    await fixture.dispose();
  }
  },
);

test(
  "Google GenAI omits responseMimeType when JSON output is combined with tools",
  { skip: !googleProvidersAvailable },
  async () => {
    const outputSchema = {
      type: "object",
      properties: { accepted: { type: "boolean" } },
      required: ["accepted"],
      additionalProperties: false,
    };
    const fixture = await createRuntimeFixture(
      () => ({
        chunks: [
          {
            responseId: "google_tools_json",
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [{ text: '{"accepted":true}' }],
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 },
          },
        ],
      }),
      {
        provider: "googlegenai",
        outputType: "json",
        outputSchema,
      },
    );
    try {
      const result = await fixture.client.testAgent.run("Check and return JSON.").result;
      assert.equal(result.status, "completed");
      assert.deepEqual(result.output, { accepted: true });
      assert.equal(
        fixture.requests[0].generationConfig.responseMimeType,
        undefined,
      );
      assert.ok(
        Array.isArray(fixture.requests[0].tools) &&
          fixture.requests[0].tools.length > 0,
      );
      assert.match(
        fixture.requests[0].systemInstruction.parts[0].text,
        /"accepted"/,
      );
    } finally {
      await fixture.dispose();
    }
  },
);

test(
  "maps default and explicit thinking configs across Gemini model families",
  { skip: !googleProvidersAvailable },
  async () => {
    const cases = [
      {
        model: "gemini-2.5-flash",
        expected: { includeThoughts: true, thinkingBudget: 512 },
      },
      {
        model: "gemini-2.5-pro",
        reasoningLevel: "none",
        expected: { includeThoughts: true, thinkingBudget: 128 },
      },
      {
        model: "gemini-3-flash-preview",
        expected: { includeThoughts: true, thinkingLevel: "LOW" },
      },
      {
        model: "gemini-3.1-pro-preview",
        reasoningLevel: "high",
        expected: { includeThoughts: true, thinkingLevel: "HIGH" },
      },
      {
        model: "gemini-2.0-flash",
        expected: undefined,
      },
    ];

    for (const entry of cases) {
      const fixture = await createRuntimeFixture(
        () => ({
          chunks: [
            {
              responseId: `google_${entry.model}`,
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [{ text: "ok" }],
                  },
                  finishReason: "STOP",
                },
              ],
            },
          ],
        }),
        {
          provider: "googlegenai",
          model: entry.model,
          ...(entry.reasoningLevel ? { reasoningLevel: entry.reasoningLevel } : {}),
        },
      );
      try {
        const result = await fixture.client.testAgent.run("ping").result;
        assert.equal(result.status, "completed");
        assert.deepEqual(
          fixture.requests[0].generationConfig.thinkingConfig,
          entry.expected,
        );
      } finally {
        await fixture.dispose();
      }
    }
  },
);

test("runs DeepSeek reasoning, streaming, and normalized local tools", async () => {
  const fixture = await createRuntimeFixture(
    (_requests, index) =>
      index === 1
        ? {
            chunks: [
              {
                id: "deepseek_tool_response",
                choices: [
                  {
                    delta: {
                      reasoning_content:
                        "I need the invoice calculation.",
                    },
                  },
                ],
              },
              {
                id: "deepseek_tool_response",
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: "deepseek_call_1",
                          type: "function",
                          function: {
                            name: "calculate_invoice_",
                            arguments:
                              '{"hours":2,"hourlyRate":100,',
                          },
                        },
                      ],
                    },
                  },
                ],
              },
              {
                id: "deepseek_tool_response",
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          function: {
                            name: "total",
                            arguments:
                              '"taxRate":0.1,"currency":"USD"}',
                          },
                        },
                      ],
                    },
                    finish_reason: "tool_calls",
                  },
                ],
              },
            ],
          }
        : {
            chunks: [
              {
                id: "deepseek_complete_response",
                choices: [
                  {
                    delta: {
                      reasoning_content:
                        "The calculation is complete.",
                    },
                  },
                ],
              },
              {
                id: "deepseek_complete_response",
                choices: [
                  {
                    delta: { content: "The total" },
                  },
                ],
              },
              {
                id: "deepseek_complete_response",
                choices: [
                  {
                    delta: { content: " is $220." },
                    finish_reason: "stop",
                  },
                ],
              },
            ],
          },
    {
      provider: "deepseek",
      reasoningLevel: "high",
    },
  );
  try {
    const execution = fixture.client.testAgent.run("Calculate it.");
    const snapshotsPromise = collectStream(execution.stream);
    const result = await execution.result;
    const snapshots = await snapshotsPromise;

    assert.equal(result.status, "completed");
    assert.equal(result.output, "The total is $220.");
    assert.deepEqual(
      snapshots
        .filter((snapshot) => snapshot.status === "streaming")
        .map((snapshot) => snapshot.output),
      ["The total", "The total is $220."],
    );
    assert.deepEqual(fixture.requests[0].thinking, {
      type: "enabled",
    });
    assert.equal(fixture.requests[0].reasoning_effort, "high");
    assert.deepEqual(fixture.requests[1].messages.at(-2), {
      role: "assistant",
      content: "",
      reasoning_content: "I need the invoice calculation.",
      tool_calls: [
        {
          id: "deepseek_call_1",
          type: "function",
          function: {
            name: "calculate_invoice_total",
            arguments:
              '{"hours":2,"hourlyRate":100,"taxRate":0.1,"currency":"USD"}',
          },
        },
      ],
    });
    assert.deepEqual(fixture.requests[1].messages.at(-1), {
      role: "tool",
      tool_call_id: "deepseek_call_1",
      content:
        '{"subtotal":200,"tax":20,"total":220,"currency":"USD"}',
    });

    const events = await readSessionEvents(fixture.root, result.sessionId);
    const firstAssistant = events.find(
      (event) =>
        event.type === "message.created" &&
        event.data.role === "assistant",
    );
    assert.equal(firstAssistant.data.provider, "deepseek");
    assert.deepEqual(firstAssistant.data.content[0], {
      type: "reasoning",
      text: "I need the invoice calculation.",
    });
  } finally {
    await fixture.dispose();
  }
});

test("maps DeepSeek structured JSON output and usage", async () => {
  const outputSchema = {
    type: "object",
    properties: {
      accepted: { type: "boolean" },
    },
    required: ["accepted"],
    additionalProperties: false,
  };
  const fixture = await createRuntimeFixture(
    () => ({
      chunks: [
        {
          id: "deepseek_structured_response",
          choices: [
            {
              delta: { content: '{"accepted":true}' },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 7,
            completion_tokens: 3,
            prompt_cache_hit_tokens: 2,
            completion_tokens_details: {
              reasoning_tokens: 1,
            },
          },
        },
      ],
    }),
    {
      provider: "deepseek",
      outputType: "json",
      outputSchema,
    },
  );
  try {
    const result = await fixture.client.testAgent.run(
      "Return the decision.",
    ).result;

    assert.equal(result.status, "completed");
    assert.deepEqual(result.output, { accepted: true });
    assert.deepEqual(result.usage, {
      inputTokens: 7,
      outputTokens: 3,
      reasoningTokens: 1,
      cacheReadTokens: 2,
      cacheWriteTokens: 0,
    });
    assert.deepEqual(fixture.requests[0].response_format, {
      type: "json_object",
    });
    assert.match(
      fixture.requests[0].messages[0].content,
      /Return only valid JSON matching this JSON Schema/,
    );
    assert.equal("thinking" in fixture.requests[0], false);
  } finally {
    await fixture.dispose();
  }
});

test("maps Bedrock Converse streaming, tools, reasoning, replay, and usage", async () => {
  const requests = [];
  const snapshots = [];
  const client = {
    async send(command) {
      requests.push(command.input);
      return {
        $metadata: { requestId: "bedrock-request-1" },
        stream: (async function* () {
          yield {
            contentBlockDelta: {
              contentBlockIndex: 0,
              delta: {
                reasoningContent: {
                  text: "I should inspect the account.",
                },
              },
            },
          };
          yield {
            contentBlockDelta: {
              contentBlockIndex: 0,
              delta: {
                reasoningContent: {
                  signature: "bedrock-signature-1",
                },
              },
            },
          };
          yield {
            contentBlockDelta: {
              contentBlockIndex: 1,
              delta: { text: "Checking the account." },
            },
          };
          yield {
            contentBlockStart: {
              contentBlockIndex: 2,
              start: {
                toolUse: {
                  toolUseId: "bedrock-tool-1",
                  name: "lookup_account",
                },
              },
            },
          };
          yield {
            contentBlockDelta: {
              contentBlockIndex: 2,
              delta: {
                toolUse: { input: '{"accountId":"acct_123"}' },
              },
            },
          };
          yield { messageStop: { stopReason: "tool_use" } };
          yield {
            metadata: {
              usage: {
                inputTokens: 9,
                outputTokens: 5,
                totalTokens: 14,
                cacheReadInputTokens: 2,
                cacheWriteInputTokens: 1,
              },
              metrics: { latencyMs: 12 },
            },
          };
        })(),
      };
    },
  };

  const response = await generateBedrockContent(client, {
    model: "us.anthropic.claude-sonnet-4-6",
    reasoningLevel: "high",
    systemPrompt: "You investigate accounts.",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Investigate this account." },
          {
            type: "image",
            mimeType: "image/png",
            fileUri: "data:image/png;base64,AQID",
          },
        ],
      },
      {
        role: "assistant",
        provider: "bedrock",
        content: [
          {
            type: "reasoning",
            text: "Previous reasoning.",
            replay: { opaqueData: "previous-signature" },
          },
        ],
      },
    ],
    tools: [
      {
        name: "lookup_account",
        description: "Look up an account.",
        parameters: {
          type: "object",
          properties: {
            accountId: { type: "string" },
          },
          required: ["accountId"],
        },
      },
    ],
    publishOutput: (output) => snapshots.push(output),
  });

  assert.deepEqual(requests[0].additionalModelRequestFields, {
    thinking: { type: "adaptive" },
    output_config: { effort: "high" },
  });
  assert.deepEqual(
    requests[0].messages[0].content[1].image,
    {
      format: "png",
      source: { bytes: new Uint8Array([1, 2, 3]) },
    },
  );
  assert.deepEqual(
    requests[0].messages[1].content[0].reasoningContent,
    {
      reasoningText: {
        text: "Previous reasoning.",
        signature: "previous-signature",
      },
    },
  );
  assert.deepEqual(snapshots, ["Checking the account."]);
  assert.equal(response.responseId, "bedrock-request-1");
  assert.equal(response.output, "Checking the account.");
  assert.equal(response.stopReason, "tool_call");
  assert.deepEqual(response.content[0], {
    type: "reasoning",
    text: "I should inspect the account.",
    replay: { opaqueData: "bedrock-signature-1" },
  });
  assert.deepEqual(response.toolCalls, [
    {
      type: "tool_call",
      callId: "bedrock-tool-1",
      name: "lookup_account",
      arguments: { accountId: "acct_123" },
    },
  ]);
  assert.deepEqual(response.usage, {
    inputTokens: 9,
    outputTokens: 5,
    reasoningTokens: null,
    cacheReadTokens: 2,
    cacheWriteTokens: 1,
  });
});

test("fails safely when a provider exhausts its output-token budget", async () => {
  const fixture = await createRuntimeFixture(
    () => ({
      id: "resp_openai_incomplete",
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output: [
        {
          type: "message",
          role: "assistant",
          status: "incomplete",
          content: [
            {
              type: "output_text",
              text: '{"accepted":',
              annotations: [],
            },
          ],
        },
        {
          type: "reasoning",
          id: "rs_openai_incomplete",
          summary: [],
          encrypted_content: "opaque-reasoning",
          status: "incomplete",
        },
      ],
    }),
    {
      provider: "openai",
      outputType: "json",
      outputSchema: {
        type: "object",
        properties: { accepted: { type: "boolean" } },
        required: ["accepted"],
      },
    },
  );
  try {
    const result = await fixture.client.testAgent.run("Think deeply.").result;

    assert.equal(result.status, "failed");
    assert.equal(result.error.code, "provider_error");
    assert.equal(result.error.retryable, true);
    assert.match(result.error.message, /reached its output token limit/);
    assert.match(result.error.message, /JSON response/);
    assert.deepEqual(result.error.details, {
      reason: "max_tokens",
      outputType: "json",
      configuredMaxTokens: 32,
    });
    const events = await readSessionEvents(fixture.root, result.sessionId);
    assert.equal(events.at(-2).type, "message.created");
    assert.equal(events.at(-2).data.status, "incomplete");
    assert.equal("parsedOutput" in events.at(-2).data, false);
    assert.equal(events.at(-1).type, "run.failed");
    assert.equal(events.at(-1).data.usage.outputTokens, 3);
  } finally {
    await fixture.dispose();
  }
});

test("preserves assistant message and surfaces preceding action failure when a JSON agent returns plain text", async () => {
  const fixture = await createRuntimeFixture(
    (_requests, index) => {
      if (index === 1) {
        return {
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "toolu_failing_action",
              name: "calculate_invoice_total",
              input: {
                hours: "invalid-not-a-number",
                hourlyRate: 100,
                taxRate: 0.1,
                currency: "USD",
              },
            },
          ],
          usage: { input_tokens: 10, output_tokens: 8 },
        };
      }
      return {
        stop_reason: "end_turn",
        content: [
          {
            type: "text",
            text: "I could not compute the invoice because the action failed validation.",
          },
        ],
        usage: { input_tokens: 20, output_tokens: 14 },
      };
    },
    {
      outputType: "json",
      outputSchema: {
        type: "object",
        properties: { total: { type: "number" } },
        required: ["total"],
      },
    },
  );
  try {
    const result = await fixture.client.testAgent.run("Compute invoice.").result;

    assert.equal(result.status, "failed");
    assert.equal(result.error.code, "provider_error");
    assert.match(
      result.error.message,
      /After action "calculate_invoice_total" failed \(Value failed action "calculate_invoice_total" parameters: \$\.hours must be number\): Model response did not contain a JSON object or array\. Model returned plain text: "I could not compute the invoice because the action failed validation\."/,
    );
    assert.equal(result.error.details.reason, "missing_json");
    assert.equal(
      result.error.details.responsePreview,
      "I could not compute the invoice because the action failed validation.",
    );
    assert.deepEqual(result.error.details.failedActions, [
      {
        kind: "action",
        name: "calculate_invoice_total",
        message:
          'Value failed action "calculate_invoice_total" parameters: $.hours must be number',
      },
    ]);

    const events = await readSessionEvents(fixture.root, result.sessionId);
    assert.equal(events.at(-2).type, "message.created");
    assert.equal(events.at(-2).data.status, "completed");
    assert.equal(events.at(-1).type, "run.failed");
    assert.equal(events.at(-1).data.usage.inputTokens, 14);
    assert.equal(events.at(-1).data.usage.outputTokens, 6);
  } finally {
    await fixture.dispose();
  }
});

test(
  "continues a durable session after switching providers",
  { skip: !googleProvidersAvailable },
  async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-provider-switch-"));
  const anthropic = await createMockAnthropic(() => ({
    content: [{ type: "text", text: "First provider response." }],
  }));
  const openai = await createMockOpenAI(() => ({
    id: "resp_provider_switch",
    status: "completed",
    output: [
      {
        type: "message",
        role: "assistant",
        status: "completed",
        content: [
          {
            type: "output_text",
            text: "Second provider response.",
            annotations: [],
          },
        ],
      },
    ],
  }));
  const google = await createMockGoogleGenAI(() => ({
    chunks: [
      {
        responseId: "google_provider_switch",
        candidates: [
          {
            content: {
              role: "model",
              parts: [{ text: "Third provider response." }],
            },
            finishReason: "STOP",
          },
        ],
      },
    ],
  }));
  let provider = "anthropic";
  const client = createOrcha(
    () => ({
      schemaVersion: 1,
      agents: {
        testAgent: {
          name: "testAgent",
          provider,
          model:
            provider === "anthropic"
              ? "claude-test"
              : provider === "openai"
                ? "gpt-test"
                : "gemini-test",
          systemPrompt: "You are a test agent.",
          outputType: "text",
          actions: {},
        },
      },
    }),
    generateProviderResponse,
  );
  const configuration = {
    root,
    providers: {
      anthropic: {
        apiKey: "test-anthropic-key",
        baseUrl: anthropic.baseUrl,
      },
      openai: {
        apiKey: "test-openai-key",
        baseUrl: openai.baseUrl,
      },
      googlegenai: {
        apiKey: "test-google-key",
        baseUrl: google.baseUrl,
      },
    },
    agents: { testAgent: "./testAgent" },
  };

  try {
    client.init(configuration);
    const first = await client.testAgent.run("First message.").result;
    assert.equal(first.status, "completed");
    // Re-evaluating top-level orcha.init() with the same config/bundle is idempotent.
    assert.equal(client.init(configuration), client);

    provider = "openai";
    await client.close();
    client.init(configuration);
    const second = await client.testAgent.resume(first.sessionId, {
      content: "Second message.",
    }).result;

    assert.equal(second.status, "completed");
    assert.equal(second.output, "Second provider response.");
    assert.deepEqual(openai.requests[0].input, [
      {
        role: "user",
        content: [{ type: "input_text", text: "First message." }],
      },
      {
        role: "assistant",
        content: [
          { type: "output_text", text: "First provider response." },
        ],
      },
      {
        role: "user",
        content: [{ type: "input_text", text: "Second message." }],
      },
    ]);

    provider = "googlegenai";
    await client.close();
    client.init(configuration);
    const third = await client.testAgent.resume(first.sessionId, {
      content: "Third message.",
    }).result;

    assert.equal(third.status, "completed");
    assert.equal(third.output, "Third provider response.");
    assert.deepEqual(google.requests[0].contents, [
      {
        role: "user",
        parts: [{ text: "First message." }],
      },
      {
        role: "model",
        parts: [{ text: "First provider response." }],
      },
      {
        role: "user",
        parts: [{ text: "Second message." }],
      },
      {
        role: "model",
        parts: [{ text: "Second provider response." }],
      },
      {
        role: "user",
        parts: [{ text: "Third message." }],
      },
    ]);
    await client.close();
  } finally {
    await anthropic.close();
    await openai.close();
    await google.close();
    await rm(root, { recursive: true, force: true });
  }
  },
);

test("reconstructs completed history when continuing a session", async () => {
  const fixture = await createRuntimeFixture();
  try {
    const first = await fixture.client.testAgent.run("first message").result;
    assert.equal(first.status, "completed");

    const second = await fixture.client.testAgent.resume(first.sessionId, {
      content: "second message",
    }).result;
    assert.equal(second.status, "completed");

    assert.equal(fixture.requests.length, 2);
    assert.deepEqual(fixture.requests[1].messages, [
      {
        role: "user",
        content: [{ type: "text", text: "first message" }],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "mock-response-1" }],
      },
      {
        role: "user",
        content: [{ type: "text", text: "second message" }],
      },
    ]);

    const events = await readSessionEvents(fixture.root, first.sessionId);
    assert.equal(events.length, 9);
    assert.deepEqual(
      events.map((event) => event.sequence),
      [1, 2, 3, 4, 5, 6, 7, 8, 9],
    );
    assert.equal(events.at(-1).run, 2);
    assert.equal(events.at(-1).type, "run.completed");
  } finally {
    await fixture.dispose();
  }
});

test("executes local actions and continues the model loop", async () => {
  const fixture = await createRuntimeFixture(localActionResponse);
  try {
    const result = await fixture.client.testAgent.run("Calculate it.").result;
    assert.equal(result.status, "completed");
    assert.equal(result.output, "The total is $220.");
    assert.deepEqual(fixture.requests[1].messages.at(-1), {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_calculate_1",
          content:
            '{"subtotal":200,"tax":20,"total":220,"currency":"USD"}',
        },
      ],
    });

    const events = await readSessionEvents(fixture.root, result.sessionId);
    const toolCallMessage = events.find(
      (event) =>
        event.type === "message.created" &&
        event.data.role === "assistant" &&
        event.data.content.some?.((block) => block.type === "tool_call"),
    );
    assert.ok(toolCallMessage);
    assert.deepEqual(toolCallMessage.data.content, [
      {
        type: "tool_call",
        callId: "toolu_calculate_1",
        name: "calculate_invoice_total",
        arguments: {
          hours: 2,
          hourlyRate: 100,
          taxRate: 0.1,
          currency: "USD",
        },
      },
    ]);
    const toolResultMessage = events.find(
      (event) =>
        event.type === "message.created" && event.data.role === "tool",
    );
    assert.ok(toolResultMessage);
    assert.deepEqual(toolResultMessage.data.content, [
      {
        callId: "toolu_calculate_1",
        output: {
          subtotal: 200,
          tax: 20,
          total: 220,
          currency: "USD",
        },
      },
    ]);
    assert.equal(
      events.some((event) => event.type === "action.requested"),
      true,
    );
    assert.equal(
      events.some((event) => event.type === "action.completed"),
      true,
    );
    const history = await fixture.client.testAgent.history(result.sessionId);
    const action = history.items.find((item) => item.type === "action");
    assert.equal(action.name, "calculate_invoice_total");
    assert.equal(action.status, "completed");
    assert.equal("output" in action, false);
  } finally {
    await fixture.dispose();
  }
});

test("runs registered agent tests with durable test-prefixed logs and simulated actions", async () => {
  const fixture = await createRuntimeFixture(localActionResponse);
  try {
    const testsDirectory = resolve(
      fixture.root,
      "orcha/testAgent/tests",
    );
    await mkdir(resolve(testsDirectory, "invoiceTotal"), {
      recursive: true,
    });
    await mkdir(resolve(testsDirectory, "draft"), {
      recursive: true,
    });
    await writeFile(
      resolve(testsDirectory, "draft/index.json"),
      JSON.stringify({ enabled: false }),
      "utf8",
    );
    await writeFile(
      resolve(testsDirectory, "invoiceTotal/index.json"),
      JSON.stringify({
        description: "Calculates an invoice through the agent action.",
        input: {
          content: "Calculate this invoice.",
          metadata: { source: "agent-test" },
        },
        actions: {
          calculate_invoice_total: {
            responses: [
              {
                output: {
                  subtotal: 200,
                  tax: 20,
                  total: 220,
                  currency: "USD",
                },
              },
            ],
          },
          request_invoice_approval: {
            responses: [],
          },
        },
        expect: {
          status: "completed",
          text: {
            contains: ["$220"],
            excludes: ["failed"],
          },
          actions: [
            {
              name: "calculate_invoice_total",
              arguments: {
                partial: {
                  currency: "USD",
                  hours: 2,
                },
              },
            },
          ],
        },
      }),
      "utf8",
    );

    const listedTests = await listTests(fixture.client);
    assert.equal(listedTests.length, 1);
    assert.equal(listedTests[0].agent, "testAgent");
    assert.equal(listedTests[0].name, "invoiceTotal");
    assert.equal(
      listedTests[0].description,
      "Calculates an invoice through the agent action.",
    );
    assert.deepEqual(
      listedTests[0].configuration.input,
      {
        content: "Calculate this invoice.",
        metadata: { source: "agent-test" },
      },
    );
    const report = await runTests(fixture.client);

    assert.equal(report.status, "passed");
    assert.equal(report.total, 1);
    assert.equal(report.passed, 1);
    assert.equal(report.failed, 0);
    assert.equal(report.cases[0].name, "invoiceTotal");
    assert.equal(report.cases[0].status, "passed");
    assert.equal(
      report.cases[0].assertions.every(
        (assertion) => assertion.passed,
      ),
      true,
    );
    assert.match(report.cases[0].sessionId, /^ses_test_/);
    assert.equal(
      report.cases[0].sessionPath,
      `.orcha/sessions/testAgent/${report.cases[0].sessionId}.jsonl`,
    );

    const logPath = resolve(
      fixture.root,
      ".orcha/sessions",
      "testAgent",
      `${report.cases[0].sessionId}.jsonl`,
    );
    const events = (await readFile(logPath, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.equal(
      events.some(
        (event) => event.type === "client_action.requested",
      ),
      true,
    );
    assert.equal(
      events.some(
        (event) => event.type === "client_action.resolved",
      ),
      true,
    );
    assert.equal(events.at(-1).type, "test.completed");
    assert.equal(events.at(-1).data.status, "passed");
    assert.equal(events.at(-1).data.suiteId, report.suiteId);
    assert.equal(
      (await fixture.client.testAgent.list()).total,
      1,
    );
  } finally {
    await fixture.dispose();
  }
});

test("requires client actions to be mocked in agent tests", async () => {
  const fixture = await createRuntimeFixture();
  try {
    const testsDirectory = resolve(
      fixture.root,
      "orcha/testAgent/tests/incomplete",
    );
    await mkdir(testsDirectory, { recursive: true });
    await writeFile(
      resolve(testsDirectory, "index.json"),
      JSON.stringify({
        input: { content: "Test an incomplete action fixture." },
        actions: {
          calculate_invoice_total: { responses: [] },
        },
        expect: { status: "completed" },
      }),
      "utf8",
    );

    await assert.rejects(
      () => runTests(fixture.client),
      /must mock client actions.*request_invoice_approval/,
    );
  } finally {
    await fixture.dispose();
  }
});

test("runs unmocked local test actions live with durable warnings", async () => {
  const fixture = await createRuntimeFixture(localActionResponse);
  try {
    const testsDirectory = resolve(
      fixture.root,
      "orcha/testAgent/tests/liveLocal",
    );
    await mkdir(testsDirectory, { recursive: true });
    await writeFile(
      resolve(testsDirectory, "input.json"),
      JSON.stringify({
        content: "Calculate this invoice.",
        metadata: { source: "json-fixture" },
      }),
      "utf8",
    );
    await writeFile(
      resolve(testsDirectory, "index.json"),
      JSON.stringify({
        input: "./input.json",
        actions: {
          request_invoice_approval: { responses: [] },
        },
        expect: {
          status: "completed",
          text: { contains: ["$220"] },
          actions: [
            {
              name: "calculate_invoice_total",
              arguments: {
                partial: { hours: 2, currency: "USD" },
              },
            },
          ],
        },
      }),
      "utf8",
    );
    const observedWarnings = [];
    const listed = await listTests(fixture.client);
    assert.equal(listed[0].configuration.input, "./input.json");
    const report = await runTests(fixture.client, {
      onWarning: (warning) => observedWarnings.push(warning),
    });

    assert.equal(report.status, "passed");
    assert.deepEqual(report.cases[0].warnings?.[0].actions, [
      "calculate_invoice_total",
    ]);
    assert.deepEqual(observedWarnings[0].actions, [
      "calculate_invoice_total",
    ]);
    const events = await readSessionEvents(
      fixture.root,
      report.cases[0].sessionId,
    );
    assert.equal(
      events.some(
        (event) =>
          event.type === "action.completed" &&
          event.data.name === "calculate_invoice_total",
      ),
      true,
    );
    assert.equal(
      events.some((event) => event.type === "test.warning"),
      true,
    );
  } finally {
    await fixture.dispose();
  }
});

test("executes the same local action inside QuickJS", async () => {
  const fixture = await createRuntimeFixture(localActionResponse, {
    actionRuntime: "sandbox",
  });
  try {
    const result = await fixture.client.testAgent.run("Calculate it.").result;
    assert.equal(result.status, "completed");
    assert.equal(result.output, "The total is $220.");
    const events = await readSessionEvents(fixture.root, result.sessionId);
    assert.equal(
      events.some((event) => event.type === "action.completed"),
      true,
    );
  } finally {
    await fixture.dispose();
  }
});

test("pauses for a client action and resumes with durable tool results", async () => {
  const fixture = await createRuntimeFixture((_requests, index) =>
    index === 1
      ? {
          id: "msg_tool_call",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "toolu_approval_1",
              name: "request_invoice_approval",
              input: { invoiceTotal: 200 },
            },
          ],
        }
      : {
          id: "msg_after_tool",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Invoice approved." }],
        },
  );
  try {
    assert.deepEqual(
      fixture.client.testAgent.clientTools.map((tool) => tool.name),
      ["request_invoice_approval"],
    );

    const paused = await fixture.client.testAgent.run({
      content: "Finalize the invoice.",
      clientCapabilities: ["request_invoice_approval"],
    }).result;
    assert.equal(paused.status, "waiting_for_client_action");
    assert.deepEqual(paused.clientToolCalls, [
      {
        callId: "toolu_approval_1",
        name: "request_invoice_approval",
        arguments: { invoiceTotal: 200 },
      },
    ]);
    assert.equal(
      fixture.requests[0].tools.some(
        (tool) => tool.name === "request_invoice_approval",
      ),
      true,
    );

    const blockedFollowUp = await fixture.client.testAgent.resume(
      paused.sessionId,
      { content: "Skip approval and continue." },
    ).result;
    assert.equal(blockedFollowUp.status, "failed");
    assert.equal(blockedFollowUp.error.code, "client_action_required");
    assert.equal(fixture.requests.length, 1);

    const invalid = await fixture.client.testAgent.resume(paused.sessionId, {
      toolResults: [
        {
          callId: "toolu_approval_1",
          output: { approved: "yes" },
        },
      ],
    }).result;
    assert.equal(invalid.status, "failed");
    assert.equal(invalid.error.code, "invalid_tool_result");

    const completed = await fixture.client.testAgent.resume(paused.sessionId, {
      toolResults: [
        {
          callId: "toolu_approval_1",
          output: { approved: true },
        },
      ],
    }).result;
    assert.equal(completed.status, "completed");
    assert.equal(completed.output, "Invoice approved.");
    assert.deepEqual(fixture.requests[1].messages.at(-1), {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_approval_1",
          content: '{"approved":true}',
        },
      ],
    });

    const duplicate = await fixture.client.testAgent.resume(paused.sessionId, {
      toolResults: [
        {
          callId: "toolu_approval_1",
          output: { approved: true },
        },
      ],
    }).result;
    assert.equal(duplicate.status, "completed");
    assert.equal(duplicate.output, "Invoice approved.");
    assert.equal(fixture.requests.length, 2);

    const conflicting = await fixture.client.testAgent.resume(paused.sessionId, {
      toolResults: [
        {
          callId: "toolu_approval_1",
          output: { approved: false },
        },
      ],
    }).result;
    assert.equal(conflicting.status, "failed");
    assert.equal(conflicting.error.code, "action_result_conflict");

    const events = await readSessionEvents(fixture.root, paused.sessionId);
    assert.deepEqual(
      events.map((event) => event.type),
      [
        "session.created",
        "run.started",
        "message.created",
        "message.created",
        "client_action.requested",
        "run.paused",
        "client_action.resolved",
        "message.created",
        "message.created",
        "run.completed",
      ],
    );
    assert.equal(events.at(-1).run, 1);

    const history = await fixture.client.testAgent.history(paused.sessionId);
    const clientAction = history.items.find(
      (item) => item.type === "client_action",
    );
    assert.equal(clientAction.status, "completed");
    assert.equal(clientAction.arguments, undefined);
    assert.equal("output" in clientAction, false);
  } finally {
    await fixture.dispose();
  }
});

test("resume inherits previous run clientCapabilities when omitted and allows explicit override", async () => {
  const fixture = await createRuntimeFixture((_requests, callNumber) => ({
    id: `msg_cap_${callNumber}`,
    stop_reason: "end_turn",
    content: [{ type: "text", text: `turn ${callNumber}` }],
  }));

  try {
    const first = await fixture.client.testAgent.run({
      content: "Start workflow",
      clientCapabilities: ["request_invoice_approval"],
    }).result;
    assert.equal(first.status, "completed");
    assert.ok(
      (fixture.requests[0].tools ?? []).some(
        (tool) => tool.name === "request_invoice_approval",
      ),
    );

    // Follow-up resume omitting clientCapabilities inherits ["request_invoice_approval"]
    const inherited = await fixture.client.testAgent.resume(
      first.sessionId,
      "Follow up without passing capabilities",
    ).result;
    assert.equal(inherited.status, "completed");
    assert.ok(
      (fixture.requests[1].tools ?? []).some(
        (tool) => tool.name === "request_invoice_approval",
      ),
    );

    // Explicitly passing clientCapabilities: [] clears them for that run
    const cleared = await fixture.client.testAgent.resume(first.sessionId, {
      content: "Follow up with capabilities disabled",
      clientCapabilities: [],
    }).result;
    assert.equal(cleared.status, "completed");
    assert.equal(
      (fixture.requests[2].tools ?? []).some(
        (tool) => tool.name === "request_invoice_approval",
      ),
      false,
    );
  } finally {
    await fixture.dispose();
  }
});

test("supports multimodal content, variables, and agent-scoped session reads", async () => {
  const fixture = await createRuntimeFixture(undefined, {
    systemPrompt: "Prepare work for {{CUSTOMER_NAME}}.",
  });
  try {
    const created = await fixture.client.testAgent.run({
      content: [
        { type: "text", text: "Review this image." },
        {
          type: "image",
          mimeType: "image/png",
          fileUri: "https://example.com/invoice.png",
        },
      ],
      name: "September invoice",
      metadata: {
        customerId: "cus_123",
        month: "2026-09",
      },
      variables: {
        CUSTOMER_NAME: "Acme",
      },
    }).result;
    assert.equal(created.status, "completed");
    assert.match(fixture.requests[0].system, /^Prepare work for Acme\./);
    assert.deepEqual(fixture.requests[0].messages[0].content[1], {
      type: "image",
      source: {
        type: "url",
        url: "https://example.com/invoice.png",
      },
    });

    const snapshot = await fixture.client.testAgent.get(created.sessionId);
    assert.equal(snapshot.name, "September invoice");
    assert.deepEqual(snapshot.metadata, {
      customerId: "cus_123",
      month: "2026-09",
    });

    const history = await fixture.client.testAgent.history(created.sessionId, {
      page: 1,
      pageSize: 1,
    });
    assert.equal(history.total, 2);
    assert.equal(history.items.length, 1);
    assert.equal(history.items[0].role, "assistant");
    assert.equal(history.hasMore, true);

    const sessionEvents = await fixture.client.testAgent.events(
      created.sessionId,
      {
        page: 1,
        pageSize: 2,
      },
    );
    assert.equal(sessionEvents.sessionId, created.sessionId);
    assert.equal(sessionEvents.events.length, 2);
    assert.equal(sessionEvents.total, 5);
    assert.equal(sessionEvents.throughSequence, 5);
    assert.equal(sessionEvents.hasMore, true);
    assert.deepEqual(
      sessionEvents.events.map((event) => event.type),
      ["message.created", "run.completed"],
    );
    await fixture.client.testAgent.update(created.sessionId, {
      name: "September invoice",
    });
    const previousEventPage = await fixture.client.testAgent.events(
      created.sessionId,
      {
        page: 2,
        pageSize: 2,
        throughSequence: sessionEvents.throughSequence,
      },
    );
    assert.equal(previousEventPage.total, 5);
    assert.deepEqual(
      previousEventPage.events.map((event) => event.sequence),
      [2, 3],
    );

    const sessions = await fixture.client.testAgent.list({
      metadata: { customerId: "cus_123" },
      page: 1,
      pageSize: 20,
    });
    assert.equal(sessions.total, 1);
    assert.equal(sessions.items[0].sessionId, created.sessionId);

    const updated = await fixture.client.testAgent.update(created.sessionId, {
      name: "Approved September invoice",
      metadata: { approved: true },
    });
    assert.equal(updated.name, "Approved September invoice");
    assert.deepEqual(updated.metadata, {
      customerId: "cus_123",
      month: "2026-09",
      approved: true,
    });
  } finally {
    await fixture.dispose();
  }
});

test("bundles native actions without resolving optional sandbox packages", async () => {
  const optionalSandboxPackages = [];
  const result = await build({
    stdin: {
      contents:
        'export { executeLocalAction } from "./dist/runtime/actions/execute.js";',
      resolveDir: repositoryRoot,
      sourcefile: "native-action-entry.mjs",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node18",
    write: false,
    plugins: [
      {
        name: "track-optional-sandbox-packages",
        setup(builder) {
          builder.onResolve(
            {
              filter:
                /quickjs-emscripten-core|@jitl\/quickjs-singlefile-cjs-release-sync/,
            },
            (arguments_) => {
              optionalSandboxPackages.push(arguments_.path);
              return undefined;
            },
          );
        },
      },
    ],
  });

  assert.deepEqual(optionalSandboxPackages, []);
  assert.ok(result.outputFiles[0].text.length > 0);
});

test("loads the compiled manifest in Lambda without agent source files", async () => {
  const root = await mkdtemp(
    resolve(tmpdir(), "orchajs-lambda-manifest-"),
  );
  try {
    await writeFixtureProject(root, "https://example.com");
    await mkdir(resolve(root, "node_modules"), { recursive: true });
    await symlink(repositoryRoot, resolve(root, "node_modules/orchajs"), "dir");
    await buildProject({ projectRoot: root });
    await rm(resolve(root, "orcha/testAgent"), {
      recursive: true,
      force: true,
    });

    const runtimePath = resolve(root, "runtime.mjs");
    await writeFile(
      runtimePath,
      [
        `import { orcha } from ${JSON.stringify(pathToFileURL(resolve(repositoryRoot, "dist/index.js")).href)};`,
        `orcha.init({`,
        `  root: ${JSON.stringify(root)},`,
        `  providers: { anthropic: "test-key" },`,
        `  agents: { testAgent: "./testAgent" },`,
        `});`,
        `process.stdout.write(JSON.stringify({`,
        `  initialized: orcha.isInitialized(),`,
        `  hasAgent: typeof orcha.testAgent?.run === "function",`,
        `}));`,
        "",
      ].join("\n"),
      "utf8",
    );

    const { stdout } = await executeFile(
      process.execPath,
      [runtimePath],
      {
        cwd: root,
        env: {
          ...process.env,
          AWS_LAMBDA_FUNCTION_NAME: "orcha-manifest-test",
        },
      },
    );
    assert.deepEqual(JSON.parse(stdout), {
      initialized: true,
      hasAgent: true,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("executes the production application without a runtime orchajs import", async () => {
  const mock = await createMockAnthropic();
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-production-"));
  try {
    await writeFixtureProject(root, mock.baseUrl);
    await mkdir(resolve(root, "node_modules"), { recursive: true });
    await symlink(repositoryRoot, resolve(root, "node_modules/orchajs"), "dir");

    const outputPath = resolve(root, "dist/index.js");
    await build({
      entryPoints: [resolve(root, "src/index.ts")],
      outfile: outputPath,
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node18",
      plugins: [orchaPlugin({ projectRoot: root })],
    });
    assert.equal(mock.requests.length, 0);

    const applicationBundle = await readFile(outputPath, "utf8");
    assert.doesNotMatch(applicationBundle, /from\s*["']orchajs["']/);
    assert.match(applicationBundle, /node:module/);
    assert.doesNotMatch(applicationBundle, /compileRegistry/);
    assert.doesNotMatch(
      applicationBundle,
      /quickjs-emscripten|emscripten-module|QuickJSRuntime/,
    );
    assert.doesNotMatch(
      applicationBundle,
      /BedrockRuntimeClient|DeepSeek|api\.deepseek\.com|GoogleGenAI|generativelanguage\.googleapis\.com/,
    );

    const { stdout } = await executeFile(process.execPath, [outputPath], {
      cwd: root,
      env: {
        ...process.env,
        NODE_ENV: "production",
      },
    });
    const result = JSON.parse(stdout.trim());
    assert.equal(result.status, "completed");
    assert.equal(result.output, "mock-response-1");
  } finally {
    await mock.close();
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "bundles providers required by a Vertex agent and its evaluations",
  { skip: !googleProvidersAvailable },
  async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-vertex-production-"));
  try {
    await writeVertexFixtureProject(root);
    await mkdir(resolve(root, "node_modules"), { recursive: true });
    await symlink(repositoryRoot, resolve(root, "node_modules/orchajs"), "dir");
    await linkFixtureDependency(root, "@google/genai");

    const outputPath = resolve(root, "dist/index.js");
    await build({
      entryPoints: [resolve(root, "src/index.ts")],
      outfile: outputPath,
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node18",
      plugins: [orchaPlugin({ projectRoot: root })],
    });

    const applicationBundle = await readFile(outputPath, "utf8");
    assert.doesNotMatch(applicationBundle, /from\s*["']orchajs["']/);
    assert.match(applicationBundle, /node:module/);
    assert.match(applicationBundle, /child_process/);
    assert.match(applicationBundle, /api\.openai\.com/);
    assert.doesNotMatch(
      applicationBundle,
      /api\.anthropic\.com|api\.deepseek\.com/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  },
);

test("bundles AWS authentication only for Bedrock agents", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-bedrock-production-"));
  try {
    await writeBedrockFixtureProject(root);
    await mkdir(resolve(root, "node_modules"), { recursive: true });
    await symlink(repositoryRoot, resolve(root, "node_modules/orchajs"), "dir");
    await linkFixtureDependency(
      root,
      "@aws-sdk/client-bedrock-runtime",
    );

    const outputPath = resolve(root, "dist/index.js");
    await build({
      entryPoints: [resolve(root, "src/index.ts")],
      outfile: outputPath,
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node18",
      plugins: [orchaPlugin({ projectRoot: root })],
    });

    const applicationBundle = await readFile(outputPath, "utf8");
    assert.doesNotMatch(applicationBundle, /from\s*["']orchajs["']/);
    assert.match(applicationBundle, /node:module/);
    assert.match(applicationBundle, /AWS_PROFILE|AWS_REGION/);
    assert.doesNotMatch(
      applicationBundle,
      /api\.anthropic\.com|api\.deepseek\.com|GoogleGenAI/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("executes a sandboxed local action from the production ESM bundle", async () => {
  const mock = await createMockAnthropic((requests) => {
    const hasToolResult = requests
      .at(-1)
      ?.messages.some(
        (message) =>
          Array.isArray(message.content) &&
          message.content.some(
            (block) => block.type === "tool_result",
          ),
      );
    return hasToolResult
      ? {
          id: "msg_production_complete",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "sandbox-production-ok" }],
        }
      : {
          id: "msg_production_tool",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "toolu_production_1",
              name: "mock_local",
              input: {},
            },
          ],
        };
  });
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-sandbox-production-"));
  try {
    await writeFixtureProject(root, mock.baseUrl, "sandbox");
    await mkdir(resolve(root, "node_modules"), { recursive: true });
    await symlink(repositoryRoot, resolve(root, "node_modules/orchajs"), "dir");

    const outputPath = resolve(root, "dist/index.js");
    await build({
      entryPoints: [resolve(root, "src/index.ts")],
      outfile: outputPath,
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node18",
      plugins: [orchaPlugin({ projectRoot: root })],
    });
    assert.equal(mock.requests.length, 0);

    const applicationBundle = await readFile(outputPath, "utf8");
    assert.doesNotMatch(applicationBundle, /from\s*["']orchajs["']/);
    assert.match(applicationBundle, /node:module/);

    const { stdout } = await executeFile(process.execPath, [outputPath], {
      cwd: root,
      env: {
        ...process.env,
        NODE_ENV: "production",
      },
    });
    const result = JSON.parse(stdout.trim());
    assert.equal(result.status, "completed");
    assert.equal(result.output, "sandbox-production-ok");

    const events = await readSessionEvents(root, result.sessionId);
    assert.equal(
      events.some((event) => event.type === "action.completed"),
      true,
    );
    assert.equal(
      events.some((event) => event.type === "action.failed"),
      false,
    );
  } finally {
    await mock.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("enforces a 10-minute default provider timeout and aborts stalled streams with detailed OrchaError", async () => {
  assert.equal(PROVIDER_REQUEST_TIMEOUT_MS, 600_000);

  const timeout = createProviderTimeout({
    provider: "Amazon Bedrock",
    model: "us.anthropic.claude-sonnet-4-6",
    timeoutMs: 30,
  });

  const stalledStream = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          return new Promise(() => {});
        },
        return() {
          return Promise.resolve({ value: undefined, done: true });
        },
      };
    },
  };

  try {
    await assert.rejects(
      async () => {
        for await (const _chunk of timeout.iterateStream(stalledStream)) {
          // Never yields.
        }
      },
      (error) => {
        assert.equal(error.code, "provider_error");
        assert.equal(error.retryable, true);
        assert.equal(error.details?.reason, "provider_timeout");
        assert.equal(error.details?.provider, "Amazon Bedrock");
        assert.equal(error.details?.model, "us.anthropic.claude-sonnet-4-6");
        assert.equal(error.details?.phase, "stream");
        assert.equal(error.details?.timeoutMs, 30);
        assert.match(error.message, /timed out/i);
        return true;
      },
    );
  } finally {
    timeout.cleanup();
  }
});

test("adds Bedrock prompt cachePoints on system, tools, and stable history and falls back if rejected", async () => {
  const requests = [];
  const client = {
    async send(command) {
      requests.push(command.input);
      if (command.input.modelId === "anthropic.claude-unsupported-cache") {
        const hasCachePoint =
          command.input.system?.some((block) => "cachePoint" in block) ||
          command.input.toolConfig?.tools?.some((tool) => "cachePoint" in tool);
        if (hasCachePoint) {
          const error = new Error("cachePoint is not supported by this model.");
          error.name = "ValidationException";
          throw error;
        }
      }
      return {
        $metadata: { requestId: `req_${requests.length}` },
        stream: (async function* () {
          yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "ok" } } };
          yield { messageStop: { stopReason: "end_turn" } };
        })(),
      };
    },
  };

  await generateBedrockContent(client, {
    model: "us.anthropic.claude-sonnet-4-6",
    systemPrompt: "System instructions.",
    sessionWorkspaceIndex:
      "[Session workspace — currently stored entries]\n- session://subagent:docParser:1 (object, 900 bytes)",
    messages: [
      { role: "user", content: "Turn 1" },
      { role: "assistant", provider: "bedrock", content: [{ type: "text", text: "Ack" }] },
      {
        role: "tool",
        results: [{ callId: "call_1", output: { parsed: "large payload" } }],
      },
    ],
    tools: [
      {
        name: "lookup",
        description: "Lookup",
        parameters: { type: "object", properties: {} },
      },
    ],
  });

  assert.deepEqual(requests[0].system, [
    { text: "System instructions." },
    { cachePoint: { type: "default" } },
  ]);
  assert.deepEqual(requests[0].toolConfig.tools.at(-1), {
    cachePoint: { type: "default" },
  });
  // CachePoint is placed on the latest user/tool turn BEFORE the ephemeral
  // sessionWorkspaceIndex block so the cached prefix stays immutable across turns.
  assert.deepEqual(requests[0].messages[2].content.at(-2), {
    cachePoint: { type: "default" },
  });
  assert.match(
    requests[0].messages[2].content.at(-1).text,
    /session:\/\/subagent:docParser:1/,
  );

  await generateBedrockContent(client, {
    model: "us.anthropic.claude-sonnet-4-6",
    systemPrompt: "System instructions.",
    messages: [
      { role: "user", content: "Turn 1" },
      { role: "assistant", provider: "bedrock", content: [{ type: "text", text: "Ack 1" }] },
      { role: "tool", results: [{ callId: "call_1", output: { ok: true } }] },
      { role: "assistant", provider: "bedrock", content: [{ type: "text", text: "Ack 2" }] },
      { role: "tool", results: [{ callId: "call_2", output: { large: "payload" } }] },
    ],
    tools: [],
  });
  assert.deepEqual(requests[1].messages[4].content.at(-1), {
    cachePoint: { type: "default" },
  });

  await generateBedrockContent(client, {
    model: "anthropic.claude-unsupported-cache",
    systemPrompt: "Fallback instructions.",
    messages: [{ role: "user", content: "Hello" }],
    tools: [],
  });
  assert.equal(requests.length, 4);
  assert.deepEqual(requests[3].system, [{ text: "Fallback instructions." }]);
});

test("enables automatic prompt caching on Anthropic and prompt_cache_key on OpenAI", async () => {
  const anthropicFixture = await createRuntimeFixture(
    () => ({
      id: "msg_cache",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "cached" }],
    }),
    { provider: "anthropic" },
  );
  try {
    const result = await anthropicFixture.client.testAgent.run("Hello").result;
    assert.equal(result.status, "completed");
    assert.deepEqual(anthropicFixture.requests[0].cache_control, {
      type: "ephemeral",
    });
  } finally {
    await anthropicFixture.dispose();
  }

  const openaiRequests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    openaiRequests.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response(
      JSON.stringify({
        id: "resp_cache_1",
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "ok", annotations: [] }],
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  try {
    const response = await generateProviderResponse(
      "openai",
      { apiKey: "test-openai-key" },
      {
        model: "gpt-5",
        systemPrompt: "System",
        messages: [{ role: "user", content: "Hi" }],
        tools: [],
        trace: { agentExternalId: "agent_123", sessionId: "ses_123" },
      },
    );
    assert.equal(response.output, "ok");
    assert.equal(openaiRequests[0].prompt_cache_key, "orcha:agent_123");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("dispatches parallel subagents concurrently with batched events and preserves failure details", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-parallel-subagents-"));
  let parentTurn = 0;
  let activeChildren = 0;
  let maxConcurrentChildren = 0;

  const childManifest = {
    key: "worker",
    name: "Worker",
    description: "Process one item.",
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    systemPrompt: "Process item.",
    outputType: "text",
    actions: {},
    skills: {},
    evaluations: {},
    mcpServers: {},
    subagents: {},
  };
  const parentManifest = {
    key: "coordinator",
    name: "Coordinator",
    description: "Dispatch workers.",
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    systemPrompt: "Dispatch all workers in parallel.",
    outputType: "text",
    actions: {},
    skills: {},
    evaluations: {},
    mcpServers: {},
    subagentPolicy: { maxPerRun: 10 },
    subagents: { worker: childManifest },
  };

  const bundle = {
    schemaVersion: 1,
    actionRuntime: "native",
    agents: { coordinator: parentManifest },
  };
  const client = createOrcha(
    () => bundle,
    async (_provider, _config, request) => {
      if (request.tools.some((tool) => tool.name === "run_agent")) {
        assert.match(
          request.systemPrompt,
          /emit all independent `run_agent` calls together in a single response/i,
        );
        parentTurn += 1;
        if (parentTurn === 1) {
          return {
            output: "",
            stopReason: "tool_call",
            content: Array.from({ length: 6 }, (_, index) => ({
              type: "tool_call",
              callId: `call_${index + 1}`,
              name: "run_agent",
              arguments: {
                agent: "worker",
                content: [{ type: "text", text: `doc-${index + 1}` }],
              },
            })),
            toolCalls: Array.from({ length: 6 }, (_, index) => ({
              type: "tool_call",
              callId: `call_${index + 1}`,
              name: "run_agent",
              arguments: {
                agent: "worker",
                content: [{ type: "text", text: `doc-${index + 1}` }],
              },
            })),
            usage: { inputTokens: 10, outputTokens: 10, reasoningTokens: null, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        return {
          output: "all-done",
          stopReason: "end_turn",
          content: [{ type: "text", text: "all-done" }],
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, reasoningTokens: null, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }

      activeChildren += 1;
      maxConcurrentChildren = Math.max(maxConcurrentChildren, activeChildren);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
      activeChildren -= 1;
      return {
        output: "parsed",
        stopReason: "end_turn",
        content: [{ type: "text", text: "parsed" }],
        toolCalls: [],
        usage: { inputTokens: 5, outputTokens: 2, reasoningTokens: null, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    },
  );
  client.init({
    root,
    providers: { anthropic: "test-key" },
    agents: {
      coordinator: {
        path: "./coordinator",
        subagents: { worker: "./worker" },
      },
    },
  });

  try {
    const result = await client.coordinator.run("Parse 6 docs").result;
    assert.equal(result.status, "completed");
    assert.equal(result.output, "all-done");
    assert.equal(maxConcurrentChildren, 6);

    const events = await readSessionEvents(root, result.sessionId);
    const initiatedCount = events.filter((event) => event.type === "subagent.initiated").length;
    const completedCount = events.filter((event) => event.type === "subagent.completed").length;
    assert.equal(initiatedCount, 6);
    assert.equal(completedCount, 6);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function createRuntimeFixture(responseFactory, options = {}) {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-runtime-"));
  const provider = options.provider ?? "anthropic";
  const mock =
    provider === "openai"
      ? await createMockOpenAI(responseFactory)
      : provider === "deepseek"
        ? await createMockDeepSeek(responseFactory)
      : provider === "googlegenai"
        ? await createMockGoogleGenAI(responseFactory)
      : await createMockAnthropic(responseFactory);
  const bundle = {
    schemaVersion: 1,
    agents: {
      testAgent: {
        name: "testAgent",
        provider,
        model:
          options.model ??
          (provider === "anthropic"
            ? "claude-test"
            : provider === "openai"
              ? "gpt-test"
              : provider === "deepseek"
                ? "deepseek-test"
                : "gemini-test"),
        systemPrompt: options.systemPrompt ?? "You are a test agent.",
        maxTokens: 32,
        reasoningLevel: options.reasoningLevel,
        outputType: options.outputType ?? "text",
        ...(options.outputSchema
          ? { outputSchema: options.outputSchema }
          : {}),
        skills: options.skills ?? {},
        evaluations: options.evaluations ?? {},
        actions: options.actions ?? {
          request_invoice_approval: {
            name: "request_invoice_approval",
            directoryName: "requestInvoiceApproval",
            description: "Request invoice approval.",
            execution: "client",
            parameters: {
              type: "object",
              properties: {
                invoiceTotal: { type: "number" },
              },
              required: ["invoiceTotal"],
            },
            outputSchema: {
              type: "object",
              properties: {
                approved: { type: "boolean" },
              },
              required: ["approved"],
            },
          },
          calculate_invoice_total: {
            name: "calculate_invoice_total",
            directoryName: "calculateInvoiceTotal",
            description: "Calculate an invoice total.",
            execution: "local",
            parameters: {
              type: "object",
              properties: {
                hours: { type: "number" },
                hourlyRate: { type: "number" },
                taxRate: { type: "number" },
                currency: { type: "string" },
              },
              required: ["hours", "hourlyRate", "taxRate", "currency"],
            },
            outputSchema: {
              type: "object",
              properties: {
                subtotal: { type: "number" },
                tax: { type: "number" },
                total: { type: "number" },
                currency: { type: "string" },
              },
              required: ["subtotal", "tax", "total", "currency"],
            },
            source: [
              "var __orchaActionModule = {",
              "  default: ({ hours, hourlyRate, taxRate, currency }) => {",
              "    const subtotal = hours * hourlyRate;",
              "    const tax = subtotal * taxRate;",
              "    return { subtotal, tax, total: subtotal + tax, currency };",
              "  },",
              "};",
            ].join("\n"),
            sourceHash: "test-action-hash",
          },
        },
      },
    },
  };
  const client = createOrcha(() => bundle, generateProviderResponse);
  client.init({
    root,
    providers: {
      [provider]: {
        apiKey: "test-key",
        baseUrl: mock.baseUrl,
      },
    },
    ...(options.actionRuntime
      ? { actions: { runtime: options.actionRuntime } }
      : {}),
    agents: {
      testAgent: "./testAgent",
    },
  });

  return {
    root,
    client,
    requests: mock.requests,
    async dispose() {
      await mock.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

function localActionResponse(_requests, index) {
  return index === 1
    ? {
        id: "msg_local_action",
        stop_reason: "tool_use",
        content: [
          {
            type: "tool_use",
            id: "toolu_calculate_1",
            name: "calculate_invoice_total",
            input: {
              hours: 2,
              hourlyRate: 100,
              taxRate: 0.1,
              currency: "USD",
            },
          },
        ],
      }
    : {
        id: "msg_local_complete",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "The total is $220." }],
      };
}

async function createMockAnthropic(responseFactory) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) {
      body += chunk;
    }
    requests.push(JSON.parse(body));
    const index = requests.length;
    const generated = await responseFactory?.(requests, index);
    if (generated?.streamText) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      writeAnthropicStream(response, generated, index);
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        id: generated?.id ?? `msg_mock_${index}`,
        stop_reason: generated?.stop_reason ?? "end_turn",
        content:
          generated?.content ??
          [{ type: "text", text: `mock-response-${index}` }],
        usage: {
          input_tokens: 7,
          output_tokens: 3,
          cache_read_input_tokens: 2,
          cache_creation_input_tokens: 1,
        },
      }),
    );
  });
  await new Promise((resolveListen) =>
    server.listen(0, "127.0.0.1", resolveListen),
  );
  const address = server.address();
  assert.ok(address && typeof address === "object");

  return {
    requests,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => closeTestServer(server),
  };
}

async function createMockOpenAI(responseFactory) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) {
      body += chunk;
    }
    requests.push(JSON.parse(body));
    const index = requests.length;
    const generated = responseFactory?.(requests, index) ?? {
      id: `resp_mock_${index}`,
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [
            {
              type: "output_text",
              text: `mock-response-${index}`,
              annotations: [],
            },
          ],
        },
      ],
    };
    const completed = {
      ...generated,
      usage: {
        input_tokens: 7,
        output_tokens: 3,
        input_tokens_details: { cached_tokens: 2 },
        output_tokens_details: { reasoning_tokens: 1 },
      },
    };

    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const delta of generated.streamText ?? []) {
      writeServerSentEvent(response, {
        type: "response.output_text.delta",
        delta,
      });
    }
    writeServerSentEvent(response, {
      type:
        generated.status === "incomplete"
          ? "response.incomplete"
          : "response.completed",
      response: completed,
    });
    response.end();
  });
  await new Promise((resolveListen) =>
    server.listen(0, "127.0.0.1", resolveListen),
  );
  const address = server.address();
  assert.ok(address && typeof address === "object");

  return {
    requests,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => closeTestServer(server),
  };
}

async function createMockDeepSeek(responseFactory) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) {
      body += chunk;
    }
    requests.push(JSON.parse(body));
    const index = requests.length;
    const generated = responseFactory?.(requests, index) ?? {
      chunks: [
        {
          id: `deepseek_mock_${index}`,
          choices: [
            {
              delta: { content: `mock-response-${index}` },
              finish_reason: "stop",
            },
          ],
        },
      ],
    };

    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const chunk of generated.chunks) {
      writeServerSentEvent(response, chunk);
    }
    if (!generated.chunks.some((chunk) => chunk.usage)) {
      writeServerSentEvent(response, {
        id: generated.chunks.at(-1)?.id,
        choices: [],
        usage: {
          prompt_tokens: 7,
          completion_tokens: 3,
          prompt_cache_hit_tokens: 2,
          prompt_cache_miss_tokens: 5,
          completion_tokens_details: {
            reasoning_tokens: 1,
          },
        },
      });
    }
    response.write("data: [DONE]\n\n");
    response.end();
  });
  await new Promise((resolveListen) =>
    server.listen(0, "127.0.0.1", resolveListen),
  );
  const address = server.address();
  assert.ok(address && typeof address === "object");

  return {
    requests,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => closeTestServer(server),
  };
}

async function createMockGoogleGenAI(responseFactory) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) {
      body += chunk;
    }
    requests.push(JSON.parse(body));
    const index = requests.length;
    const generated = responseFactory?.(requests, index) ?? {
      chunks: [
        {
          responseId: `google_mock_${index}`,
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: `mock-response-${index}` }],
              },
              finishReason: "STOP",
            },
          ],
        },
      ],
    };

    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const chunk of generated.chunks) {
      response.write(`data: ${JSON.stringify({
        ...chunk,
        usageMetadata: chunk.usageMetadata ?? {
          promptTokenCount: 7,
          candidatesTokenCount: 3,
          cachedContentTokenCount: 2,
          totalTokenCount: 10,
        },
      })}\n\n`);
    }
    response.end();
  });
  await new Promise((resolveListen) =>
    server.listen(0, "127.0.0.1", resolveListen),
  );
  const address = server.address();
  assert.ok(address && typeof address === "object");

  return {
    requests,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => closeTestServer(server),
  };
}

function closeTestServer(server) {
  return new Promise((resolveClose, rejectClose) => {
    server.close((error) =>
      error ? rejectClose(error) : resolveClose(),
    );
    server.closeAllConnections();
  });
}

function writeServerSentEvent(response, event) {
  if (event.type) {
    response.write(`event: ${event.type}\n`);
  }
  response.write(`data: ${JSON.stringify(event)}\n\n`);
}

function writeAnthropicStream(response, generated, index) {
  writeServerSentEvent(response, {
    type: "message_start",
    message: {
      id: generated.id ?? `msg_mock_${index}`,
      usage: {
        input_tokens: 7,
        output_tokens: 0,
        cache_read_input_tokens: 2,
        cache_creation_input_tokens: 1,
      },
    },
  });
  writeServerSentEvent(response, {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  });
  for (const text of generated.streamText) {
    writeServerSentEvent(response, {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    });
  }
  writeServerSentEvent(response, {
    type: "content_block_stop",
    index: 0,
  });
  writeServerSentEvent(response, {
    type: "message_delta",
    delta: { stop_reason: generated.stop_reason ?? "end_turn" },
    usage: { output_tokens: 3 },
  });
  writeServerSentEvent(response, { type: "message_stop" });
  response.end();
}

async function collectStream(stream) {
  const snapshots = [];
  for await (const snapshot of stream) {
    snapshots.push(snapshot);
  }
  return snapshots;
}

async function readSessionEvents(root, sessionId) {
  const sessionsDirectory = resolve(root, ".orcha/sessions");
  const path = (
    await collectFiles(
      sessionsDirectory,
      (name) => name === `${sessionId}.jsonl`,
    )
  )[0];
  assert.ok(path, `Session log for "${sessionId}" was not found.`);
  const source = await readFile(path, "utf8");
  return source
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function collectFiles(directory, matches) {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        return collectFiles(path, matches);
      }
      return matches(entry.name) ? [path] : [];
    }),
  );
  return nested.flat();
}

async function writeVertexFixtureProject(root) {
  const files = {
    "package.json": JSON.stringify({
      private: true,
      type: "module",
      dependencies: {
        "@google/genai": "^2.22.0",
      },
    }),
    "orcha/vertexAgent/index.json": JSON.stringify({
      name: "Vertex Agent",
      description: "Exercise the Vertex AI production bundle.",
      provider: "vertexai",
      model: "gemini-test",
      maxTokens: 32,
      outputType: "text",
    }),
    "orcha/vertexAgent/instructions.md": "You are a test agent.\n",
    "orcha/vertexAgent/evaluations/quality/index.json": JSON.stringify({
      name: "quality",
      provider: "openai",
      model: "gpt-test",
      metrics: [
        {
          name: "correctness",
          description: "The response is correct.",
          threshold: 0.8,
        },
      ],
    }),
    "orcha/index.ts": [
      'import { orcha } from "orchajs";',
      "orcha.init({",
      '  providers: { vertexai: { project: "test-project", location: "us-central1" }, openai: "test-key" },',
      '  agents: { vertexAgent: "./vertexAgent" },',
      "});",
      "",
    ].join("\n"),
    "src/index.ts": [
      'import { orcha } from "orchajs";',
      'import "../orcha/index.js";',
      "console.log(orcha.isInitialized());",
      "",
    ].join("\n"),
  };

  for (const [relativePath, contents] of Object.entries(files)) {
    const path = resolve(root, relativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents, "utf8");
  }
}

async function writeBedrockFixtureProject(root) {
  const files = {
    "package.json": JSON.stringify({
      private: true,
      type: "module",
      dependencies: {
        "@aws-sdk/client-bedrock-runtime": "^3.864.0",
      },
    }),
    "orcha/bedrockAgent/index.json": JSON.stringify({
      name: "Bedrock Agent",
      description: "Exercise the Bedrock production bundle.",
      provider: "bedrock",
      model: "us.anthropic.claude-sonnet-4-6",
      maxTokens: 32,
      outputType: "text",
    }),
    "orcha/bedrockAgent/instructions.md": "You are a test agent.\n",
    "orcha/index.ts": [
      'import { orcha } from "orchajs";',
      "orcha.init({",
      '  providers: { bedrock: { region: "us-east-1" } },',
      '  agents: { bedrockAgent: "./bedrockAgent" },',
      "});",
      "",
    ].join("\n"),
    "src/index.ts": [
      'import { orcha } from "orchajs";',
      'import "../orcha/index.js";',
      "console.log(orcha.isInitialized());",
      "",
    ].join("\n"),
  };

  for (const [relativePath, contents] of Object.entries(files)) {
    const path = resolve(root, relativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents, "utf8");
  }
}

async function writeProjectFiles(root, files) {
  for (const [relativePath, contents] of Object.entries(files)) {
    const path = resolve(root, relativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents, "utf8");
  }
}

async function linkFixtureDependency(root, packageName) {
  const destination = resolve(root, "node_modules", packageName);
  await mkdir(dirname(destination), { recursive: true });
  await symlink(
    resolve(repositoryRoot, "node_modules", packageName),
    destination,
    "dir",
  );
}

async function writeFixtureProject(root, baseUrl, actionRuntime = "native") {
  const testsSandboxedAction = actionRuntime === "sandbox";
  const files = {
    "package.json": JSON.stringify({
      private: true,
      type: "module",
    }),
    "orcha/testAgent/index.json": JSON.stringify({
      name: "Test Agent",
      description: "Exercise the production application bundle.",
      provider: "anthropic",
      model: "claude-test",
      maxTokens: 32,
      outputType: "text",
    }),
    "orcha/testAgent/instructions.md": "You are a test agent.\n",
    "orcha/testAgent/actions/requestInvoiceApproval/index.json": JSON.stringify({
      name: "request_invoice_approval",
      description: "Request invoice approval.",
      execution: "client",
      parameters: {
        type: "object",
        properties: {
          invoiceTotal: { type: "number" },
        },
        required: ["invoiceTotal"],
      },
      outputSchema: {
        type: "object",
        properties: {
          approved: { type: "boolean" },
        },
        required: ["approved"],
      },
    }),
    "orcha/testAgent/actions/mockLocal/index.json": JSON.stringify({
      name: "mock_local",
      description: "Return a mocked local result.",
      parameters: {
        type: "object",
        properties: {},
      },
      outputSchema: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
        },
        required: ["ok"],
      },
    }),
    "orcha/testAgent/actions/mockLocal/index.js":
      "export default async function mockLocal() { return { ok: true }; }\n",
    "orcha/testAgent/tests/production/index.json": JSON.stringify({
      input: {
        content: "Run the production build test.",
      },
      actions: {
        mock_local: {
          responses: testsSandboxedAction
            ? [{ output: { ok: true } }]
            : [],
        },
        request_invoice_approval: {
          responses: [],
        },
      },
      expect: {
        status: "completed",
        text: {
          contains: [
            testsSandboxedAction
              ? "sandbox-production-ok"
              : "mock-response-1",
          ],
        },
        actions: testsSandboxedAction
          ? [
              {
                name: "mock_local",
                arguments: { equals: {} },
              },
            ]
          : [],
      },
    }),
    "orcha/index.ts": [
      'import { orcha } from "orchajs";',
      "orcha.init({",
      `  providers: { anthropic: { apiKey: "test-key", baseUrl: ${JSON.stringify(baseUrl)} } },`,
      ...(actionRuntime === "sandbox"
        ? ['  actions: { runtime: "sandbox" },']
        : []),
      '  agents: { testAgent: "./testAgent" },',
      "});",
      "",
    ].join("\n"),
    "src/index.ts": [
      'import { orcha } from "orchajs";',
      'import "../orcha/index.js";',
      'const result = await orcha.testAgent.run("production").result;',
      "console.log(JSON.stringify(result));",
      "",
    ].join("\n"),
  };

  for (const [relativePath, contents] of Object.entries(files)) {
    const path = resolve(root, relativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents, "utf8");
  }
}
