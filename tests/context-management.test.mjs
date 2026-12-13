import assert from "node:assert/strict";
import test from "node:test";
import {
  buildContextMessages,
  compactSessionManually,
  computeContextBreakdown,
  computeContextBudget,
  CTX_ACTION_KEY_PREFIX,
  estimateToolsTokens,
  executeSessionHistorySearch,
  hasSummarizedContext,
  isContextOverflowError,
  latestCompactionEvent,
  prepareContextForModelCall,
  prepareContextForRun,
  projectContextTokens,
  recoverFromContextOverflow,
  resolveContextConfig,
} from "../dist/context/index.js";
import {
  enforceSummaryBudget,
  parseContextSummary,
} from "../dist/context/summarize.js";
import { SessionEventWriter } from "../dist/runtime/session-events.js";
import {
  createSessionDataHandle,
  MemorySessionDataStore,
} from "../dist/storage/session-data-store.js";

function createTestHarness(overrides = {}) {
  const store = new MemorySessionDataStore();
  const dataHandle = createSessionDataHandle(store, "ses_ctx_test");
  const events = [];
  const baseConfig = resolveContextConfig(undefined, overrides.context);
  const config = { ...baseConfig, ...(overrides.internalConfig ?? {}) };

  const appendEvents = async (newEvents) => {
    events.push(...newEvents);
  };

  const makeDeps = (writer, extra = {}) => ({
    sessionId: "ses_ctx_test",
    agentKey: "coder",
    providerName: "anthropic",
    providerConfiguration: { apiKey: "test-key" },
    model: overrides.model ?? "claude-sonnet-4-5",
    maxOutputTokens: 4096,
    systemPrompt: "You are a helpful coding agent.",
    config,
    dataHandle,
    writer,
    appendEvents,
    generateProviderResponse: extra.generateProviderResponse,
  });

  const appendCompletedRun = ({
    userText,
    toolCall,
    toolOutput,
    assistantText,
    timestamp,
    skillLoaded,
  }) => {
    const writer = new SessionEventWriter("ses_ctx_test", events);
    const makeEv = (type, data, scope = "run") => {
      const ev = writer.create(type, data, scope);
      if (timestamp) {
        ev.timestamp = timestamp;
      }
      return ev;
    };

    if (events.length === 0) {
      events.push(
        makeEv(
          "session.created",
          {
            schemaVersion: 1,
            sessionId: "ses_ctx_test",
            agent: "coder",
            status: "active",
            variables: {},
          },
          "session",
        ),
      );
    }

    events.push(
      makeEv("run.started", {
        status: "running",
        agent: "coder",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
      }),
    );
    events.push(
      makeEv("message.created", {
        role: "user",
        content: userText,
      }),
    );

    if (skillLoaded) {
      events.push(
        makeEv("skill.loaded", {
          name: skillLoaded,
          instructions: `Follow ${skillLoaded} rules.`,
        }),
      );
    }

    if (toolCall) {
      events.push(
        makeEv("message.created", {
          role: "assistant",
          provider: "anthropic",
          content: [
            {
              type: "tool_call",
              callId: toolCall.callId,
              name: toolCall.name,
              arguments: toolCall.arguments,
            },
          ],
        }),
      );
      events.push(
        makeEv("action.requested", {
          callId: toolCall.callId,
          name: toolCall.name,
          arguments: toolCall.arguments,
        }),
      );
      events.push(
        makeEv("action.completed", {
          callId: toolCall.callId,
          name: toolCall.name,
          arguments: toolCall.arguments,
          output: toolOutput,
        }),
      );
      events.push(
        makeEv("message.created", {
          role: "tool",
          content: [
            {
              callId: toolCall.callId,
              output: toolOutput,
            },
          ],
        }),
      );
    }

    events.push(
      makeEv("message.created", {
        role: "assistant",
        provider: "anthropic",
        content: [{ type: "text", text: assistantText }],
        usage: {
          inputTokens: 1200,
          outputTokens: 200,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      }),
    );
    events.push(
      makeEv("run.completed", {
        status: "completed",
        output: assistantText,
      }),
    );
    return writer.run;
  };

  return { store, dataHandle, events, config, makeDeps, appendCompletedRun };
}

test("Stage 0 proactively freezes bulky N-2 runs to $ref while keeping light N-1 inline within TTL, and keeps frozen prefix byte-stable", async () => {
  const { dataHandle, events, makeDeps, appendCompletedRun } =
    createTestHarness({
      context: {
        previousRunInlineCapBytes: 8_192,
        minStubBytes: 1_024,
        idleCacheTtlMs: 270_000,
      },
    });

  const now = Date.now();
  const bigFile = "export const line = 1;\n".repeat(200); // ~4.6 KB (> 1KB minStubBytes, < 8KB previousRunInlineCapBytes)
  const smallFile = "export const small = true;\n".repeat(60); // ~1.6 KB (< 8KB)

  // Run 1: 4.6 KB file read (will be N-1 during Run 2 -> kept inline; N-2 during Run 3 -> frozen!)
  appendCompletedRun({
    userText: "Inspect src/server/app.ts",
    toolCall: {
      callId: "call_r1_read",
      name: "read_file",
      arguments: { path: "src/server/app.ts" },
    },
    toolOutput: { content: bigFile },
    assistantText: "I inspected src/server/app.ts.",
    timestamp: new Date(now - 20_000).toISOString(),
  });

  // Start of Run 2 (20s later, within TTL, Run 1 is light < 8KB): should NOT freeze Run 1 yet.
  const writerR2 = new SessionEventWriter("ses_ctx_test", events);
  const prepR2 = await prepareContextForRun(
    events,
    writerR2.run,
    makeDeps(writerR2),
    now,
  );
  assert.equal(prepR2.compacted, false);

  // Complete Run 2 with a light 1.6 KB tool output.
  appendCompletedRun({
    userText: "Also check src/server/config.ts",
    toolCall: {
      callId: "call_r2_read",
      name: "read_file",
      arguments: { path: "src/server/config.ts" },
    },
    toolOutput: { content: smallFile },
    assistantText: "Checked src/server/config.ts.",
    timestamp: new Date(now - 5_000).toISOString(),
  });

  // Start of Run 3: Run 1 is now N-2 -> MUST freeze to $ref! Run 2 is light N-1 -> MUST stay inline!
  const writerR3 = new SessionEventWriter("ses_ctx_test", events);
  const prepR3 = await prepareContextForRun(
    events,
    writerR3.run,
    makeDeps(writerR3),
    now,
  );
  assert.equal(prepR3.compacted, true);
  assert.equal(prepR3.compaction?.strategy, "proactive_refs");
  assert.equal(prepR3.compaction?.frozenThroughRun, 1);
  assert.ok(prepR3.compaction?.stubbedToolCalls["call_r1_read"]);
  assert.equal(prepR3.compaction?.stubbedToolCalls["call_r2_read"], undefined);

  // Verify the original output was archived losslessly in SessionDataStore under archived_tool_*
  const stub = prepR3.compaction.stubbedToolCalls["call_r1_read"];
  assert.ok(stub.sessionDataKey.startsWith(CTX_ACTION_KEY_PREFIX));
  const archived = await dataHandle.get(stub.sessionDataKey);
  assert.equal(archived.output.content, bigFile);

  // Verify projected messages have stub for Run 1 and full inline content for Run 2
  const msgsAtRun3 = buildContextMessages(events);
  const run1ToolMsg = msgsAtRun3.find(
    (m) => m.role === "tool" && m.results.some((r) => r.callId === "call_r1_read"),
  );
  const run2ToolMsg = msgsAtRun3.find(
    (m) => m.role === "tool" && m.results.some((r) => r.callId === "call_r2_read"),
  );
  assert.equal(run1ToolMsg.results[0].output.compacted, true);
  assert.equal(run1ToolMsg.results[0].output.ref, `$ref:${stub.sessionDataKey}`);
  assert.equal(run2ToolMsg.results[0].output.content, smallFile);

  // Run 3 completes, Run 4 starts -> Run 1 stub MUST remain byte-for-byte identical (prefix cache hit!)
  const run1StubSnapshot = JSON.stringify(run1ToolMsg);
  appendCompletedRun({
    userText: "Run tests now",
    assistantText: "Tests passed.",
    timestamp: new Date(now + 10_000).toISOString(),
  });
  const writerR4 = new SessionEventWriter("ses_ctx_test", events);
  await prepareContextForRun(events, writerR4.run, makeDeps(writerR4), now + 15_000);
  const msgsAtRun4 = buildContextMessages(events);
  const run1ToolMsgAtRun4 = msgsAtRun4.find(
    (m) => m.role === "tool" && m.results.some((r) => r.callId === "call_r1_read"),
  );
  assert.equal(JSON.stringify(run1ToolMsgAtRun4), run1StubSnapshot);
});

test("Stage 0 freezes bulky N-1 run (>= previousRunInlineCapBytes) immediately on Run N", async () => {
  const { events, makeDeps, appendCompletedRun } = createTestHarness({
    context: {
      previousRunInlineCapBytes: 8_192,
      minStubBytes: 1_024,
    },
  });

  const hugeDump = "log line 1234567890\n".repeat(600); // ~12 KB >= 8KB cap
  const now = Date.now();
  appendCompletedRun({
    userText: "Read full build log",
    toolCall: {
      callId: "call_huge_log",
      name: "read_logs",
      arguments: { file: "build.log" },
    },
    toolOutput: { text: hugeDump },
    assistantText: "Build failed on line 42.",
    timestamp: new Date(now - 5_000).toISOString(),
  });

  const writerR2 = new SessionEventWriter("ses_ctx_test", events);
  const prep = await prepareContextForRun(events, writerR2.run, makeDeps(writerR2), now);
  assert.equal(prep.compacted, true);
  assert.equal(prep.compaction?.frozenThroughRun, 1);
  assert.ok(prep.compaction?.stubbedToolCalls["call_huge_log"]);
});

test("Stage 0 freezes light N-1 run after idleCacheTtlMs expires", async () => {
  const { events, makeDeps, appendCompletedRun } = createTestHarness({
    context: {
      previousRunInlineCapBytes: 8_192,
      minStubBytes: 1_024,
      idleCacheTtlMs: 270_000,
    },
  });

  const now = Date.now();
  appendCompletedRun({
    userText: "Check config",
    toolCall: {
      callId: "call_idle_read",
      name: "read_file",
      arguments: { path: "config.json" },
    },
    toolOutput: { body: "x".repeat(2_000) },
    assistantText: "Checked.",
    // 6 minutes ago (> 4.5 min TTL)
    timestamp: new Date(now - 360_000).toISOString(),
  });

  const writerR2 = new SessionEventWriter("ses_ctx_test", events);
  const prep = await prepareContextForRun(events, writerR2.run, makeDeps(writerR2), now);
  assert.equal(prep.compacted, true);
  assert.equal(prep.compaction?.triggerReason, "idle_cleanup");
  assert.ok(prep.compaction?.stubbedToolCalls["call_idle_read"]);
});

test("Stage 2 same-model structured delta state-merge preserves originalGoal, activeSkills, identifiers, and merges across Compaction #1 -> #2 without nesting drift", async () => {
  const { events, makeDeps, appendCompletedRun } = createTestHarness({
    context: {
      maxTokens: 32_000,
    },
    internalConfig: {
      triggerPercent: 0.4,
      triggerTokenCap: 4_500,
      preserveRecentRatio: 0.2,
    },
  });

  // Add multiple long conversation runs + a loaded skill + file path & ticket ID
  for (let i = 1; i <= 6; i += 1) {
    appendCompletedRun({
      userText:
        i === 1
          ? "Refactor billing service in src/billing/checkout.ts for ticket ENG-402 without breaking Stripe webhooks."
          : `Step ${i}: ${"detailed discussion context ".repeat(140)}`,
      assistantText: `Completed step ${i} cleanly: ${"analysis notes ".repeat(120)}`,
      skillLoaded: i === 1 ? "billing-safety" : undefined,
    });
  }

  let summarizerCalls = 0;
  let capturedPreviousSummaryPrompt = "";

  const mockProvider = async (_provider, _config, req) => {
    summarizerCalls += 1;
    const lastUser = req.messages[req.messages.length - 1];
    if (summarizerCalls === 2 && typeof lastUser.content === "string") {
      capturedPreviousSummaryPrompt = lastUser.content;
    }
    return {
      output: {
        goal: "Refactor billing service in src/billing/checkout.ts for ENG-402",
        constraints: ["Do not break Stripe webhooks"],
        progress: [`Completed phase ${summarizerCalls}`],
        decisions: [
          {
            what: "Keep webhook signature verifier unchanged",
            why: "Avoid regression in production billing callbacks",
          },
        ],
        rejected: [
          {
            approach: "Rewrite entire checkout table schema",
            why: "Out of scope and breaks live migrations",
          },
        ],
        keyFacts: [`Phase ${summarizerCalls} verified`],
        open: [`Finish phase ${summarizerCalls + 1}`],
      },
      content: [],
      toolCalls: [],
      stopReason: "end_turn",
      usage: { inputTokens: 800, outputTokens: 200 },
    };
  };

  // Compaction #1
  const writer1 = new SessionEventWriter("ses_ctx_test", events);
  const beforeMsgs1 = buildContextMessages(events);
  const res1 = await prepareContextForModelCall(
    events,
    beforeMsgs1,
    writer1.run,
    makeDeps(writer1, { generateProviderResponse: mockProvider }),
  );
  assert.equal(res1.compacted, true);
  assert.equal(res1.compaction?.strategy, "summarize");
  assert.equal(res1.compaction?.compactionNumber, 1);
  assert.ok(res1.compaction.tokensAfter < res1.compaction.tokensBefore);
  assert.equal(hasSummarizedContext(events), true);

  // Verify immutable anchors & deterministic code ledger
  assert.ok(
    res1.compaction.ledger.originalGoal?.includes("src/billing/checkout.ts"),
  );
  assert.ok(res1.compaction.ledger.identifiers.includes("src/billing/checkout.ts"));
  assert.ok(res1.compaction.ledger.identifiers.includes("ENG-402"));
  assert.deepEqual(res1.compaction.activeSkills, ["billing-safety"]);

  // Verify checkpoint message is marked as historical_data
  assert.equal(res1.messages[0].role, "user");
  assert.ok(
    typeof res1.messages[0].content === "string" &&
      res1.messages[0].content.includes('<orcha_context_checkpoint type="historical_data">') &&
      res1.messages[0].content.includes("Do not break Stripe webhooks") &&
      res1.messages[0].content.includes("billing-safety"),
  );

  // Add more runs to trigger Compaction #2 (structured delta state-merge!)
  for (let i = 7; i <= 12; i += 1) {
    appendCompletedRun({
      userText: `Follow-up ${i}: ${"more implementation details ".repeat(140)}`,
      assistantText: `Handled follow-up ${i}: ${"verification output ".repeat(120)}`,
    });
  }

  const writer2 = new SessionEventWriter("ses_ctx_test", events);
  const beforeMsgs2 = buildContextMessages(events);
  const res2 = await prepareContextForModelCall(
    events,
    beforeMsgs2,
    writer2.run,
    makeDeps(writer2, { generateProviderResponse: mockProvider }),
  );
  assert.equal(res2.compacted, true);
  assert.equal(res2.compaction?.compactionNumber, 2);
  assert.equal(summarizerCalls, 2);
  // Compaction #2 received previous structured state to merge (anti-drift!)
  assert.ok(
    capturedPreviousSummaryPrompt.includes("Previous state to update/merge"),
  );
  // Original immutable goal & active skill STILL intact on Compaction #2!
  assert.ok(
    res2.compaction.ledger.originalGoal?.includes("ENG-402"),
  );
  assert.deepEqual(res2.compaction.activeSkills, ["billing-safety"]);

  // Conditional history search works against pre-compaction events!
  const searchRes = executeSessionHistorySearch(
    events,
    { query: "Stripe webhooks" },
    res2.compaction.summaryThroughSequence,
  );
  assert.equal(searchRes.isError, undefined);
  assert.ok(searchRes.output.totalMatches >= 1);
});

test("Stage 3 fallback & emergency overflow recovery work cleanly even when summarizer fails", async () => {
  const { events, makeDeps, appendCompletedRun } = createTestHarness({
    context: {
      maxTokens: 12_000,
    },
    internalConfig: {
      triggerTokenCap: 4_500,
      preserveRecentRatio: 0.25,
    },
  });

  for (let i = 1; i <= 5; i += 1) {
    appendCompletedRun({
      userText: `Turn ${i}: ${"overflow payload ".repeat(100)}`,
      assistantText: `Reply ${i}: ${"response payload ".repeat(100)}`,
    });
  }

  const failingProvider = async () => {
    throw new Error("Transient summarizer timeout");
  };

  assert.equal(
    isContextOverflowError(new Error("prompt is too long: 210000 tokens > 200000 maximum")),
    true,
  );
  assert.equal(
    isContextOverflowError(new Error("network timeout")),
    false,
  );

  const writer = new SessionEventWriter("ses_ctx_test", events);
  const msgs = buildContextMessages(events);
  const recovered = await recoverFromContextOverflow(
    events,
    msgs,
    writer.run,
    makeDeps(writer, { generateProviderResponse: failingProvider }),
  );
  assert.equal(recovered.compacted, true);
  assert.equal(recovered.compaction?.strategy, "fallback");
  assert.equal(recovered.compaction?.triggerReason, "provider_overflow");
  assert.ok(recovered.compaction.tokensAfter < recovered.compaction.tokensBefore);
});

test("P0->P4 summary budget eviction drops superseded decisions & old progress first while preserving P0 constraints and open tasks", () => {
  const bloated = {
    goal: "Ship multi-tenant billing v2",
    constraints: ["Zero downtime migration", "Preserve audit trail"],
    progress: Array.from({ length: 30 }, (_, i) => `Completed milestone ${i + 1} with lots of detail `.repeat(8)),
    decisions: [
      { what: "Old approach A", why: "Initial attempt", superseded: true },
      { what: "Old approach B", why: "Temporary", superseded: true },
      { what: "Use PostgreSQL advisory locks", why: "Prevents race conditions" },
    ],
    rejected: [{ approach: "Redis-only lock", why: "Lost on failover" }],
    keyFacts: Array.from({ length: 25 }, (_, i) => `Fact ${i + 1}: `.repeat(10)),
    open: ["Deploy canary to staging", "Run soak test"],
  };

  const trimmed = enforceSummaryBudget(bloated, 900);
  // P0 strictly preserved
  assert.equal(trimmed.goal, bloated.goal);
  assert.deepEqual(trimmed.constraints, bloated.constraints);
  assert.deepEqual(trimmed.open, bloated.open);
  // P3 superseded decisions evicted first
  assert.equal(
    trimmed.decisions.some((d) => d.superseded),
    false,
  );
  assert.equal(trimmed.decisions[0].what, "Use PostgreSQL advisory locks");
  // P2 progress & keyFacts trimmed down
  assert.ok(trimmed.progress.length < bloated.progress.length);
});

test("Manual compact() supports focus instruction and strategy: 'off' leaves sessions untouched", async () => {
  const { events, makeDeps, appendCompletedRun } = createTestHarness();
  for (let i = 1; i <= 3; i += 1) {
    appendCompletedRun({
      userText: `Manual turn ${i} working on auth/jwt.ts`,
      assistantText: `Done manual turn ${i}`,
    });
  }

  let sawFocus = false;
  const writer = new SessionEventWriter("ses_ctx_test", events);
  const manualRes = await compactSessionManually(
    events,
    makeDeps(writer, {
      generateProviderResponse: async (_p, _c, req) => {
        const prompt = req.messages[req.messages.length - 1].content;
        sawFocus = typeof prompt === "string" && prompt.includes("Keep JWT rotation rules");
        return {
          output: {
            goal: "Maintain JWT auth rotation",
            constraints: ["Keep JWT rotation rules"],
            progress: ["Audited auth/jwt.ts"],
            decisions: [],
            rejected: [],
            keyFacts: [],
            open: ["Update refresh token TTL"],
          },
          content: [],
          toolCalls: [],
          stopReason: "end_turn",
        };
      },
    }),
    { focus: "Keep JWT rotation rules" },
  );

  assert.equal(manualRes.compacted, true);
  assert.equal(sawFocus, true);
  assert.ok(latestCompactionEvent(events));

  // Verify summary: "disabled" is a pure no-op
  const offHarness = createTestHarness({ context: { summary: "disabled" } });
  offHarness.appendCompletedRun({
    userText: "Run 1",
    toolCall: { callId: "c1", name: "read", arguments: { path: "a.ts" } },
    toolOutput: { body: "z".repeat(20_000) },
    assistantText: "Done 1",
  });
  offHarness.appendCompletedRun({
    userText: "Run 2",
    assistantText: "Done 2",
  });
  const offWriter = new SessionEventWriter("ses_ctx_test", offHarness.events);
  const offPrep = await prepareContextForRun(
    offHarness.events,
    offWriter.run,
    offHarness.makeDeps(offWriter),
  );
  assert.equal(offPrep.compacted, false);
  assert.equal(latestCompactionEvent(offHarness.events), undefined);
});

test("Budget calculation uses 200k base cap and counts tool definitions (actions, MCP, skills, subagents, storage)", () => {
  const cfg = resolveContextConfig();
  const claudeBudget = computeContextBudget("claude-sonnet-4-5", 8192, cfg);
  assert.equal(claudeBudget.contextWindow, 200_000);
  // 80% of (200_000 - 8_192) = 153_446
  assert.equal(claudeBudget.triggerThreshold, Math.floor((200_000 - 8_192) * 0.8));

  const customCfg = resolveContextConfig(undefined, { maxTokens: 100_000 });
  const customGemini = computeContextBudget("gemini-2.5-pro", 8192, customCfg);
  assert.equal(customGemini.contextWindow, 100_000);
  assert.equal(customGemini.triggerThreshold, Math.floor((100_000 - 8_192) * 0.8));

  const geminiBudget = computeContextBudget("gemini-2.5-pro", 8192, cfg);
  assert.equal(geminiBudget.contextWindow, 1_000_000);
  assert.equal(geminiBudget.triggerThreshold, 200_000); // 200k base cap on 1M models

  const sampleTools = [
    {
      name: "read_file",
      description: "Read a file from workspace.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
    {
      name: "load_skill",
      description: "Load one available skill's detailed instructions.",
      parameters: {
        type: "object",
        properties: { name: { type: "string", enum: ["billing-safety"] } },
        required: ["name"],
      },
    },
    {
      name: "session_read",
      description: "Read archived session data by storage key.",
      parameters: {
        type: "object",
        properties: { key: { type: "string" }, path: { type: "string" } },
        required: ["key"],
      },
    },
  ];
  const toolsTokens = estimateToolsTokens(sampleTools);
  assert.ok(toolsTokens > 100);

  const withoutTools = projectContextTokens([], [{ role: "user", content: "hi" }], "sys");
  const withTools = projectContextTokens([], [{ role: "user", content: "hi" }], "sys", sampleTools);
  assert.equal(withTools - withoutTools, toolsTokens);

  const breakdown = computeContextBreakdown({
    systemPrompt: "sys",
    tools: sampleTools,
    messages: [{ role: "user", content: "hi" }],
    budget: claudeBudget,
  });
  assert.equal(breakdown.toolDefinitionsTokens, toolsTokens);
  assert.equal(breakdown.totalTokens, withTools);
});

test("parseContextSummary parses XML sections reliably even with quotes, code snippets, trailing skill tags, and partial truncation", () => {
  const xml = `
<goal>
Audit billing migration for ticket ENG-402 with "zero downtime"
</goal>
<constraints>
- NEVER disable Stripe webhook signature verification
- NEVER drop "idempotency_key" column from billing_invoices
</constraints>
<progress>
- Inspected src/billing/checkout.ts and src/billing/invoices.ts
</progress>
<decisions>
- [ACTIVE] Keep advisory locks per invoice shard | why: Prevents duplicate charge races in "SELECT ... FOR UPDATE"
- [SUPERSEDED] Use Redis-only lock | why: Fails over unsafely
</decisions>
<rejected>
- Disable retries completely | why: Breaks transient 503 recovery
</rejected>
<key_facts>
- Test failed: "should deduplicate concurrent webhook retries"
</key_facts>
<open>
- Verify final reconciliation worker
[AUDIT-VERIFIED]`;

  const parsed = parseContextSummary(xml);
  assert.ok(parsed);
  assert.equal(
    parsed.goal,
    'Audit billing migration for ticket ENG-402 with "zero downtime"',
  );
  assert.equal(parsed.constraints.length, 2);
  assert.equal(parsed.decisions.length, 2);
  assert.equal(parsed.decisions[0].superseded, false);
  assert.equal(parsed.decisions[1].superseded, true);
  assert.equal(parsed.rejected.length, 1);
  assert.equal(
    parsed.keyFacts[0],
    'Test failed: "should deduplicate concurrent webhook retries"',
  );
  assert.ok(parsed.open.length >= 1);
});

test("parseContextSummary supports general-purpose non-coding XML sections", () => {
  const xml = `
<overview>
Planning a 10-day family trip to Japan in October while comparing travel insurance options.
</overview>
<preferences_and_constraints>
- Vegetarian meals only
- Total budget capped at $6,500
</preferences_and_constraints>
<topics_and_progress>
- Shortlisted 3 hotels in Kyoto and Tokyo
- Compared two travel insurance plans
</topics_and_progress>
<decisions>
- [ACTIVE] Fly into Haneda instead of Narita | why: Shorter transit with kids
</decisions>
<avoid>
- Multi-city bullet train pass | why: Individual tickets are cheaper for this route
</avoid>
<important_facts>
- Travel dates: October 12-22
- Group size: 2 adults, 1 child (age 7)
</important_facts>
<open_items>
- Check direct flight fares from SFO
</open_items>`;

  const parsed = parseContextSummary(xml);
  assert.ok(parsed);
  assert.match(parsed.goal, /10-day family trip to Japan/);
  assert.equal(parsed.constraints.length, 2);
  assert.equal(parsed.progress.length, 2);
  assert.equal(parsed.decisions.length, 1);
  assert.equal(parsed.rejected.length, 1);
  assert.equal(parsed.keyFacts.length, 2);
  assert.equal(parsed.open.length, 1);
});

test("projectContextTokens avoids double-counting input+cacheRead on OpenAI/Gemini/DeepSeek while summing on Anthropic/Bedrock", () => {
  const assistantEvent = {
    id: "evt_usage_1",
    sessionId: "sess_usage",
    sequence: 2,
    run: 1,
    timestamp: new Date().toISOString(),
    type: "message.created",
    data: {
      role: "assistant",
      content: "ok",
      usage: {
        inputTokens: 100_000,
        cacheReadTokens: 90_000,
        cacheWriteTokens: 0,
        outputTokens: 500,
      },
    },
  };
  const openaiProjected = projectContextTokens(
    [assistantEvent],
    [{ role: "user", content: "hi" }],
    "sys",
    undefined,
    "openai",
  );
  const geminiProjected = projectContextTokens(
    [assistantEvent],
    [{ role: "user", content: "hi" }],
    "sys",
    undefined,
    "googlegenai",
  );
  const anthropicProjected = projectContextTokens(
    [assistantEvent],
    [{ role: "user", content: "hi" }],
    "sys",
    undefined,
    "anthropic",
  );
  assert.equal(openaiProjected, 100_500);
  assert.equal(geminiProjected, 100_500);
  assert.equal(anthropicProjected, 190_500);
});
