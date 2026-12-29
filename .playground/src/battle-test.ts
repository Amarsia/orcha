import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { deflateSync } from "node:zlib";

type ProviderName =
  | "openai"
  | "anthropic"
  | "googlegenai"
  | "vertexai"
  | "bedrock"
  | "deepseek";

type ReasoningLevel = "none" | "low" | "medium" | "high";

interface MatrixProfile {
  id: string;
  provider: ProviderName;
  model: string;
  reasoningLevel?: ReasoningLevel;
  supportsVision: boolean;
}

type ScenarioName =
  | "single-3tier"
  | "multi-run-resume"
  | "large-input-offload"
  | "multimodal-plus-storage"
  | "leaf-isolation-and-shape";

const ALL_SCENARIOS: ScenarioName[] = [
  "single-3tier",
  "multi-run-resume",
  "large-input-offload",
  "multimodal-plus-storage",
  "leaf-isolation-and-shape",
];

const SUPPORTED_AMARSIA_INFERENCE_PROVIDERS = new Set<ProviderName>([
  "openai",
  "anthropic",
  "googlegenai",
  "vertexai",
  "deepseek",
]);

function isAmarsiaInferenceEnabled(): boolean {
  const raw = (process.env.AMARSIA_INFERENCE ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function isCloudStorageEnabled(): boolean {
  const raw = (process.env.STORAGE_STRATEGY ?? "").trim().toLowerCase();
  return raw === "cloud";
}

// Full battle-test matrix: every provider, non-thinking + thinking/reasoning variants.
const MATRIX_PROFILES: MatrixProfile[] = [
  {
    id: "openai-standard",
    provider: "openai",
    model:
      process.env.OPENAI_TEST_MODEL ??
      (isAmarsiaInferenceEnabled() ? "gpt-4.1" : "gpt-4.1-mini"),
    supportsVision: true,
  },
  {
    id: "openai-reasoning",
    provider: "openai",
    model: process.env.OPENAI_REASONING_MODEL ?? "gpt-5.4-mini",
    reasoningLevel: "low",
    supportsVision: true,
  },
  {
    id: "anthropic-standard",
    provider: "anthropic",
    model: process.env.ANTHROPIC_TEST_MODEL ?? "claude-sonnet-4-6",
    supportsVision: true,
  },
  {
    id: "anthropic-thinking",
    provider: "anthropic",
    model: process.env.ANTHROPIC_THINKING_MODEL ?? "claude-sonnet-4-6",
    reasoningLevel: "low",
    supportsVision: true,
  },
  {
    id: "googlegenai-standard",
    provider: "googlegenai",
    model: process.env.GOOGLE_TEST_MODEL ?? "gemini-2.5-flash",
    reasoningLevel: "none",
    supportsVision: true,
  },
  {
    id: "googlegenai-thinking",
    provider: "googlegenai",
    model: process.env.GOOGLE_THINKING_MODEL ?? "gemini-2.5-flash",
    reasoningLevel: "low",
    supportsVision: true,
  },
  {
    id: "vertexai-standard",
    provider: "vertexai",
    model: process.env.VERTEX_TEST_MODEL ?? "gemini-2.5-flash",
    reasoningLevel: "none",
    supportsVision: true,
  },
  {
    id: "vertexai-thinking",
    provider: "vertexai",
    model: process.env.VERTEX_THINKING_MODEL ?? "gemini-2.5-flash",
    reasoningLevel: "low",
    supportsVision: true,
  },
  {
    id: "bedrock-standard",
    provider: "bedrock",
    model:
      process.env.BEDROCK_TEST_MODEL ??
      "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
    supportsVision: true,
  },
  {
    id: "bedrock-thinking",
    provider: "bedrock",
    model:
      process.env.BEDROCK_THINKING_MODEL ??
      "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
    reasoningLevel: "low",
    supportsVision: true,
  },
  {
    id: "deepseek-standard",
    provider: "deepseek",
    model: process.env.DEEPSEEK_TEST_MODEL ?? "deepseek-chat",
    supportsVision: false,
  },
  {
    id: "deepseek-reasoning",
    provider: "deepseek",
    model: process.env.DEEPSEEK_REASONING_MODEL ?? "deepseek-reasoner",
    reasoningLevel: "low",
    supportsVision: false,
  },
];

// Spec-compliant solid-color PNG encoder using Node's built-in zlib + CRC32
// so every vision provider (OpenAI, Anthropic, Bedrock, Google GenAI, Vertex AI) validates it cleanly.
function createValidSamplePng(width = 16, height = 16): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (const byte of buf) {
      c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const typeBuf = Buffer.from(type, "ascii");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB color type
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rawRows = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * (1 + width * 3);
    rawRows[rowOffset] = 0; // no filter
    for (let x = 0; x < width; x += 1) {
      const px = rowOffset + 1 + x * 3;
      rawRows[px] = 32;
      rawRows[px + 1] = 112;
      rawRows[px + 2] = 224;
    }
  }

  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(rawRows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function parseRequestedScenarios(): ScenarioName[] {
  const raw = (process.env.SCENARIO ?? "all").trim().toLowerCase();
  if (raw === "all") {
    return ALL_SCENARIOS;
  }
  const names = raw.split(",").map((item) => item.trim()).filter(Boolean);
  const valid = names.filter((name): name is ScenarioName =>
    (ALL_SCENARIOS as string[]).includes(name),
  );
  if (valid.length === 0) {
    console.error(
      `Unknown SCENARIO="${raw}". Choose from: ${ALL_SCENARIOS.join(", ")}, all`,
    );
    process.exit(1);
  }
  return valid;
}

function selectProfiles(): MatrixProfile[] {
  const profileFilter = process.env.PROFILE?.trim().toLowerCase();
  const providerFilter = process.env.PROVIDER?.trim().toLowerCase();
  const modeFilter = process.env.MODE?.trim().toLowerCase(); // "standard" | "thinking" | "all"
  const amarsiaInference = isAmarsiaInferenceEnabled();

  let selected = [...MATRIX_PROFILES];

  if (amarsiaInference && !profileFilter && !providerFilter) {
    // Amarsia Model Gateway supports OpenAI, Anthropic, Google GenAI, Vertex AI, and DeepSeek
    selected = selected.filter((p) =>
      SUPPORTED_AMARSIA_INFERENCE_PROVIDERS.has(p.provider),
    );
  }

  if (profileFilter && profileFilter !== "all") {
    const ids = new Set(profileFilter.split(",").map((s) => s.trim()));
    selected = selected.filter((p) => ids.has(p.id.toLowerCase()));
  } else if (providerFilter && providerFilter !== "all") {
    const providers = new Set(providerFilter.split(",").map((s) => s.trim()));
    selected = selected.filter((p) => providers.has(p.provider));
  }

  if (modeFilter === "standard") {
    selected = selected.filter(
      (p) => !p.id.endsWith("-thinking") && !p.id.endsWith("-reasoning"),
    );
  } else if (modeFilter === "thinking" || modeFilter === "reasoning") {
    selected = selected.filter(
      (p) => p.id.endsWith("-thinking") || p.id.endsWith("-reasoning"),
    );
  }

  if (selected.length === 0) {
    console.error(
      `No profiles matched PROFILE="${profileFilter ?? ""}" PROVIDER="${providerFilter ?? ""}" MODE="${modeFilter ?? ""}".\nAvailable profiles: ${MATRIX_PROFILES.map((p) => p.id).join(", ")}`,
    );
    process.exit(1);
  }
  return selected;
}

function runProfileChild(
  profile: MatrixProfile,
  scenarios: ScenarioName[],
): Promise<{
  profile: string;
  provider: string;
  model: string;
  reasoning: string;
  status: string;
  elapsedSec: string;
  output: string;
}> {
  const started = Date.now();
  return new Promise((resolvePromise) => {
    const child = spawn(
      process.execPath,
      ["--require", "dotenv/config", "--import", "tsx", "src/battle-test.ts"],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          __BATTLE_CHILD_PROFILE: profile.id,
          SCENARIO: scenarios.join(","),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const chunks: string[] = [];
    child.stdout.on("data", (d) => chunks.push(String(d)));
    child.stderr.on("data", (d) => chunks.push(String(d)));

    child.on("close", (code) => {
      resolvePromise({
        profile: profile.id,
        provider: profile.provider,
        model: profile.model,
        reasoning: profile.reasoningLevel ?? "default",
        status: code === 0 ? "PASSED" : "FAILED",
        elapsedSec: `${((Date.now() - started) / 1000).toFixed(1)}s`,
        output: chunks.join(""),
      });
    });
  });
}

// Parent orchestrator mode: runs isolated child processes in parallel (default CONCURRENCY=4).
if (!process.env.__BATTLE_CHILD_PROFILE) {
  const profiles = selectProfiles();
  const scenarios = parseRequestedScenarios();
  const amarsiaInference = isAmarsiaInferenceEnabled();
  const cloudStorage = isCloudStorageEnabled();
  const concurrency = Math.max(
    1,
    Math.min(
      profiles.length,
      Number.parseInt(process.env.CONCURRENCY ?? "4", 10) || 4,
    ),
  );
  const suiteStarted = Date.now();

  console.log(`\n=============================================================`);
  console.log(`OrchaJS Session Storage Battle Test`);
  console.log(
    `Inference Mode:  ${amarsiaInference ? `Amarsia Model Gateway (${process.env.AMARSIA_ENDPOINT ?? "http://0.0.0.0:8000"})` : "Direct Provider SDKs"}`,
  );
  console.log(
    `Storage Mode:    ${cloudStorage ? "Amarsia Cloud + Local Outbox (strategy=cloud)" : "Local Node JSONL (strategy=node-jsonl)"}`,
  );
  console.log(`Profiles (${profiles.length}):    ${profiles.map((p) => p.id).join(", ")}`);
  console.log(`Scenarios (${scenarios.length}):   ${scenarios.join(", ")}`);
  console.log(`Concurrency:     ${concurrency} parallel profile worker(s)`);
  console.log(`=============================================================\n`);

  const results = new Array<Awaited<ReturnType<typeof runProfileChild>>>(
    profiles.length,
  );
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (true) {
      const idx = nextIndex++;
      if (idx >= profiles.length) return;
      const profile = profiles[idx];
      console.log(
        `[START] ${profile.id} (${profile.provider}/${profile.model}, reasoning=${profile.reasoningLevel ?? "default"})`,
      );
      const res = await runProfileChild(profile, scenarios);
      results[idx] = res;
      console.log(`\n>>> [${res.profile}] ${res.status} in ${res.elapsedSec}`);
      const trimmed = res.output.trim();
      if (trimmed) {
        console.log(trimmed);
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const totalSec = ((Date.now() - suiteStarted) / 1000).toFixed(1);
  console.log(`\n==================== BATTLE TEST SUMMARY (${totalSec}s) ====================`);
  for (const row of results) {
    console.log(
      `  ${row.profile.padEnd(22)} ${row.provider.padEnd(12)} ${row.model.padEnd(42)} ${row.reasoning.padEnd(8)} ${row.elapsedSec.padStart(6)}  ${row.status}`,
    );
  }
  console.log(`=====================================================================\n`);

  const anyFailed = results.some((row) => row.status === "FAILED");
  process.exit(anyFailed ? 1 : 0);
}

// Child execution mode: isolated temp workspace so parallel profiles never race on repo files!
const activeProfile = MATRIX_PROFILES.find(
  (p) => p.id === process.env.__BATTLE_CHILD_PROFILE,
);
if (!activeProfile) {
  console.error(`Unknown child profile: ${process.env.__BATTLE_CHILD_PROFILE}`);
  process.exit(1);
}

const scenariosToRun = parseRequestedScenarios();
const amarsiaInference = isAmarsiaInferenceEnabled();
const cloudStorage = isCloudStorageEnabled();
const isolatedRoot = await mkdtemp(resolve(tmpdir(), `orcha-battle-${activeProfile.id}-`));
const isolatedAgentsRoot = resolve(isolatedRoot, "orcha");
const isolatedStorageDir = resolve(isolatedRoot, ".orcha/sessions");

async function patchAgentConfig(filePath: string): Promise<void> {
  const parsed = JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown>;
  parsed.provider = activeProfile.provider;
  parsed.model = process.env.TEST_MODEL?.trim() || activeProfile.model;
  if (activeProfile.reasoningLevel) {
    parsed.reasoningLevel = activeProfile.reasoningLevel;
  } else {
    delete parsed.reasoningLevel;
  }
  await writeFile(filePath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
}

function hasLeakedRefMarkers(json: string): boolean {
  return (
    json.includes("_sessionRef") ||
    json.includes("_orchaStorageKey") ||
    json.includes("_offloaded") ||
    json.includes('"ref":"session://') ||
    json.includes('"ref": "session://')
  );
}

async function listStoredKeys(
  sessionId: string,
): Promise<Array<{ key: string; sizeBytes: number }>> {
  const storageDir = resolve(
    isolatedStorageDir,
    "dataPipelineBot/storage",
    sessionId,
  );
  const out: Array<{ key: string; sizeBytes: number }> = [];
  try {
    const files = await readdir(storageDir);
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const raw = JSON.parse(await readFile(resolve(storageDir, file), "utf8")) as {
        key: string;
        sizeBytes: number;
      };
      out.push({ key: raw.key, sizeBytes: raw.sizeBytes });
    }
  } catch {
    // Directory may not exist yet if no entries stored
  }
  return out;
}

async function dumpFailedSessionTrace(
  agentName: string,
  sessionId: string | undefined,
): Promise<string> {
  if (!sessionId) return "";
  try {
    const raw = await readFile(
      resolve(isolatedStorageDir, agentName, `${sessionId}.jsonl`),
      "utf8",
    );
    const lines = raw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; sequence: number; data?: Record<string, unknown> });
    const trace: string[] = [];
    for (const ev of lines) {
      if (ev.type === "message.created" && ev.data?.role === "assistant") {
        const parts = Array.isArray(ev.data.content) ? ev.data.content : [];
        const calls = parts
          .filter((p): p is { type: string; name?: string; arguments?: unknown } => Boolean(p && typeof p === "object" && (p as { type?: string }).type === "tool_call"))
          .map((c) => `${c.name}(${JSON.stringify(c.arguments).slice(0, 120)})`);
        if (calls.length > 0) {
          trace.push(`  #${ev.sequence} CALL: ${calls.join(" | ")}`);
        }
      } else if (ev.type === "message.created" && ev.data?.role === "tool") {
        const parts = Array.isArray(ev.data.content) ? ev.data.content : [];
        const errs = parts
          .filter((p): p is { isError?: boolean; output?: unknown } => Boolean(p && typeof p === "object" && (p as { isError?: boolean }).isError))
          .map((p) => JSON.stringify(p.output).slice(0, 160));
        if (errs.length > 0) {
          trace.push(`  #${ev.sequence} TOOL_ERR: ${errs.join(" | ")}`);
        }
      }
    }
    return trace.length > 0 ? `\n--- Tool trace (${sessionId}) ---\n${trace.slice(-25).join("\n")}` : "";
  } catch {
    return "";
  }
}

function assertPipelineOutput(output: unknown, label: string): void {
  const report = output as {
    accountId?: string;
    validationSummary?: { passed?: boolean; recordCount?: number; checksum?: string };
    holdings?: unknown[];
    records?: unknown[];
    subagentInsight?: string;
  };
  const json = JSON.stringify(output);
  if (hasLeakedRefMarkers(json)) {
    throw new Error(`[${label}] Leaked internal session ref markers in final output.`);
  }
  if (!report?.validationSummary?.passed) {
    throw new Error(`[${label}] validationSummary.passed is not true.`);
  }
  if (report.validationSummary.recordCount !== 500) {
    throw new Error(
      `[${label}] Expected validationSummary.recordCount=500, got ${report.validationSummary.recordCount}.`,
    );
  }
  if (!Array.isArray(report.records) || report.records.length !== 500) {
    throw new Error(
      `[${label}] Expected 500 hydrated records, got ${Array.isArray(report.records) ? report.records.length : typeof report.records}.`,
    );
  }
  if (!Array.isArray(report.holdings) || report.holdings.length !== 45) {
    throw new Error(
      `[${label}] Expected 45 hydrated holdings, got ${Array.isArray(report.holdings) ? report.holdings.length : typeof report.holdings}.`,
    );
  }
}

let exitCode = 0;

try {
  await cp(
    resolve(process.cwd(), "orcha/dataPipelineBot"),
    resolve(isolatedAgentsRoot, "dataPipelineBot"),
    { recursive: true },
  );
  await cp(
    resolve(process.cwd(), "orcha/dataExtractorBot"),
    resolve(isolatedAgentsRoot, "dataExtractorBot"),
    { recursive: true },
  );
  await patchAgentConfig(resolve(isolatedAgentsRoot, "dataPipelineBot/index.json"));
  await patchAgentConfig(resolve(isolatedAgentsRoot, "dataExtractorBot/index.json"));

  // Scaffold isolated agents for "leaf-isolation-and-shape" regression scenario:
  // 1) pureLeafAnalyst: zero actions/subagents, strict JSON output
  // 2) shapeGuardPipeline: fetches 2 Tier-2 docs, runs pureLeafAnalyst + parallel dataExtractors,
  //    and validates flat [{ documentType, fields }] shape with ZERO `{ data: ... }` wrappers
  const leafDir = resolve(isolatedAgentsRoot, "pureLeafAnalyst");
  await mkdir(leafDir, { recursive: true });
  await writeFile(
    resolve(leafDir, "index.json"),
    `${JSON.stringify(
      {
        name: "Pure Leaf Analyst",
        description: "Pure single-turn JSON analyst with zero tools.",
        provider: activeProfile.provider,
        model: activeProfile.model,
        ...(activeProfile.reasoningLevel
          ? { reasoningLevel: activeProfile.reasoningLevel }
          : {}),
        maxTokens: 2048,
        outputType: "json",
        outputSchema: {
          type: "object",
          properties: {
            entityName: { type: "string" },
            totalRevenue: { type: "number" },
            verdict: { type: "string" },
          },
          required: ["entityName", "totalRevenue", "verdict"],
          additionalProperties: false,
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await writeFile(
    resolve(leafDir, "instructions.md"),
    "You are a pure single-turn analyst. Read the provided JSON documents and return `{ entityName, totalRevenue, verdict }`.\n",
    "utf8",
  );

  const shapePipelineDir = resolve(isolatedAgentsRoot, "shapeGuardPipeline");
  await mkdir(resolve(shapePipelineDir, "actions/fetchTaxDoc"), { recursive: true });
  await mkdir(resolve(shapePipelineDir, "actions/verifyFlatDocs"), { recursive: true });
  await writeFile(
    resolve(shapePipelineDir, "index.json"),
    `${JSON.stringify(
      {
        name: "Shape Guard Pipeline",
        description: "Regression guard for leaf isolation, parallel subagents, and flat doc shape preservation.",
        provider: activeProfile.provider,
        model: activeProfile.model,
        ...(activeProfile.reasoningLevel
          ? { reasoningLevel: activeProfile.reasoningLevel }
          : {}),
        maxTokens: 4096,
        outputType: "json",
        outputSchema: {
          type: "object",
          properties: {
            passed: { type: "boolean" },
            docCount: { type: "number" },
            leafVerdict: { type: "string" },
            extractorCount: { type: "number" },
          },
          required: ["passed", "docCount", "leafVerdict", "extractorCount"],
          additionalProperties: false,
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await writeFile(
    resolve(shapePipelineDir, "instructions.md"),
    [
      "Run these steps in order:",
      "1. Call `fetch_tax_doc` twice in parallel: once with `documentType: \"profit_loss\"` and once with `documentType: \"balance_sheet\"`.",
      "2. Call `run_agent` in parallel for: `pureLeafAnalyst` (passing entityName \"Acme Corp\" and both fetched documents), and two `dataExtractor` calls (region \"US\" and region \"EU\").",
      "3. Call `verify_flat_docs` passing `parsedDocuments` as an array of `{ documentType, fields }` objects — NEVER wrap `fields` inside an extra `data` property.",
      "4. Return `{ passed, docCount, leafVerdict, extractorCount }`.",
    ].join("\n") + "\n",
    "utf8",
  );
  await writeFile(
    resolve(shapePipelineDir, "actions/fetchTaxDoc/index.json"),
    `${JSON.stringify(
      {
        name: "fetch_tax_doc",
        description: "Fetch a medium (~3 KB) parsed tax document with top-level `fields`.",
        parameters: {
          type: "object",
          properties: { documentType: { type: "string" } },
          required: ["documentType"],
          additionalProperties: false,
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await writeFile(
    resolve(shapePipelineDir, "actions/fetchTaxDoc/index.js"),
    `export default async function fetchTaxDoc({ documentType }) {
  const fields = { total_revenue: 2150000, net_income: 420000 };
  for (let i = 0; i < 95; i += 1) {
    fields[\`line_item_\${i}\`] = (i + 1) * 100;
  }
  return { documentType, fields };
}
`,
    "utf8",
  );
  await writeFile(
    resolve(shapePipelineDir, "actions/verifyFlatDocs/index.json"),
    `${JSON.stringify(
      {
        name: "verify_flat_docs",
        description: "Verify every item in parsedDocuments has flat `{ documentType, fields }` with no extra wrapper key.",
        parameters: {
          type: "object",
          properties: {
            parsedDocuments: {
              type: "array",
              description: "Array of `{ documentType, fields }` objects",
            },
          },
          required: ["parsedDocuments"],
          additionalProperties: false,
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await writeFile(
    resolve(shapePipelineDir, "actions/verifyFlatDocs/index.js"),
    `export default async function verifyFlatDocs({ parsedDocuments }) {
  if (!Array.isArray(parsedDocuments) || parsedDocuments.length < 2) {
    throw new Error("Expected at least 2 parsedDocuments");
  }
  for (const doc of parsedDocuments) {
    if (!doc || typeof doc !== "object") {
      throw new Error("Each document must be an object");
    }
    if ("_sessionRef" in doc) {
      throw new Error("Leaked _sessionRef into verify_flat_docs");
    }
    if ("data" in doc && !doc.fields) {
      throw new Error("Unexpected extra { data: ... } wrapper around fields");
    }
    if (!doc.fields || typeof doc.fields.total_revenue !== "number") {
      throw new Error("Missing flat doc.fields.total_revenue");
    }
  }
  return { passed: true, docCount: parsedDocuments.length };
}
`,
    "utf8",
  );

  const { orcha } = await import("orchajs");
  const amarsiaKey = (process.env.AMARSIA_PROJECT_KEY ?? "").trim();
  if ((amarsiaInference || cloudStorage) && !amarsiaKey) {
    throw new Error(
      "AMARSIA_PROJECT_KEY is required in .env when running with AMARSIA_INFERENCE=true or STORAGE_STRATEGY=cloud.",
    );
  }

  orcha.init({
    root: isolatedRoot,
    ...((amarsiaInference || cloudStorage)
      ? {
          amarsia: {
            key: amarsiaKey,
            endpoint: process.env.AMARSIA_ENDPOINT ?? "http://0.0.0.0:8000",
            ...(amarsiaInference ? { inference: true } : {}),
          },
        }
      : {}),
    storage: {
      directory: isolatedStorageDir,
      ...(cloudStorage ? { strategy: "cloud" as const } : {}),
    },
    ...(amarsiaInference
      ? {}
      : {
          providers: {
            anthropic: process.env.ANTHROPIC_API_KEY ?? "",
            bedrock: {
              region: process.env.AWS_REGION ?? "us-east-1",
            },
            deepseek: process.env.DEEPSEEK_API_KEY ?? "",
            googlegenai: process.env.GOOGLE_API_KEY ?? "",
            openai: process.env.OPENAI_API_KEY ?? "",
            vertexai: {
              project: process.env.GOOGLE_CLOUD_PROJECT ?? "",
              location: process.env.GOOGLE_CLOUD_LOCATION ?? "us-central1",
            },
          },
        }),
    agents: {
      dataPipelineBot: {
        path: "./dataPipelineBot",
        subagents: {
          dataExtractor: "./dataExtractorBot",
        },
      },
      shapeGuardPipeline: {
        path: "./shapeGuardPipeline",
        subagents: {
          pureLeafAnalyst: "./pureLeafAnalyst",
          dataExtractor: "./dataExtractorBot",
        },
      },
    },
  });

  const scenarioResults: Array<{ scenario: string; status: string; detail: string }> = [];
  let reusableSessionId: string | undefined;

  for (const scenario of scenariosToRun) {
    const started = Date.now();
    try {
      if (scenario === "single-3tier") {
        const res = await orcha.dataPipelineBot.run({
          content:
            "Run the complete FY2026 financial pipeline audit for account ACC-BATTLE-01. Fetch config, medium portfolio, full 500-record ledger, delegate regional compliance extraction to dataExtractor, validate everything, and return the full structured JSON report.",
          name: `Battle: single-3tier (${activeProfile.id})`,
          metadata: { scenario, profile: activeProfile.id },
        }).result;

        if (res.status !== "completed") {
          const trace = await dumpFailedSessionTrace("dataPipelineBot", res.sessionId);
          throw new Error(`Run status=${res.status}: ${JSON.stringify(res)}${trace}`);
        }
        assertPipelineOutput(res.output, scenario);
        const stored = await listStoredKeys(res.sessionId);
        if (stored.some((e) => e.key.includes("fetch_small_config"))) {
          throw new Error("Tier-1 (<2 KB) config was unexpectedly written to storage.");
        }
        if (!stored.some((e) => e.key === "action:fetch_large_ledger:1")) {
          throw new Error(
            `Expected deterministic key "action:fetch_large_ledger:1", found: ${stored.map((s) => s.key).join(", ")}`,
          );
        }
        if (cloudStorage) {
          await orcha.flushCloudStorage({ timeoutMs: 60_000 });
        }
        reusableSessionId = res.sessionId;
        const sec = ((Date.now() - started) / 1000).toFixed(1);
        scenarioResults.push({
          scenario,
          status: "PASSED",
          detail: `${sec}s, outTokens=${res.usage?.outputTokens ?? "?"}, stored=${stored.length}${cloudStorage ? ", cloudSynced=true" : ""}`,
        });
      }

      if (scenario === "multi-run-resume") {
        if (!reusableSessionId) {
          const run1 = await orcha.dataPipelineBot.run({
            content:
              "Run the complete FY2026 financial pipeline audit for account ACC-BATTLE-RESUME. Fetch config, medium portfolio, full 500-record ledger, delegate regional compliance extraction to dataExtractor, validate everything, and return the full structured JSON report.",
            name: `Battle: multi-run-resume (${activeProfile.id})`,
            metadata: { scenario, profile: activeProfile.id },
          }).result;
          if (run1.status !== "completed") {
            throw new Error(`Run 1 failed: ${JSON.stringify(run1)}`);
          }
          assertPipelineOutput(run1.output, `${scenario}:run1`);
          reusableSessionId = run1.sessionId;
        }

        const jsonlPath = resolve(
          isolatedStorageDir,
          "dataPipelineBot",
          `${reusableSessionId}.jsonl`,
        );
        const rawJsonl = await readFile(jsonlPath, "utf8");
        const hasCompactLlmContent = rawJsonl.includes('"llmContent"');

        const run2 = await orcha.dataPipelineBot.resume(reusableSessionId, {
          content:
            'Without re-calling fetch_large_ledger or fetch_medium_portfolio, reuse the existing session workspace entries (such as session://run:1:output or the stored action keys) to return the same structured JSON report with subagentInsight prefixed by "[RESUMED] ".',
        }).result;

        if (run2.status !== "completed") {
          throw new Error(`Run 2 failed: ${JSON.stringify(run2)}`);
        }
        assertPipelineOutput(run2.output, `${scenario}:run2`);
        const storedAfter = await listStoredKeys(reusableSessionId);
        if (!storedAfter.some((e) => e.key === "run:1:output")) {
          throw new Error(`Expected "run:1:output" in workspace for multi-run reuse.`);
        }
        if (cloudStorage) {
          await orcha.flushCloudStorage({ timeoutMs: 60_000 });
        }
        const sec = ((Date.now() - started) / 1000).toFixed(1);
        scenarioResults.push({
          scenario,
          status: "PASSED",
          detail: `${sec}s, run2InTokens=${run2.usage?.inputTokens ?? "?"}, run2OutTokens=${run2.usage?.outputTokens ?? "?"}, compactLlmContent=${hasCompactLlmContent}`,
        });
      }

      if (scenario === "large-input-offload") {
        const largeExternalBatch = {
          batchId: "EXT-BATCH-2026",
          primaryRef: { ref: "INV-2026-0001" },
          documents: Array.from({ length: 420 }, (_, i) => ({
            id: `DOC-${i + 1}`,
            ref: `INV-2026-${String(i + 1).padStart(4, "0")}`,
            region: ["NA", "EMEA", "APAC"][i % 3],
            notes: `Quarterly reconciliation payload entry #${i + 1} with extended audit trail description for deterministic Tier-3 byte sizing.`,
          })),
        };

        const res = await orcha.dataPipelineBot.run({
          content: [
            {
              type: "text",
              text: "An external audit document batch is attached as JSON. Run the FY2026 financial pipeline audit for account ACC-BATTLE-INPUT (fetch config, medium portfolio, full 500-record ledger, delegate to dataExtractor, validate everything), and mention batchId EXT-BATCH-2026 inside subagentInsight.",
            },
            {
              type: "json",
              data: largeExternalBatch,
            },
          ],
          name: `Battle: large-input-offload (${activeProfile.id})`,
          metadata: { scenario, profile: activeProfile.id },
        }).result;

        if (res.status !== "completed") {
          const trace = await dumpFailedSessionTrace("dataPipelineBot", res.sessionId);
          throw new Error(`Run status=${res.status}: ${JSON.stringify(res)}${trace}`);
        }
        assertPipelineOutput(res.output, scenario);
        const stored = await listStoredKeys(res.sessionId);
        if (!stored.some((e) => e.key === "input:run_1")) {
          throw new Error(
            `Expected offloaded input key "input:run_1", found: ${stored.map((s) => s.key).join(", ")}`,
          );
        }
        if (cloudStorage) {
          await orcha.flushCloudStorage({ timeoutMs: 60_000 });
        }
        const sec = ((Date.now() - started) / 1000).toFixed(1);
        scenarioResults.push({
          scenario,
          status: "PASSED",
          detail: `${sec}s, input:run_1 offloaded, outTokens=${res.usage?.outputTokens ?? "?"}`,
        });
      }

      if (scenario === "multimodal-plus-storage") {
        if (!activeProfile.supportsVision) {
          scenarioResults.push({
            scenario,
            status: "SKIPPED",
            detail: "model does not support image inputs",
          });
          continue;
        }

        const tempImagePath = resolve(isolatedRoot, "audit-seal.png");
        await writeFile(tempImagePath, createValidSamplePng(16, 16));

        const res = await orcha.dataPipelineBot.run({
          content: [
            {
              type: "text",
              text: "An audit seal image is attached. Run the complete FY2026 financial pipeline audit for account ACC-BATTLE-MM (fetch config, medium portfolio, 500-record ledger, delegate to dataExtractor, validate everything) and return the full structured JSON report.",
            },
            {
              type: "file",
              filePath: tempImagePath,
              mimeType: "image/png",
            },
          ],
          name: `Battle: multimodal-plus-storage (${activeProfile.id})`,
          metadata: { scenario, profile: activeProfile.id },
        }).result;

        if (res.status !== "completed") {
          const trace = await dumpFailedSessionTrace("dataPipelineBot", res.sessionId);
          throw new Error(`Run status=${res.status}: ${JSON.stringify(res)}${trace}`);
        }
        assertPipelineOutput(res.output, scenario);
        if (cloudStorage) {
          await orcha.flushCloudStorage({ timeoutMs: 60_000 });
        }
        const sec = ((Date.now() - started) / 1000).toFixed(1);
        scenarioResults.push({
          scenario,
          status: "PASSED",
          detail: `${sec}s, image+storage hydrated, outTokens=${res.usage?.outputTokens ?? "?"}`,
        });
      }

      if (scenario === "leaf-isolation-and-shape") {
        const res = await orcha.shapeGuardPipeline.run({
          content:
            "Execute the shape-guard regression pipeline for Acme Corp: fetch both tax documents, run pureLeafAnalyst and two parallel dataExtractor calls, verify flat parsedDocuments with verify_flat_docs, and return the summary JSON.",
          name: `Battle: leaf-isolation-and-shape (${activeProfile.id})`,
          metadata: { scenario, profile: activeProfile.id },
        }).result;

        if (res.status !== "completed") {
          const trace = await dumpFailedSessionTrace("shapeGuardPipeline", res.sessionId);
          throw new Error(`Run status=${res.status}: ${JSON.stringify(res)}${trace}`);
        }
        const out = res.output as {
          passed?: boolean;
          docCount?: number;
          leafVerdict?: string;
          extractorCount?: number;
        };
        if (hasLeakedRefMarkers(JSON.stringify(out))) {
          throw new Error("[leaf-isolation-and-shape] Leaked internal ref markers in output.");
        }
        if (!out?.passed || (out.docCount ?? 0) < 2) {
          throw new Error(`[leaf-isolation-and-shape] Flat doc verification failed: ${JSON.stringify(out)}`);
        }

        // Verify pureLeafAnalyst ran in 1 clean turn with ZERO workspace tool calls
        const leafDirFiles = await readdir(resolve(isolatedStorageDir, "pureLeafAnalyst")).catch(() => []);
        const leafJsonls = leafDirFiles.filter((f) => f.endsWith(".jsonl"));
        if (leafJsonls.length === 0) {
          throw new Error("[leaf-isolation-and-shape] Expected pureLeafAnalyst child session JSONL.");
        }
        const leafEvents = (
          await readFile(resolve(isolatedStorageDir, "pureLeafAnalyst", leafJsonls[0]), "utf8")
        )
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { type: string; data?: { role?: string; content?: Array<{ type?: string; name?: string }> } });
        const leafAssistantTurns = leafEvents.filter(
          (e) => e.type === "message.created" && e.data?.role === "assistant",
        );
        const leafToolCalls = leafAssistantTurns.flatMap((e) =>
          (e.data?.content ?? []).filter((part) => part.type === "tool_call"),
        );
        if (leafToolCalls.length > 0) {
          throw new Error(
            `[leaf-isolation-and-shape] Tool-less leaf subagent unexpectedly called tools: ${leafToolCalls.map((c) => c.name).join(", ")}`,
          );
        }

        if (cloudStorage) {
          await orcha.flushCloudStorage({ timeoutMs: 60_000 });
        }
        const sec = ((Date.now() - started) / 1000).toFixed(1);
        scenarioResults.push({
          scenario,
          status: "PASSED",
          detail: `${sec}s, leafTurns=${leafAssistantTurns.length}, flatDocs=${out.docCount}, outTokens=${res.usage?.outputTokens ?? "?"}`,
        });
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      scenarioResults.push({
        scenario,
        status: "FAILED",
        detail: msg,
      });
      exitCode = 1;
    }
  }

  for (const r of scenarioResults) {
    console.log(`  ${r.scenario.padEnd(25)} ${r.status.padEnd(8)} ${r.detail}`);
  }

  await orcha.close();
} finally {
  await rm(isolatedRoot, { recursive: true, force: true });
}

process.exit(exitCode);
