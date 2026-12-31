import assert from "node:assert/strict";
import test from "node:test";
import { createAmarsiaInferenceGenerator } from "../dist/amarsia/inference.js";
import { deepSeekProvider } from "../dist/providers/deepseek.js";
import { generateGoogleContent } from "../dist/providers/google-gemini.js";
import { openAIProvider } from "../dist/providers/openai.js";

const text = '{"rows":[1]}';
const request = {
  model: "test-model",
  outputType: "json",
  outputSchema: { type: "object" },
  systemPrompt: "Return rows.",
  messages: [{ role: "user", content: "Extract these rows." }],
  tools: [{ name: "session_write", description: "Save rows.", parameters: { type: "object" } }],
};
const callArguments = '{"key":"rows","content":[1]}';
const responsesOutput = [
  { type: "message", content: [{ type: "output_text", text }] },
  { type: "function_call", call_id: "write-1", name: "session_write", arguments: callArguments },
];

const adapters = [
  {
    name: "OpenAI",
    respond: (reason) => Response.json({
      status: "incomplete",
      incomplete_details: { reason },
      output: responsesOutput,
    }),
    generate: () => openAIProvider.generate({ apiKey: "test-key" }, request),
    truncationReason: "max_output_tokens",
    filterReason: "content_filter",
  },
  {
    name: "Amarsia",
    respond: (reason) => Response.json({
      status: "incomplete",
      incomplete_details: { reason },
      output: responsesOutput,
    }),
    generate: () => createAmarsiaInferenceGenerator({
      key: "project-key", endpoint: "https://amarsia.test",
    })("openai", {}, request),
    truncationReason: "max_output_tokens",
    filterReason: "content_filter",
  },
  {
    name: "DeepSeek",
    respond: (reason) => {
      const chunk = { choices: [{
        finish_reason: reason,
        delta: {
          content: text,
          tool_calls: [{
            index: 0,
            id: "write-1",
            function: { name: "session_write", arguments: callArguments },
          }],
        },
      }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
    generate: () => deepSeekProvider.generate({ apiKey: "test-key" }, request),
    truncationReason: "length",
    filterReason: "content_filter",
  },
  {
    name: "Gemini",
    generate: (reason) => generateGoogleContent({
      models: {
        async *generateContentStream() {
          yield { candidates: [{
            finishReason: reason,
            content: { parts: [
              { text },
              { functionCall: { id: "write-1", name: "session_write", args: JSON.parse(callArguments) } },
            ] },
          }] };
        },
      },
    }, request, "googlegenai"),
    truncationReason: "MAX_TOKENS",
    filterReason: "SAFETY",
  },
];

for (const adapter of adapters) {
  for (const [stopReason, providerReason] of [
    ["max_tokens", adapter.truncationReason],
    ["content_filter", adapter.filterReason],
  ]) {
    test(`${adapter.name} preserves ${stopReason} despite a complete tool call`, async (t) => {
      if (adapter.respond) {
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async () => adapter.respond(providerReason);
        t.after(() => { globalThis.fetch = originalFetch; });
      }
      const response = await adapter.generate(providerReason);
      assert.equal(response.stopReason, stopReason);
      assert.equal(response.output, text);
      assert.deepEqual(response.toolCalls, []);
    });
  }
}
