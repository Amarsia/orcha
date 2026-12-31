import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOrcha } from "../dist/runtime/create-orcha.js";
import { nodeRuntimePlatform } from "../dist/runtime/platform-node.js";
import {
  parseStructuredOutput,
  resolveProviderStructuredOutput,
} from "../dist/runtime/structured-output.js";

const usage = {
  inputTokens: 10,
  outputTokens: 4,
  reasoningTokens: null,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};
const schema = {
  type: "object",
  properties: { rows: { type: "array", items: { type: "integer" } } },
  required: ["rows"],
  additionalProperties: false,
};
const answer = { rows: Array.from({ length: 127 }, (_, i) => i + 1) };
const input = { content: [{ type: "json", data: { document: "line\n".repeat(16_000) } }] };
const writeRows = {
  type: "tool_call",
  callId: "write-rows",
  name: "session_write",
  arguments: { key: "rows", content: answer.rows },
};

test("final JSON parsing does not salvage a nested object from a broken outer payload", () => {
  const json = JSON.stringify(answer);
  for (const text of [
    `{"partial":${json}`,
    `Here are the rows: {"partial":${json},}`,
    `\`\`\`json\n{"partial":${json}\n\`\`\``,
    `[${json}}`,
  ]) {
    assert.throws(() => parseStructuredOutput(text, schema), { kind: "invalid_json" });
  }
  assert.deepEqual(parseStructuredOutput(`[RESUMED] Here are the rows: ${json}.`, schema), answer);
  assert.deepEqual(parseStructuredOutput(`\`\`\`text\nExample\n\`\`\`\n\`\`\`json\n${json}\n\`\`\``, schema), answer);
});

function reply(request, text, toolCalls = []) {
  return resolveProviderStructuredOutput(
    request,
    {
      stopReason: toolCalls.length ? "tool_call" : "end_turn",
      content: [{ type: "text", text }, ...toolCalls],
      toolCalls,
      output: text,
      usage,
    },
    text,
  );
}

async function fixture(t, generate, actions = {}) {
  const root = await mkdtemp(join(tmpdir(), "orcha-storage-turn-output-"));
  const requests = [];
  const client = createOrcha(
    () => ({
      schemaVersion: 1,
      agents: {
        parser: {
          key: "parser",
          name: "Parser",
          provider: "bedrock",
          model: "test-model",
          outputType: "json",
          outputSchema: schema,
          systemPrompt: "Return document rows.",
          actions,
          skills: {},
          evaluations: {},
          mcpServers: {},
          subagents: {},
        },
      },
    }),
    async (_provider, _config, request) => {
      requests.push(request);
      return generate(request, requests.length);
    },
    nodeRuntimePlatform,
  );
  t.after(async () => {
    await client.close();
    await rm(root, { force: true, recursive: true });
  });
  client.init({
    root,
    context: { summary: "disabled" },
    providers: { bedrock: { region: "us-east-1" } },
    agents: { parser: "./parser" },
  });
  return { agent: client.parser, requests };
}

for (const [label, text, call = writeRows] of [
  ["fenced JSON", `Extracted rows:\n\`\`\`json\n${JSON.stringify(answer)}\n\`\`\``],
  ["a reference written in the same reply", '{"rows":{"ref":"session://rows"}}'],
  [
    "a root reference written in the same reply",
    '{"ref":"session://output"}',
    { ...writeRows, arguments: { key: "output", content: answer } },
  ],
]) {
  test(`completes with ${label} after a storage-only tool batch`, async (t) => {
    const { agent, requests } = await fixture(t, (request, turn) => {
      if (turn === 1) return reply(request, text, [call]);
      return reply(
        request,
        request.messages.at(-1).role === "tool"
          ? "Extraction completed."
          : JSON.stringify(answer),
      );
    });
    const result = await agent.run(input).result;

    assert.ok(requests[0].tools.some((tool) => tool.name === "session_write"));
    assert.equal(requests.length, 1);
    assert.equal(result.status, "completed");
    assert.deepEqual(result.output, answer);
    assert.deepEqual(result.usage, usage);
    assert.deepEqual((await agent.get(result.sessionId)).lastOutput, answer);
    const { events } = await agent.events(result.sessionId);
    const [toolTurn, toolResult, finalAnswer, completion] = events.slice(-4);
    assert.equal(toolTurn.data.stopReason, "tool_call");
    assert.equal(toolResult.data.role, "tool");
    assert.equal(toolResult.data.content[0].output.saved, true);
    assert.equal(toolResult.data.content[0].output.uri, `session://${call.arguments.key}`);
    assert.deepEqual(finalAnswer.data.parsedOutput, answer);
    assert.equal(completion.type, "run.completed");

    const followUp = await agent.resume(result.sessionId, "Return the rows again.").result;
    assert.equal(followUp.status, "completed");
    const replay = requests[1].messages.slice(-4);
    assert.deepEqual(replay.map((message) => message.role), [
      "assistant", "tool", "assistant", "user",
    ]);
    assert.equal(replay[1].results[0].callId, call.callId);
    assert.equal(replay[2].content[0].text, JSON.stringify(answer));
  });
}

for (const [label, text, call] of [
  ["prose", "I saved the rows.", writeRows],
  ["malformed JSON", `{"partial":${JSON.stringify(answer)}`, writeRows],
  ["the wrong schema", '{"rows":["not an integer"]}', writeRows],
  ["a missing reference", '{"rows":{"ref":"session://missing"}}', writeRows],
  [
    "a reference that resolves to the wrong schema",
    '{"rows":{"ref":"session://rows"}}',
    { ...writeRows, arguments: { key: "rows", content: { not: "an array" } } },
  ],
  [
    "a failed write",
    JSON.stringify(answer),
    { ...writeRows, arguments: { content: answer.rows } },
  ],
]) {
  test(`continues the model loop when a storage reply contains ${label}`, async (t) => {
    const { agent, requests } = await fixture(t, (request, turn) =>
      turn === 1
        ? reply(request, text, [call])
        : reply(request, JSON.stringify(answer)),
    );
    const result = await agent.run(input).result;

    assert.equal(requests.length, 2);
    assert.equal(requests[1].messages.at(-1).role, "tool");
    assert.equal(result.status, "completed");
    assert.deepEqual(result.output, answer);
  });
}

test("a client action still pauses when called alongside a write and valid JSON", async (t) => {
  const approve = {
    type: "tool_call",
    callId: "approve",
    name: "approve",
    arguments: {},
  };
  const { agent } = await fixture(
    t,
    (request) => reply(request, JSON.stringify(answer), [writeRows, approve]),
    {
      approve: {
        name: "approve",
        directoryName: "approve",
        description: "Ask for approval.",
        execution: "client",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
    },
  );

  const result = await agent.run({ ...input, clientCapabilities: ["approve"] }).result;
  assert.equal(result.status, "waiting_for_client_action");
  assert.equal(result.clientToolCalls[0].callId, approve.callId);
});

for (const query of ["original rows", ""]) {
  test(`JSON plus history search ${query ? "completes" : "continues on tool error"}`, async (t) => {
    const text = JSON.stringify(answer);
    const { agent, requests } = await fixture(t, (request) => {
      if (request.outputType === "text") {
        return reply(request, '{"goal":"Recall the original rows."}');
      }
      if (
        request.tools.some((tool) => tool.name === "session_history_search") &&
        request.messages.at(-1).role !== "tool"
      ) {
        return reply(request, text, [{
          type: "tool_call",
          callId: "search-history",
          name: "session_history_search",
          arguments: { query },
        }]);
      }
      return reply(request, text);
    });

    const initial = await agent.run("Read the original rows.").result;
    assert.equal(initial.status, "completed");
    assert.equal((await agent.compact(initial.sessionId)).compacted, true);
    const before = requests.length;
    const result = await agent.resume(initial.sessionId, "Return the rows.").result;
    assert.ok(requests[before].tools.some((tool) => tool.name === "session_history_search"));
    assert.equal(result.status, "completed");
    assert.deepEqual(result.output, answer);
    assert.equal(requests.length - before, query ? 1 : 2);
    const { events } = await agent.events(initial.sessionId);
    const search = events.find((event) =>
      event.data.role === "tool" && event.data.content[0]?.callId === "search-history"
    ).data.content[0];
    if (query) {
      assert.ok(search.output.totalMatches > 0);
    } else {
      assert.equal(search.isError, true);
    }
  });
}
