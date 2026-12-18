import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compileRegistry } from "../dist/compiler/compile.js";
import { createOrcha } from "../dist/runtime/create-orcha.js";
import { nodeRuntimePlatform } from "../dist/runtime/platform-node.js";

const usage = {
  inputTokens: 1, outputTokens: 1, reasoningTokens: null,
  cacheReadTokens: 0, cacheWriteTokens: 0,
};
const approval = {
  name: "approve",
  directoryName: "approve",
  description: "Ask for approval.",
  execution: "client",
  parameters: { type: "object", properties: {}, additionalProperties: false },
};

function tools(...calls) {
  const toolCalls = calls.map(([callId, name, args]) => ({
    type: "tool_call", callId, name, arguments: args ?? {},
  }));
  return { stopReason: "tool_call", toolCalls, content: toolCalls, usage };
}

function answer(output) {
  return { stopReason: "end_turn", output, content: [{ type: "text", text: output }], toolCalls: [], usage };
}

async function fixture(t, runLimits, generate) {
  const root = await mkdtemp(join(tmpdir(), "orcha-run-limits-"));
  const requests = [];
  const client = createOrcha(() => ({
    schemaVersion: 1,
    agents: {
      assistant: {
        key: "assistant", name: "Assistant", provider: "openai", model: "test",
        systemPrompt: "Answer briefly.", outputType: "text", runLimits,
        actions: { approve: approval }, skills: {}, evaluations: {}, mcpServers: {}, subagents: {},
      },
    },
  }), async (_provider, _config, request) => {
    requests.push(request);
    return generate(request, requests.length);
  }, nodeRuntimePlatform);
  t.after(async () => {
    await client.close();
    await rm(root, { force: true, recursive: true });
  });
  client.init({
    root, providers: { openai: "test-key" }, agents: { assistant: "./assistant" },
  });
  return { agent: client.assistant, requests };
}

test("storage-only rounds leave the action budget intact and a client resume preserves both budgets", async (t) => {
  const { agent, requests } = await fixture(t, { maxActionRounds: 1, maxTurns: 25 }, (request, turn) => {
    if (turn <= 22) return tools([`list-${turn}`, "session_list"]);
    if (turn === 23) return tools(["approve-once", "approve"], ["list-mixed", "session_list"]);
    if (turn === 24) {
      return tools(["approve-denied", "approve"], ["still-list", "session_list"]);
    }
    return answer("Done.");
  });

  const waiting = await agent.run({ content: "Go.", clientCapabilities: ["approve"] }).result;
  assert.equal(waiting.status, "waiting_for_client_action");
  assert.equal(requests.length, 23);
  const completed = await agent.resume(waiting.sessionId, {
    toolResults: [{ callId: "approve-once", output: { approved: true } }],
  }).result;
  assert.equal(completed.status, "completed");
  assert.equal(completed.output, "Done.");
  assert.ok(requests[23].tools.some((tool) => tool.name === "session_list"));
  assert.ok(!requests[23].tools.some((tool) => tool.name === "approve"));
  assert.match(requests[23].systemPrompt, /used all 1 action rounds/);
  const [denied, list] = requests[24].messages.at(-1).results;
  assert.equal(denied.output.code, "action_round_limit");
  assert.ok(Array.isArray(list.output.entries));
  assert.deepEqual(requests[24].tools, []);
  assert.match(requests[24].systemPrompt, /final model turn/);
  assert.equal(requests.length, 25);
});

test("a fresh run resets limits, but the final turn never executes tools", async (t) => {
  const { agent, requests } = await fixture(t, { maxActionRounds: 0, maxTurns: 2 }, (_request, turn) =>
    turn <= 2
      ? tools([`write-${turn}`, "session_write", { key: `entry-${turn}`, content: [turn] }])
      : answer("New run."),
  );
  const unsuccessful = await agent.run({ content: "Go.", clientCapabilities: ["approve"] }).result;
  assert.equal(unsuccessful.status, "failed");
  assert.equal(unsuccessful.error.details.reason, "model_turn_limit");
  assert.equal(requests.length, 2);
  assert.ok(requests[0].tools.every((tool) => tool.name.startsWith("session_")));
  assert.deepEqual(requests[1].tools, []);
  const next = await agent.resume(unsuccessful.sessionId, "Try again.").result;
  assert.equal(next.status, "completed");
  assert.ok(requests[2].tools.length > 0);
});

test("identical reads reuse visible data, while changed data and missing paths get new responses", async (t) => {
  const { agent, requests } = await fixture(t, {}, (_request, turn) => {
    const read = { key: "rows", pointer: "/items", offset: 0, limit: 1 };
    switch (turn) {
      case 1: return tools(["write", "session_write", { key: "rows", content: { items: [1, 2] } }]);
      case 2: return tools(["read", "session_read", read], ["same-batch", "session_read", read]);
      case 3: return tools(["repeat", "session_read", read]);
      case 4: return tools(
        ["replace", "session_write", { key: "rows", content: { items: [3, 4] } }],
        ["updated", "session_read", read],
        ["next-page", "session_read", { ...read, offset: 1 }],
        ["missing", "session_read", { ...read, pointer: "/missing" }],
        ["invalid", "session_read", { ...read, limit: 0 }],
      );
      default: return answer("Done.");
    }
  });
  assert.equal((await agent.run({ content: "Go.", clientCapabilities: ["approve"] }).result).status, "completed");
  const [read, sameBatch] = requests[2].messages.at(-1).results;
  assert.deepEqual(read.output.value, [1]);
  assert.equal(read.output.nextOffset, 1);
  assert.equal(sameBatch.output.previousCallId, "read");
  assert.equal(sameBatch.output.value, undefined);
  assert.equal(requests[3].messages.at(-1).results[0].output.previousCallId, "read");
  const [, updated, nextPage, missing, invalid] = requests[4].messages.at(-1).results;
  assert.deepEqual(updated.output.value, [3]);
  assert.deepEqual(nextPage.output.value, [4]);
  assert.equal(missing.output.code, "session_ref_not_found");
  assert.match(missing.output.hint, /session_list/);
  assert.equal(invalid.isError, true);
  assert.match(invalid.output.error, /"limit" must be an integer/);
});

test("the compiler preserves and validates per-run limits", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orcha-compile-limits-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const directory = join(root, "assistant");
  await mkdir(directory);
  await writeFile(join(directory, "instructions.md"), "Answer briefly.");
  const configure = (runLimits) => writeFile(join(directory, "index.json"), JSON.stringify({
    name: "Assistant", provider: "openai", model: "test", runLimits,
  }));
  const registrations = { assistant: "./assistant" };
  await configure({ maxActionRounds: 50, maxTurns: 100 });
  assert.deepEqual(compileRegistry(registrations, root).agents.assistant.runLimits, {
    maxActionRounds: 50, maxTurns: 100,
  });
  await configure({ maxActionRounds: 2, maxTurns: 0 });
  assert.throws(() => compileRegistry(registrations, root), /runLimits\.maxTurns/);
});
