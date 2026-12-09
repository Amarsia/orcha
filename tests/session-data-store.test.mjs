import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { createOrcha } from "../dist/runtime/create-orcha.js";
import { nodeRuntimePlatform } from "../dist/runtime/platform-node.js";
import {
  MemorySessionDataStore,
  NodeFileSessionDataStore,
  NodeSqliteSessionDataStore,
} from "../dist/index.js";
import { BrowserIndexedDbSessionDataStore } from "../dist/storage/browser-indexeddb.js";
import { ReactNativeSessionDataStore } from "../dist/storage/react-native-jsonl.js";
import {
  createSessionDataHandle,
} from "../dist/storage/session-data-store.js";
import {
  SESSION_DATA_INLINE_STORE_BYTES,
  SESSION_DATA_OFFLOAD_BYTES,
  SESSION_DATA_SUBAGENT_INLINE_STORE_BYTES,
  applyTieredPayloadStorage,
  executeSessionStorageTool,
} from "../dist/runtime/session-data-protocol.js";

const sqliteAvailable = await import("better-sqlite3").then(
  () => true,
  () => false,
);

test("NodeFileSessionDataStore persists per-session entries, resolves nested paths, survives restart, and cleans up on clear", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-data-store-"));
  try {
    const store = new NodeFileSessionDataStore(".orcha/sessions", root, "taxPipeline");
    const sessionId = "ses_test_001";

    const meta = await store.set(sessionId, "subagent:analyzer:ses_child_1", {
      summary: { total: 3 },
      strategies: [
        { id: "s1", savings: 12000, approved: false },
        { id: "s2", savings: 8500, approved: true },
      ],
    });
    assert.equal(meta.key, "subagent:analyzer:ses_child_1");
    assert.equal(meta.kind, "object");
    assert.deepEqual(meta.topLevelKeys, ["summary", "strategies"]);
    assert.equal(
      existsSync(
        resolve(root, ".orcha/sessions/taxPipeline/storage", sessionId),
      ),
      true,
    );

    await store.patch(
      sessionId,
      "subagent:analyzer:ses_child_1",
      "strategies[0].approved",
      true,
    );

    // Fresh store instance simulating process restart / resume
    const restartedStore = new NodeFileSessionDataStore(
      ".orcha/sessions",
      root,
      "taxPipeline",
    );
    const listed = await restartedStore.list(sessionId);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].key, "subagent:analyzer:ses_child_1");

    const dotResolved = await restartedStore.resolvePath(
      sessionId,
      "subagent:analyzer:ses_child_1.strategies[0].approved",
    );
    assert.equal(dotResolved.found, true);
    assert.equal(dotResolved.value, true);

    const pointerResolved = await restartedStore.resolvePath(
      sessionId,
      "subagent:analyzer:ses_child_1#/strategies/1/savings",
    );
    assert.equal(pointerResolved.found, true);
    assert.equal(pointerResolved.value, 8500);

    await assert.rejects(
      () =>
        restartedStore.patch(
          sessionId,
          "subagent:analyzer:ses_child_1",
          "__proto__.polluted",
          true,
        ),
      /Forbidden path segment/,
    );

    await restartedStore.clear(sessionId);
    assert.equal(
      existsSync(
        resolve(root, ".orcha/sessions/taxPipeline/storage", sessionId),
      ),
      false,
    );
    assert.deepEqual(await restartedStore.list(sessionId), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("tiered payload storage leaves <2KB untouched, keeps 2KB-64KB inline with key, and offloads >64KB with summary", async () => {
  const handle = createSessionDataHandle(
    new MemorySessionDataStore(),
    "ses_tiers",
  );

  const small = { ok: true, count: 2 };
  const smallResult = await applyTieredPayloadStorage(
    "action:small:c1",
    small,
    handle,
  );
  assert.equal(smallResult.stored, false);
  assert.equal(smallResult.offloaded, false);
  assert.deepEqual(smallResult.llmPayload, small);
  assert.equal(await handle.get("action:small:c1"), undefined);

  const medium = {
    status: "ok",
    items: Array.from({ length: 80 }, (_, i) => ({
      id: `item_${i}`,
      description: "medium-sized tax payload item",
    })),
  };
  const mediumResult = await applyTieredPayloadStorage(
    "action:medium:c2",
    medium,
    handle,
  );
  assert.equal(mediumResult.stored, true);
  assert.equal(mediumResult.offloaded, false);
  assert.ok(mediumResult.sizeBytes >= SESSION_DATA_INLINE_STORE_BYTES);
  assert.ok(mediumResult.sizeBytes <= SESSION_DATA_OFFLOAD_BYTES);
  assert.equal(mediumResult.llmPayload._sessionRef, "session://action:medium:c2");
  assert.equal(mediumResult.llmPayload.items.length, 80);

  const massive = {
    meta: { version: 2 },
    strategies: Array.from({ length: 1200 }, (_, i) => ({
      id: `strat_${i}`,
      title: `Strategy ${i} with detailed regulatory rationale`,
      amount: i * 100,
    })),
  };
  const massiveResult = await applyTieredPayloadStorage(
    "subagent:analyzer:ses_massive",
    massive,
    handle,
  );
  assert.equal(massiveResult.stored, true);
  assert.equal(massiveResult.offloaded, true);
  assert.ok(massiveResult.sizeBytes > SESSION_DATA_OFFLOAD_BYTES);
  assert.equal(
    massiveResult.llmPayload._sessionRef,
    "session://subagent:analyzer:ses_massive",
  );
  assert.equal(massiveResult.llmPayload._offloaded, true);
  assert.deepEqual(massiveResult.llmPayload.summary.topLevelKeys, [
    "meta",
    "strategies",
  ]);
  assert.equal(
    (
      await handle.resolvePath(
        "session://subagent:analyzer:ses_massive#/strategies/5/id",
      )
    ).value,
    "strat_5",
  );
});

test("shared session workspace hydrates subagent -> action -> final output via inline $ref with zero developer schema changes", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-storage-pipeline-"));
  const usage = {
    inputTokens: 10,
    outputTokens: 10,
    reasoningTokens: null,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };

  const largeStrategies = Array.from({ length: 900 }, (_, index) => ({
    id: `STRAT-${index}`,
    label: `Tax optimization strategy #${index} with complete detail`,
    estimatedSavings: 1000 + index,
  }));
  const largeSubagentOutput = {
    clientId: "CLT-99",
    strategies: largeStrategies,
    summary: { count: largeStrategies.length, totalSavings: 1304550 },
  };

  let capturedSubagentStorageKey = undefined;
  let parentTurn = 0;
  globalThis.__orchaTestValidatorCapture = undefined;

  try {
    const bundle = {
      schemaVersion: 1,
      actionRuntime: "native",
      agents: {
        pipeline: {
          key: "pipeline",
          name: "Pipeline",
          description: "Orchestrates analysis and validation.",
          provider: "openai",
          model: "parent-model",
          outputType: "json",
          outputSchema: {
            type: "object",
            properties: {
              passed: { type: "boolean" },
              validatedCount: { type: "number" },
              strategies: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    label: { type: "string" },
                    estimatedSavings: { type: "number" },
                  },
                  required: ["id", "label", "estimatedSavings"],
                },
              },
              note: { type: "string" },
            },
            required: ["passed", "validatedCount", "strategies", "note"],
            additionalProperties: false,
          },
          systemPrompt: "Coordinate analysis and validation.",
          actions: {
            validate_strategies: {
              name: "validate_strategies",
              description: "Validate extracted tax strategies.",
              execution: "local",
              sourceHash: "hash-validate",
              parameters: {
                type: "object",
                properties: {
                  strategies: {
                    type: "array",
                    items: { type: "object" },
                  },
                  mode: { type: "string" },
                },
                required: ["strategies", "mode"],
                additionalProperties: false,
              },
              source: `
                var __orchaActionModule = {
                  default: async (params, context) => {
                    globalThis.__orchaTestValidatorCapture = {
                      params,
                      sawStorage: typeof context.storage?.get === "function",
                    };
                    if (context.storage) {
                      await context.storage.set("validator_note", "verified-by-code");
                    }
                    return {
                      passed: true,
                      validatedCount: Array.isArray(params.strategies)
                        ? params.strategies.length
                        : 0,
                    };
                  },
                };
              `,
            },
          },
          skills: {},
          evaluations: {},
          mcpServers: {},
          subagents: {
            analyzer: {
              key: "analyzer",
              name: "Analyzer",
              description: "Generates detailed tax strategies.",
              provider: "openai",
              model: "child-model",
              outputType: "json",
              outputSchema: {
                type: "object",
                properties: {
                  clientId: { type: "string" },
                  strategies: { type: "array" },
                  summary: { type: "object" },
                },
                required: ["clientId", "strategies", "summary"],
              },
              systemPrompt: "Analyze documents.",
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

    const client = createOrcha(
      () => bundle,
      async (_provider, _config, request) => {
        if (request.model === "child-model") {
          return {
            responseId: "child_1",
            stopReason: "end_turn",
            content: [
              { type: "text", text: JSON.stringify(largeSubagentOutput) },
            ],
            toolCalls: [],
            output: largeSubagentOutput,
            usage,
          };
        }

        parentTurn += 1;
        if (parentTurn === 1) {
          // Verify developer tool schema & outputSchema natively accept inline { ref } via anyOf
          const validateTool = request.tools.find(
            (tool) => tool.name === "validate_strategies",
          );
          assert.ok(
            Array.isArray(validateTool.parameters.properties.strategies.anyOf),
            "Complex array field should accept inline { ref } via anyOf",
          );
          assert.deepEqual(
            validateTool.parameters.required,
            ["strategies", "mode"],
            "Required fields stay intact for strict JSON Schema compatibility",
          );
          assert.ok(
            Array.isArray(request.outputSchema.properties.strategies.anyOf),
            "outputSchema complex fields should accept inline { ref } via anyOf",
          );
          return {
            responseId: "parent_1",
            stopReason: "tool_use",
            content: [
              {
                type: "tool_call",
                callId: "call_sub_1",
                name: "run_agent",
                arguments: {
                  agent: "analyzer",
                  content: [{ type: "text", text: "Run full analysis." }],
                },
              },
            ],
            toolCalls: [
              {
                callId: "call_sub_1",
                name: "run_agent",
                arguments: {
                  agent: "analyzer",
                  content: [{ type: "text", text: "Run full analysis." }],
                },
              },
            ],
            usage,
          };
        }

        if (parentTurn === 2) {
          const toolMsg = request.messages.at(-1);
          assert.equal(toolMsg.role, "tool");
          const subResult = toolMsg.results[0].output;
          assert.equal(subResult.output._offloaded, true);
          capturedSubagentStorageKey = subResult.output._sessionRef;
          assert.equal(
            capturedSubagentStorageKey,
            "session://subagent:analyzer:1",
          );

          // Call validate_strategies using inline { ref } — zero JSON regeneration!
          return {
            responseId: "parent_2",
            stopReason: "tool_use",
            content: [
              {
                type: "tool_call",
                callId: "call_val_1",
                name: "validate_strategies",
                arguments: {
                  mode: "strict",
                  strategies: {
                    ref: `${capturedSubagentStorageKey}#/strategies`,
                  },
                },
              },
            ],
            toolCalls: [
              {
                callId: "call_val_1",
                name: "validate_strategies",
                arguments: {
                  mode: "strict",
                  strategies: {
                    ref: `${capturedSubagentStorageKey}#/strategies`,
                  },
                },
              },
            ],
            usage,
          };
        }

        if (parentTurn === 3) {
          // Test session_write with JSON content
          return {
            responseId: "parent_3",
            stopReason: "tool_use",
            content: [
              {
                type: "tool_call",
                callId: "call_write_1",
                name: "session_write",
                arguments: {
                  key: "final_meta",
                  content: JSON.stringify({ passed: true, validatedCount: 900 }),
                },
              },
            ],
            toolCalls: [
              {
                callId: "call_write_1",
                name: "session_write",
                arguments: {
                  key: "final_meta",
                  content: JSON.stringify({ passed: true, validatedCount: 900 }),
                },
              },
            ],
            usage,
          };
        }

        if (parentTurn === 4) {
          // Return normal structured JSON with inline { ref } (no special respond tool!)
          const finalJson = {
            passed: true,
            validatedCount: 900,
            strategies: {
              ref: `${capturedSubagentStorageKey}#/strategies`,
            },
            note: "verified-by-code",
          };
          return {
            responseId: "parent_4",
            stopReason: "end_turn",
            content: [{ type: "text", text: JSON.stringify(finalJson) }],
            toolCalls: [],
            output: finalJson,
            usage,
          };
        }

        throw new Error(`Unexpected parent turn ${parentTurn}`);
      },
      nodeRuntimePlatform,
    );

    client.init({
      root,
      providers: { openai: "test-key" },
      storage: { directory: ".orcha/sessions" },
      agents: { pipeline: "./pipeline" },
    });

    const result = await client.pipeline.run("Run the full tax pipeline.").result;
    assert.equal(result.status, "completed");
    const capture = globalThis.__orchaTestValidatorCapture;
    assert.equal(capture.sawStorage, true);
    assert.equal(capture.params.mode, "strict");
    assert.equal(capture.params.strategies.length, 900);
    assert.equal(capture.params.strategies[0].id, "STRAT-0");
    assert.equal("storage_refs" in capture.params, false);

    // Final output must be 100% hydrated with zero internal ref keys!
    assert.equal(result.output.passed, true);
    assert.equal(result.output.validatedCount, 900);
    assert.equal(result.output.note, "verified-by-code");
    assert.equal(result.output.strategies.length, 900);
    assert.equal(result.output.strategies[899].id, "STRAT-899");
    assert.equal("storage_refs" in result.output, false);

    // Persisted on disk under <storageDir>/<agentName>/storage/<sessionId>/
    assert.equal(
      existsSync(
        resolve(root, ".orcha/sessions/pipeline/storage", result.sessionId),
      ),
      true,
    );

    await client.close();
  } finally {
    delete globalThis.__orchaTestValidatorCapture;
    await rm(root, { recursive: true, force: true });
  }
});

test("invalid inline ref in tool call returns a recoverable tool error to the model", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-storage-recovery-"));
  const usage = {
    inputTokens: 5,
    outputTokens: 5,
    reasoningTokens: null,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  let turn = 0;

  try {
    const bundle = {
      schemaVersion: 1,
      actionRuntime: "native",
      agents: {
        worker: {
          key: "worker",
          name: "Worker",
          description: "Tests recovery.",
          provider: "openai",
          model: "test-model",
          outputType: "json",
          outputSchema: {
            type: "object",
            properties: {
              answer: { type: "number" },
            },
            required: ["answer"],
            additionalProperties: false,
          },
          systemPrompt: "Work cleanly.",
          actions: {
            echo: {
              name: "echo",
              description: "Echo input.",
              execution: "local",
              sourceHash: "h1",
              parameters: {
                type: "object",
                properties: { data: { type: "object" } },
                required: ["data"],
              },
              source: `
                var __orchaActionModule = {
                  default: async (params) => params,
                };
              `,
            },
          },
          skills: {},
          evaluations: {},
          mcpServers: {},
          subagents: {},
        },
      },
    };

    const client = createOrcha(
      () => bundle,
      async (_provider, _config, request) => {
        turn += 1;
        if (turn === 1) {
          // Intentionally call echo with missing session:// reference
          return {
            responseId: "r1",
            stopReason: "tool_use",
            content: [
              {
                type: "tool_call",
                callId: "c1",
                name: "echo",
                arguments: {
                  data: { ref: "session://missing_key#/value" },
                },
              },
            ],
            toolCalls: [
              {
                callId: "c1",
                name: "echo",
                arguments: {
                  data: { ref: "session://missing_key#/value" },
                },
              },
            ],
            usage,
          };
        }
        if (turn === 2) {
          const toolMessage = request.messages.at(-1);
          assert.equal(toolMessage.role, "tool");
          assert.equal(toolMessage.results[0].isError, true);
          assert.match(toolMessage.results[0].output.error, /was not found/);

          return {
            responseId: "r2",
            stopReason: "end_turn",
            content: [{ type: "text", text: JSON.stringify({ answer: 42 }) }],
            toolCalls: [],
            output: { answer: 42 },
            usage,
          };
        }
        throw new Error(`Unexpected turn ${turn}`);
      },
      nodeRuntimePlatform,
    );

    client.init({
      root,
      providers: { openai: "test-key" },
      agents: { worker: "./worker" },
    });

    const result = await client.worker.run("Go").result;
    assert.equal(result.status, "completed");
    assert.deepEqual(result.output, { answer: 42 });
    await client.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "NodeSqliteSessionDataStore isolates agents, supports CRUD + atomic patch + path resolution + clear",
  { skip: sqliteAvailable ? false : "better-sqlite3 is not installed" },
  async () => {
    const root = await mkdtemp(resolve(tmpdir(), "orchajs-sqlite-data-"));
    try {
      const alpha = new NodeSqliteSessionDataStore(
        ".orcha/sessions",
        root,
        "alpha",
      );
      const beta = new NodeSqliteSessionDataStore(
        ".orcha/sessions",
        root,
        "beta",
      );
      const sessionId = "ses_sqlite_001";

      const meta = await alpha.set(sessionId, "subagent:analyzer:ses_c1", {
        summary: { count: 2 },
        items: [{ id: "s1", amount: 100 }, { id: "s2", amount: 250 }],
      });
      assert.equal(meta.key, "subagent:analyzer:ses_c1");
      assert.equal(meta.kind, "object");
      assert.deepEqual(meta.topLevelKeys, ["summary", "items"]);

      // Agent namespace isolation
      assert.equal(await beta.get(sessionId, "subagent:analyzer:ses_c1"), undefined);
      assert.deepEqual(await beta.list(sessionId), []);

      // Atomic patch + path resolution
      await alpha.patch(sessionId, "subagent:analyzer:ses_c1", "summary.reviewed", true);
      const resolved = await alpha.resolvePath(
        sessionId,
        "subagent:analyzer:ses_c1.items[1].amount",
      );
      assert.equal(resolved.found, true);
      assert.equal(resolved.value, 250);

      // Fresh instance reads persisted SQLite row
      const reopened = new NodeSqliteSessionDataStore(
        ".orcha/sessions",
        root,
        "alpha",
      );
      const listed = await reopened.list(sessionId);
      assert.equal(listed.length, 1);
      assert.equal(listed[0].key, "subagent:analyzer:ses_c1");
      const persisted = await reopened.get(sessionId, "subagent:analyzer:ses_c1");
      assert.equal(persisted.summary.reviewed, true);

      // Delete & clear
      assert.equal(await reopened.delete(sessionId, "subagent:analyzer:ses_c1"), true);
      assert.equal(await reopened.delete(sessionId, "subagent:analyzer:ses_c1"), false);
      await reopened.set(sessionId, "temp_a", { ok: true });
      await reopened.set(sessionId, "temp_b", [1, 2, 3]);
      await reopened.clear(sessionId);
      assert.deepEqual(await reopened.list(sessionId), []);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("ReactNativeSessionDataStore supports CRUD, patch, metadata list index, path resolution, and clear", async () => {
  const alpha = new ReactNativeSessionDataStore("rnAlpha");
  const beta = new ReactNativeSessionDataStore("rnBeta");
  const sessionId = `ses_rn_${Date.now()}`;

  try {
    const meta = await alpha.set(sessionId, "analysis", {
      score: 91,
      rows: [{ code: "A" }, { code: "B" }],
    });
    assert.equal(meta.kind, "object");
    assert.deepEqual(meta.topLevelKeys, ["score", "rows"]);
    assert.equal(await beta.get(sessionId, "analysis"), undefined);

    await alpha.patch(sessionId, "analysis", "rows[1].verified", true);
    const resolved = await alpha.resolvePath(sessionId, "analysis.rows[1].verified");
    assert.equal(resolved.found, true);
    assert.equal(resolved.value, true);

    // Fresh instance reads from shared AsyncStorage fallback
    const reopened = new ReactNativeSessionDataStore("rnAlpha");
    const listed = await reopened.list(sessionId);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].key, "analysis");
    assert.deepEqual(await reopened.get(sessionId, "analysis"), {
      score: 91,
      rows: [{ code: "A" }, { code: "B", verified: true }],
    });

    assert.equal(await reopened.delete(sessionId, "analysis"), true);
    assert.equal(await reopened.delete(sessionId, "analysis"), false);
    assert.deepEqual(await reopened.list(sessionId), []);

    await reopened.set(sessionId, "k1", { a: 1 });
    await reopened.set(sessionId, "k2", [1, 2]);
    await reopened.clear(sessionId);
    assert.deepEqual(await reopened.list(sessionId), []);
  } finally {
    await alpha.clear(sessionId);
    await beta.clear(sessionId);
  }
});

test("BrowserIndexedDbSessionDataStore supports CRUD, patch, session index listing, path resolution, and clear", async () => {
  const previousIndexedDb = globalThis.indexedDB;
  const previousKeyRange = globalThis.IDBKeyRange;

  const databases = new Map();
  const makeRequest = (executor) => {
    const req = {};
    queueMicrotask(() => {
      try {
        req.result = executor();
        req.onsuccess?.();
      } catch (error) {
        req.error = error;
        req.onerror?.();
      }
    });
    return req;
  };

  globalThis.IDBKeyRange = {
    only(value) {
      return { value };
    },
  };
  globalThis.indexedDB = {
    open(name) {
      const req = {};
      queueMicrotask(() => {
        let state = databases.get(name);
        const needsUpgrade = !state;
        if (!state) {
          state = { stores: new Map() };
          databases.set(name, state);
        }
        const db = {
          objectStoreNames: {
            contains: (storeName) => state.stores.has(storeName),
          },
          createObjectStore(storeName) {
            const storeData = { records: new Map(), indexes: new Map() };
            state.stores.set(storeName, storeData);
            return {
              indexNames: {
                contains: (idx) => storeData.indexes.has(idx),
              },
              createIndex(idxName, keyPath) {
                storeData.indexes.set(idxName, keyPath);
              },
            };
          },
          transaction(storeName) {
            const storeData = state.stores.get(storeName);
            const tx = {};
            const scheduleComplete = () => {
              if (!tx._scheduled) {
                tx._scheduled = true;
                setTimeout(() => tx.oncomplete?.(), 0);
              }
            };
            tx.objectStore = () => ({
              get(key) {
                scheduleComplete();
                return makeRequest(() => storeData.records.get(key));
              },
              getKey(key) {
                scheduleComplete();
                return makeRequest(() => (storeData.records.has(key) ? key : undefined));
              },
              put(record) {
                scheduleComplete();
                storeData.records.set(record.id, structuredClone(record));
                return makeRequest(() => record.id);
              },
              delete(key) {
                scheduleComplete();
                storeData.records.delete(key);
                return makeRequest(() => undefined);
              },
              index(idxName) {
                const keyPath = storeData.indexes.get(idxName);
                const matches = (record, range) =>
                  Array.isArray(keyPath) &&
                  keyPath.every((field, i) => record[field] === range.value[i]);
                return {
                  getAll(range) {
                    scheduleComplete();
                    return makeRequest(() =>
                      [...storeData.records.values()]
                        .filter((r) => matches(r, range))
                        .map((r) => structuredClone(r)),
                    );
                  },
                  getAllKeys(range) {
                    scheduleComplete();
                    return makeRequest(() =>
                      [...storeData.records.values()]
                        .filter((r) => matches(r, range))
                        .map((r) => r.id),
                    );
                  },
                };
              },
            });
            return tx;
          },
        };
        req.result = db;
        if (needsUpgrade) {
          req.onupgradeneeded?.();
        }
        req.onsuccess?.();
      });
      return req;
    },
  };

  try {
    const dbName = `orcha-test-db-${Date.now()}`;
    const alpha = new BrowserIndexedDbSessionDataStore("webAlpha", dbName);
    const beta = new BrowserIndexedDbSessionDataStore("webBeta", dbName);
    const sessionId = "ses_idb_001";

    const meta = await alpha.set(sessionId, "payload", {
      ok: true,
      nested: { list: [10, 20, 30] },
    });
    assert.equal(meta.kind, "object");
    assert.equal(await beta.get(sessionId, "payload"), undefined);

    await alpha.patch(sessionId, "payload", "nested.list[2]", 99);
    const resolved = await alpha.resolvePath(sessionId, "payload.nested.list[2]");
    assert.equal(resolved.found, true);
    assert.equal(resolved.value, 99);

    const reopened = new BrowserIndexedDbSessionDataStore("webAlpha", dbName);
    const listed = await reopened.list(sessionId);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].key, "payload");

    assert.equal(await reopened.delete(sessionId, "payload"), true);
    assert.equal(await reopened.delete(sessionId, "payload"), false);

    await reopened.set(sessionId, "x", { v: 1 });
    await reopened.set(sessionId, "y", { v: 2 });
    await reopened.clear(sessionId);
    assert.deepEqual(await reopened.list(sessionId), []);
  } finally {
    if (previousIndexedDb === undefined) {
      delete globalThis.indexedDB;
    } else {
      globalThis.indexedDB = previousIndexedDb;
    }
    if (previousKeyRange === undefined) {
      delete globalThis.IDBKeyRange;
    } else {
      globalThis.IDBKeyRange = previousKeyRange;
    }
  }
});

test("NodeFileSessionDataStore handles Windows-reserved names, colon sessionIds, and long keys safely across platforms", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-xplat-data-"));
  try {
    const store = new NodeFileSessionDataStore(".orcha/sessions", root, "CON");
    const colonSessionId = "ses:win:2026:01";
    const longKey = `subagent:very_long_tax_strategy_analyzer_worker:${"a".repeat(90)}`;

    await store.set(colonSessionId, "NUL", { reservedNameSafe: true });
    await store.set(colonSessionId, longKey, { items: [1, 2, 3] });

    const reopened = new NodeFileSessionDataStore(".orcha/sessions", root, "CON");
    assert.deepEqual(await reopened.get(colonSessionId, "NUL"), {
      reservedNameSafe: true,
    });
    assert.deepEqual(await reopened.get(colonSessionId, longKey), {
      items: [1, 2, 3],
    });
    const entries = await reopened.list(colonSessionId);
    assert.equal(entries.length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("final JSON output ref self-heals on invalid ref, preserves business ref objects, and replays compact llmContent on resume", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-storage-audit-"));
  const usage = {
    inputTokens: 10,
    outputTokens: 10,
    reasoningTokens: null,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  const largeItems = Array.from({ length: 850 }, (_, i) => ({
    id: `ROW-${i}`,
    notes: "x".repeat(80),
  }));
  let turn = 0;
  let capturedResumeMessages = null;

  try {
    const bundle = {
      schemaVersion: 1,
      actionRuntime: "native",
      agents: {
        reporter: {
          key: "reporter",
          name: "Reporter",
          description: "Tests final ref retry, business refs, and compact resume.",
          provider: "openai",
          model: "test-model",
          outputType: "json",
          outputSchema: {
            type: "object",
            properties: {
              invoice: {
                type: "object",
                properties: { ref: { type: "string" } },
                required: ["ref"],
                additionalProperties: false,
              },
              sections: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    rows: { type: "array", items: { type: "object" } },
                  },
                  required: ["rows"],
                  additionalProperties: false,
                },
              },
            },
            required: ["invoice", "sections"],
            additionalProperties: false,
          },
          systemPrompt: "Return JSON.",
          actions: {
            fetch_rows: {
              name: "fetch_rows",
              description: "Fetch large rows.",
              execution: "local",
              sourceHash: "h-fetch-rows",
              parameters: {
                type: "object",
                properties: {},
                additionalProperties: false,
              },
              source: `
                var __orchaActionModule = {
                  default: async () => (${JSON.stringify({ rows: largeItems })}),
                };
              `,
            },
          },
          skills: {},
          evaluations: {},
          mcpServers: {},
          subagents: {},
        },
      },
    };

    const client = createOrcha(
      () => bundle,
      async (_provider, _config, request) => {
        turn += 1;
        if (turn === 1) {
          // Verify nested array items complex property gets anyOf { ref }
          const sectionRowsSchema =
            request.outputSchema.properties.sections.anyOf[0].items.properties
              .rows;
          assert.ok(
            Array.isArray(sectionRowsSchema.anyOf),
            "Nested array item properties should accept inline { ref } via anyOf",
          );
          return {
            responseId: "r1",
            stopReason: "tool_use",
            content: [
              {
                type: "tool_call",
                callId: "c1",
                name: "fetch_rows",
                arguments: {},
              },
            ],
            toolCalls: [{ callId: "c1", name: "fetch_rows", arguments: {} }],
            usage,
          };
        }

        if (turn === 2) {
          // Intentionally emit a broken final ref to test 1-turn self-healing recovery
          const broken = {
            invoice: { ref: "INV-2026-01" },
            sections: [{ rows: { ref: "session://action:fetch_rows:99#/rows" } }],
          };
          return {
            responseId: "r2",
            stopReason: "end_turn",
            content: [{ type: "text", text: JSON.stringify(broken) }],
            toolCalls: [],
            output: broken,
            usage,
          };
        }

        if (turn === 3) {
          // Confirm corrective feedback was sent back to the model
          const lastUser = request.messages.at(-1);
          assert.equal(lastUser.role, "user");
          assert.match(String(lastUser.content), /action:fetch_rows:1/);

          const fixed = {
            invoice: { ref: "INV-2026-01" },
            sections: [{ rows: { ref: "session://action:fetch_rows:1#/rows" } }],
          };
          return {
            responseId: "r3",
            stopReason: "end_turn",
            content: [{ type: "text", text: JSON.stringify(fixed) }],
            toolCalls: [],
            output: fixed,
            usage,
          };
        }

        if (turn === 4) {
          // Run 2 (resume): capture replayed messages and verify Run 1 assistant message is compact
          capturedResumeMessages = request.messages;
          const reused = {
            invoice: { ref: "INV-2026-02" },
            sections: [{ rows: { ref: "session://run:1:output#/sections/0/rows" } }],
          };
          return {
            responseId: "r4",
            stopReason: "end_turn",
            content: [{ type: "text", text: JSON.stringify(reused) }],
            toolCalls: [],
            output: reused,
            usage,
          };
        }

        throw new Error(`Unexpected turn ${turn}`);
      },
      nodeRuntimePlatform,
    );

    client.init({
      root,
      providers: { openai: "test-key" },
      storage: { directory: ".orcha/sessions" },
      agents: { reporter: "./reporter" },
    });

    const run1 = await client.reporter.run("Generate report.").result;
    assert.equal(run1.status, "completed");
    assert.deepEqual(run1.output.invoice, { ref: "INV-2026-01" });
    assert.equal(run1.output.sections[0].rows.length, 850);

    const run2 = await client.reporter.resume(run1.sessionId, "Update invoice ref.").result;
    assert.equal(run2.status, "completed");
    assert.deepEqual(run2.output.invoice, { ref: "INV-2026-02" });
    assert.equal(run2.output.sections[0].rows.length, 850);

    // Ensure Run 1's replayed assistant message in Run 2 stayed compact (< 2 KB instead of ~85 KB)
    const assistantMessages = capturedResumeMessages.filter((m) => m.role === "assistant");
    const lastRun1Assistant = assistantMessages.at(-1);
    const replayedBytes = Buffer.byteLength(JSON.stringify(lastRun1Assistant), "utf8");
    assert.ok(
      replayedBytes < 2048,
      `Expected compact replayed assistant message (<2 KB), got ${replayedBytes} bytes`,
    );

    await client.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CloudSessionDataStore syncs mutations to Amarsia Cloud and hydrates cold sessions", async () => {
  const { CloudSessionDataStore } = await import("../dist/storage/cloud.js");
  const remoteEntries = new Map();
  let syncCalls = 0;
  let fetchCalls = 0;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.pathname.endsWith("/data") && method === "POST") {
      syncCalls += 1;
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.clear) {
        remoteEntries.clear();
      }
      for (const item of body.entries ?? []) {
        if (item.deleted) {
          remoteEntries.delete(item.key);
        } else {
          remoteEntries.set(item.key, {
            key: item.key,
            kind: Array.isArray(item.value) ? "array" : typeof item.value,
            size_bytes: JSON.stringify(item.value).length,
            value: item.value,
            updated_at: new Date().toISOString(),
          });
        }
      }
      return new Response(
        JSON.stringify({
          updated_count: (body.entries ?? []).filter((e) => !e.deleted).length,
          deleted_count: (body.entries ?? []).filter((e) => e.deleted).length,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.pathname.endsWith("/data") && method === "GET") {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({ entries: [...remoteEntries.values()] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const writerStore = new CloudSessionDataStore({
      local: new MemorySessionDataStore(),
      key: "amarsia_test_key",
      endpoint: "http://localhost:8000",
      agentName: "dataPipelineBot",
    });

    await writerStore.set("sess-cloud-1", "action:fetch_large_ledger:1", {
      records: [{ id: "REC-1", amount: 500 }],
    });
    await writerStore.set("sess-cloud-1", "temp:scratch", { draft: true });
    await writerStore.delete("sess-cloud-1", "temp:scratch");
    await writerStore.flushCloudStorage({ timeoutMs: 2_000 });

    assert.equal(writerStore.cloudStoragePendingCount, 0);
    assert.ok(syncCalls >= 1);
    assert.equal(remoteEntries.size, 1);

    // Cold machine with empty local MemorySessionDataStore should hydrate transparently from remote
    const readerStore = new CloudSessionDataStore({
      local: new MemorySessionDataStore(),
      key: "amarsia_test_key",
      endpoint: "http://localhost:8000",
      agentName: "dataPipelineBot",
    });

    const resolved = await readerStore.resolvePath(
      "sess-cloud-1",
      "action:fetch_large_ledger:1#/records/0/id",
    );
    assert.equal(resolved.found, true);
    assert.equal(resolved.value, "REC-1");
    assert.equal(fetchCalls, 1);

    await writerStore.closeCloudStorage();
    await readerStore.closeCloudStorage();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("leaf delegated subagents stay tool-less, parallel subagents isolate storage keys, and leaked _sessionRef is stripped", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-storage-isolation-"));
  const usage = {
    inputTokens: 10,
    outputTokens: 10,
    reasoningTokens: null,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };

  // ~4 KB Tier-2 medium payload (between 2 KB and 64 KB)
  const mediumDoc = {
    documentType: "profit_loss",
    fields: Object.fromEntries(
      Array.from({ length: 120 }, (_, i) => [`line_item_${i}`, i * 100]),
    ),
  };

  let leafRequestCaptured = null;
  let strictValidatorCaptured = null;
  let parentTurn = 0;
  let workerCallCount = 0;

  try {
    const bundle = {
      schemaVersion: 1,
      actionRuntime: "native",
      agents: {
        orchestrator: {
          key: "orchestrator",
          name: "Orchestrator",
          description: "Coordinates workers, leaf analyst, and strict validator.",
          provider: "openai",
          model: "orch-model",
          outputType: "json",
          outputSchema: {
            type: "object",
            properties: {
              ok: { type: "boolean" },
              doc: {
                type: "object",
                properties: {
                  documentType: { type: "string" },
                  fields: { type: "object" },
                },
                required: ["documentType", "fields"],
                additionalProperties: false,
              },
              workerResults: { type: "array", items: { type: "string" } },
              leafSummary: { type: "string" },
            },
            required: ["ok", "doc", "workerResults", "leafSummary"],
            additionalProperties: false,
          },
          systemPrompt: "Coordinate pipeline.",
          actions: {
            fetch_doc: {
              name: "fetch_doc",
              description: "Fetch medium document.",
              execution: "local",
              sourceHash: "h-fetch-doc",
              parameters: { type: "object", properties: {}, additionalProperties: false },
              source: `
                var __orchaActionModule = {
                  default: async () => (${JSON.stringify(mediumDoc)}),
                };
              `,
            },
            validate_strict_doc: {
              name: "validate_strict_doc",
              description: "Validate strict document shape.",
              execution: "local",
              sourceHash: "h-strict-doc",
              parameters: {
                type: "object",
                properties: {
                  doc: {
                    type: "object",
                    properties: {
                      documentType: { type: "string" },
                      fields: { type: "object" },
                    },
                    required: ["documentType", "fields"],
                    additionalProperties: false,
                  },
                },
                required: ["doc"],
                additionalProperties: false,
              },
              source: `
                var __orchaActionModule = {
                  default: async (params) => {
                    globalThis.__orchaStrictValidatorCapture = params;
                    return { valid: true, hasSessionRef: "_sessionRef" in params.doc };
                  },
                };
              `,
            },
          },
          skills: {},
          evaluations: {},
          mcpServers: {},
          subagents: {
            leafAnalyst: {
              key: "leafAnalyst",
              name: "Leaf Analyst",
              description: "Pure JSON analysis subagent with zero tools.",
              provider: "openai",
              model: "leaf-model",
              outputType: "json",
              outputSchema: {
                type: "object",
                properties: {
                  summary: { type: "string" },
                  metrics: { type: "object" },
                },
                required: ["summary", "metrics"],
                additionalProperties: false,
              },
              systemPrompt: "Analyze the input and return JSON.",
              actions: {},
              skills: {},
              evaluations: {},
              mcpServers: {},
              subagents: {},
            },
            parallelWorker: {
              key: "parallelWorker",
              name: "Parallel Worker",
              description: "Worker subagent with its own action and workspace.",
              provider: "openai",
              model: "worker-model",
              outputType: "json",
              outputSchema: {
                type: "object",
                properties: {
                  tag: { type: "string" },
                  parentSeen: { type: "boolean" },
                },
                required: ["tag", "parentSeen"],
                additionalProperties: false,
              },
              systemPrompt: "Fetch item and save working note.",
              actions: {
                fetch_item: {
                  name: "fetch_item",
                  description: "Fetch worker-specific Tier-2 payload.",
                  execution: "local",
                  sourceHash: "h-fetch-item",
                  parameters: {
                    type: "object",
                    properties: { tag: { type: "string" } },
                    required: ["tag"],
                    additionalProperties: false,
                  },
                  source: `
                    var __orchaActionModule = {
                      default: async (params, ctx) => {
                        const parentDoc = await ctx.storage?.get("action:fetch_doc:1");
                        const payload = {
                          tag: params.tag,
                          parentSeen: Boolean(parentDoc && parentDoc.documentType === "profit_loss"),
                          padding: "x".repeat(2600),
                        };
                        return payload;
                      },
                    };
                  `,
                },
              },
              skills: {},
              evaluations: {},
              mcpServers: {},
              subagents: {},
            },
          },
        },
      },
    };

    globalThis.__orchaStrictValidatorCapture = undefined;

    const client = createOrcha(
      () => bundle,
      async (_provider, _config, request) => {
        if (request.model === "leaf-model") {
          leafRequestCaptured = request;
          return {
            responseId: "leaf_1",
            stopReason: "end_turn",
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  summary: "Analyzed cleanly in one turn",
                  metrics: { lineItems: 120 },
                }),
              },
            ],
            toolCalls: [],
            output: {
              summary: "Analyzed cleanly in one turn",
              metrics: { lineItems: 120 },
            },
            usage,
          };
        }

        if (request.model === "worker-model") {
          // Ensure worker does NOT see parent's stored keys in its system prompt
          assert.equal(
            request.systemPrompt.includes("action:fetch_doc:1"),
            false,
            "Child subagent prompt must not expose parent storage keys",
          );
          const firstUser = String(
            typeof request.messages[0].content === "string"
              ? request.messages[0].content
              : request.messages[0].content.map((p) => p.text ?? "").join(""),
          );
          const tag = firstUser.includes("ALPHA") ? "ALPHA" : "BETA";
          if (request.messages.length === 1) {
            workerCallCount += 1;
            return {
              responseId: `worker_call_${workerCallCount}`,
              stopReason: "tool_use",
              content: [
                {
                  type: "tool_call",
                  callId: `w_fetch_${tag}`,
                  name: "fetch_item",
                  arguments: { tag },
                },
              ],
              toolCalls: [
                {
                  callId: `w_fetch_${tag}`,
                  name: "fetch_item",
                  arguments: { tag },
                },
              ],
              usage,
            };
          }
          if (request.messages.length === 3) {
            // Both parallel workers write to the SAME key name "working_doc"
            return {
              responseId: `worker_write_${tag}`,
              stopReason: "tool_use",
              content: [
                {
                  type: "tool_call",
                  callId: `w_write_${tag}`,
                  name: "session_write",
                  arguments: {
                    key: "working_doc",
                    content: JSON.stringify({ tag }),
                  },
                },
              ],
              toolCalls: [
                {
                  callId: `w_write_${tag}`,
                  name: "session_write",
                  arguments: {
                    key: "working_doc",
                    content: JSON.stringify({ tag }),
                  },
                },
              ],
              usage,
            };
          }
          // Read back from own isolated action:fetch_item:1 — must match THIS worker's tag!
          const actionResultMsg = request.messages[2];
          const actionOut = actionResultMsg.results[0].output;
          assert.equal(actionOut.tag, tag);
          return {
            responseId: `worker_done_${tag}`,
            stopReason: "end_turn",
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  tag: { ref: "session://working_doc#/tag" },
                  parentSeen: actionOut.parentSeen,
                }),
              },
            ],
            toolCalls: [],
            output: {
              tag: { ref: "session://working_doc#/tag" },
              parentSeen: actionOut.parentSeen,
            },
            usage,
          };
        }

        parentTurn += 1;
        if (parentTurn === 1) {
          return {
            responseId: "p1",
            stopReason: "tool_use",
            content: [
              {
                type: "tool_call",
                callId: "c_fetch",
                name: "fetch_doc",
                arguments: {},
              },
            ],
            toolCalls: [{ callId: "c_fetch", name: "fetch_doc", arguments: {} }],
            usage,
          };
        }

        if (parentTurn === 2) {
          const toolMsg = request.messages.at(-1);
          const fetchedWithRef = toolMsg.results[0].output;
          assert.equal(fetchedWithRef._sessionRef, "session://action:fetch_doc:1");

          // Call leafAnalyst with hydrated Tier-2 json ref, TWO parallel workers,
          // AND strict validator passing an inline copy that still carries `_sessionRef`!
          return {
            responseId: "p2",
            stopReason: "tool_use",
            content: [
              {
                type: "tool_call",
                callId: "c_leaf",
                name: "run_agent",
                arguments: {
                  agent: "leafAnalyst",
                  content: [
                    { type: "text", text: "Analyze this document:" },
                    { type: "json", data: { ref: "session://action:fetch_doc:1" } },
                  ],
                },
              },
              {
                type: "tool_call",
                callId: "c_w1",
                name: "run_agent",
                arguments: {
                  agent: "parallelWorker",
                  content: [{ type: "text", text: "Process ALPHA" }],
                },
              },
              {
                type: "tool_call",
                callId: "c_w2",
                name: "run_agent",
                arguments: {
                  agent: "parallelWorker",
                  content: [{ type: "text", text: "Process BETA" }],
                },
              },
              {
                type: "tool_call",
                callId: "c_strict",
                name: "validate_strict_doc",
                arguments: {
                  doc: fetchedWithRef,
                },
              },
            ],
            toolCalls: [
              {
                callId: "c_leaf",
                name: "run_agent",
                arguments: {
                  agent: "leafAnalyst",
                  content: [
                    { type: "text", text: "Analyze this document:" },
                    { type: "json", data: { ref: "session://action:fetch_doc:1" } },
                  ],
                },
              },
              {
                callId: "c_w1",
                name: "run_agent",
                arguments: {
                  agent: "parallelWorker",
                  content: [{ type: "text", text: "Process ALPHA" }],
                },
              },
              {
                callId: "c_w2",
                name: "run_agent",
                arguments: {
                  agent: "parallelWorker",
                  content: [{ type: "text", text: "Process BETA" }],
                },
              },
              {
                callId: "c_strict",
                name: "validate_strict_doc",
                arguments: {
                  doc: fetchedWithRef,
                },
              },
            ],
            usage,
          };
        }

        if (parentTurn === 3) {
          const toolMsg = request.messages.at(-1);
          const strictRes = toolMsg.results.find((r) => r.callId === "c_strict");
          assert.equal(strictRes.isError, undefined);
          assert.deepEqual(strictRes.output, { valid: true, hasSessionRef: false });

          const w1Res = toolMsg.results.find((r) => r.callId === "c_w1").output.output;
          const w2Res = toolMsg.results.find((r) => r.callId === "c_w2").output.output;
          assert.equal(w1Res.tag, "ALPHA");
          assert.equal(w2Res.tag, "BETA");
          assert.equal(w1Res.parentSeen, true);
          assert.equal(w2Res.parentSeen, true);

          // Final output also intentionally includes a copied `_sessionRef` to verify stripping!
          const finalJson = {
            ok: true,
            doc: {
              _sessionRef: "session://action:fetch_doc:1",
              documentType: "profit_loss",
              fields: { ref: "session://action:fetch_doc:1#/fields" },
            },
            workerResults: [w1Res.tag, w2Res.tag],
            leafSummary: "Analyzed cleanly in one turn",
          };
          return {
            responseId: "p3",
            stopReason: "end_turn",
            content: [{ type: "text", text: JSON.stringify(finalJson) }],
            toolCalls: [],
            output: finalJson,
            usage,
          };
        }

        throw new Error(`Unexpected parent turn ${parentTurn}`);
      },
      nodeRuntimePlatform,
    );

    client.init({
      root,
      providers: { openai: "test-key" },
      storage: { directory: ".orcha/sessions" },
      agents: { orchestrator: "./orchestrator" },
    });

    const result = await client.orchestrator.run("Execute isolated pipeline.").result;
    assert.equal(result.status, "completed");

    // 1. Leaf subagent received ZERO workspace tools, ZERO workspace prompt, and unmodified outputSchema
    assert.ok(leafRequestCaptured, "Leaf subagent should have been called");
    assert.deepEqual(
      leafRequestCaptured.tools,
      [],
      "Tool-less leaf subagent must not receive session workspace tools",
    );
    assert.equal(
      leafRequestCaptured.systemPrompt.includes("## Session workspace"),
      false,
      "Tool-less leaf subagent must not receive parent workspace prompt",
    );
    assert.equal(
      Array.isArray(leafRequestCaptured.outputSchema.properties.metrics.anyOf),
      false,
      "Tool-less leaf subagent outputSchema must stay unwrapped",
    );

    // 2. Strict validator received clean doc without `_sessionRef`
    strictValidatorCaptured = globalThis.__orchaStrictValidatorCapture;
    assert.equal("_sessionRef" in strictValidatorCaptured.doc, false);
    assert.equal(strictValidatorCaptured.doc.documentType, "profit_loss");

    // 3. Final output has clean hydrated doc without `_sessionRef` and distinct parallel worker tags
    assert.equal("_sessionRef" in result.output.doc, false);
    assert.equal(result.output.doc.fields.line_item_119, 11900);
    assert.deepEqual(result.output.workerResults, ["ALPHA", "BETA"]);

    await client.close();
  } finally {
    delete globalThis.__orchaStrictValidatorCapture;
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps orchestrator systemPrompt static across turns, emits sessionWorkspaceIndex, auto-refs sub-2KB subagents, and hydrates object session_write", async () => {
  // 1. Subagent outputs between 256B and 2KB get _sessionRef automatically while staying inline
  const store = new MemorySessionDataStore();
  const handle = createSessionDataHandle(store, "ses_subagent_small_ref");
  const subagentPayload = {
    documentType: "profit_loss",
    taxYear: 2023,
    fields: {
      total_revenue: 2150000,
      gross_profit: 2150000,
      officer_compensation: 405000,
      salaries_wages_staff: 718000,
      employee_benefits: 52000,
      payroll_taxes_employer: 70000,
      rent_expense: 96000,
      software_subscriptions: 38000,
      professional_fees: 52000,
      advertising_marketing: 28000,
    },
  };
  const payloadBytes = Buffer.byteLength(JSON.stringify(subagentPayload), "utf8");
  assert.ok(payloadBytes >= SESSION_DATA_SUBAGENT_INLINE_STORE_BYTES);
  assert.ok(payloadBytes < SESSION_DATA_INLINE_STORE_BYTES);

  const tiered = await applyTieredPayloadStorage(
    "subagent:documentParser:1",
    subagentPayload,
    handle,
    { minStoreBytes: SESSION_DATA_SUBAGENT_INLINE_STORE_BYTES },
  );
  assert.equal(tiered.stored, true);
  assert.equal(tiered.offloaded, false);
  assert.equal(tiered.llmPayload._sessionRef, "session://subagent:documentParser:1");
  assert.equal(tiered.llmPayload.fields.total_revenue, 2150000);

  // 2. session_write accepts a structured object containing { ref } and hydrates it
  const writeResult = await executeSessionStorageTool(
    "session_write",
    {
      key: "parsed_documents",
      content: {
        profit_loss: { ref: "session://subagent:documentParser:1" },
      },
    },
    handle,
  );
  assert.equal(writeResult.isError, undefined);
  assert.equal(writeResult.output.saved, true);
  const combined = await handle.get("parsed_documents");
  assert.equal(combined.profit_loss.fields.total_revenue, 2150000);

  // 3. Multi-turn orchestrator keeps systemPrompt byte-identical while updating sessionWorkspaceIndex
  const root = await mkdtemp(resolve(tmpdir(), "orcha-static-sysprompt-"));
  try {
    const orchestratorSystemPrompts = [];
    const orchestratorWorkspaceIndices = [];
    let parentTurn = 0;

    const client = createOrcha(
      () => ({
        agents: {
          orchestrator: {
            key: "orchestrator",
            name: "Orchestrator",
            provider: "openai",
            model: "gpt-4.1",
            systemPrompt: "Coordinate documentParser and summarize.",
            outputType: "text",
            actions: {},
            subagents: {
              documentParser: {
                key: "documentParser",
                name: "Document Parser",
                provider: "openai",
                model: "gpt-4.1",
                systemPrompt: "Parse document to JSON.",
                outputType: "json",
                outputSchema: {
                  type: "object",
                  properties: {
                    documentType: { type: "string" },
                    taxYear: { type: "number" },
                    fields: { type: "object" },
                  },
                  required: ["documentType", "taxYear", "fields"],
                },
                actions: {},
              },
            },
          },
        },
      }),
      async (_providerName, _providerConfig, request) => {
        const usage = {
          inputTokens: 10,
          outputTokens: 10,
          reasoningTokens: null,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        };
        if (request.systemPrompt.includes("Parse document to JSON.")) {
          return {
            responseId: "child_1",
            stopReason: "end_turn",
            content: [{ type: "text", text: JSON.stringify(subagentPayload) }],
            toolCalls: [],
            output: subagentPayload,
            usage,
          };
        }

        parentTurn += 1;
        orchestratorSystemPrompts.push(request.systemPrompt);
        orchestratorWorkspaceIndices.push(request.sessionWorkspaceIndex);

        if (parentTurn === 1) {
          return {
            responseId: "parent_1",
            stopReason: "tool_use",
            content: [
              {
                type: "tool_call",
                callId: "call_parse_1",
                name: "run_agent",
                arguments: {
                  agent: "documentParser",
                  content: [{ type: "text", text: "Parse P&L." }],
                },
              },
            ],
            toolCalls: [
              {
                callId: "call_parse_1",
                name: "run_agent",
                arguments: {
                  agent: "documentParser",
                  content: [{ type: "text", text: "Parse P&L." }],
                },
              },
            ],
            usage,
          };
        }

        return {
          responseId: "parent_2",
          stopReason: "end_turn",
          content: [{ type: "text", text: "All parsed." }],
          toolCalls: [],
          output: "All parsed.",
          usage,
        };
      },
      nodeRuntimePlatform,
    );

    client.init({
      root,
      providers: { openai: "test-key" },
    });

    const run = await client.orchestrator.run("Start.").result;
    assert.equal(run.status, "completed");
    assert.equal(orchestratorSystemPrompts.length, 2);
    assert.equal(
      orchestratorSystemPrompts[0],
      orchestratorSystemPrompts[1],
      "Orchestrator systemPrompt must stay byte-identical across turns to preserve prompt caching",
    );
    assert.equal(orchestratorWorkspaceIndices[0], undefined);
    assert.match(
      orchestratorWorkspaceIndices[1] ?? "",
      /session:\/\/subagent:documentParser:1/,
      "Second turn must carry explicit sessionWorkspaceIndex listing the sub-2KB subagent output",
    );

    await client.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
