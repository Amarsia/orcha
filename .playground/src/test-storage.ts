import { execFileSync } from "node:child_process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

interface ProviderTarget {
  provider: "openai" | "anthropic" | "googlegenai" | "vertexai" | "bedrock" | "deepseek";
  model: string;
}

const PROVIDER_TARGETS: Record<string, ProviderTarget> = {
  openai: {
    provider: "openai",
    model: process.env.OPENAI_TEST_MODEL ?? "gpt-4.1-mini",
  },
  anthropic: {
    provider: "anthropic",
    model: process.env.ANTHROPIC_TEST_MODEL ?? "claude-sonnet-4-6",
  },
  googlegenai: {
    provider: "googlegenai",
    model: process.env.GOOGLE_TEST_MODEL ?? "gemini-2.5-flash",
  },
  vertexai: {
    provider: "vertexai",
    model: process.env.VERTEX_TEST_MODEL ?? "gemini-2.5-flash",
  },
  bedrock: {
    provider: "bedrock",
    model:
      process.env.BEDROCK_TEST_MODEL ??
      "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
  },
  deepseek: {
    provider: "deepseek",
    model: process.env.DEEPSEEK_TEST_MODEL ?? "deepseek-chat",
  },
};

const requested = (process.env.PROVIDER ?? "googlegenai").trim().toLowerCase();

if (requested === "all") {
  const results: Array<{ provider: string; model: string; status: string }> = [];
  for (const [key, target] of Object.entries(PROVIDER_TARGETS)) {
    console.log(`\n========================================`);
    console.log(`Testing provider: ${key} (${target.model})`);
    console.log(`========================================`);
    try {
      execFileSync(
        process.execPath,
        ["--require", "dotenv/config", "--import", "tsx", "src/test-storage.ts"],
        {
          cwd: process.cwd(),
          stdio: "inherit",
          env: { ...process.env, PROVIDER: key },
        },
      );
      results.push({ provider: key, model: target.model, status: "PASSED" });
    } catch {
      results.push({ provider: key, model: target.model, status: "FAILED" });
    }
  }

  console.log("\n=== Multi-Provider Storage Matrix Summary ===");
  for (const row of results) {
    console.log(`  ${row.provider.padEnd(13)} ${row.model.padEnd(44)} ${row.status}`);
  }
  const anyFailed = results.some((row) => row.status === "FAILED");
  process.exit(anyFailed ? 1 : 0);
}

const target = PROVIDER_TARGETS[requested];
if (!target) {
  console.error(
    `Unknown PROVIDER="${requested}". Choose one of: ${Object.keys(PROVIDER_TARGETS).join(", ")}, all`,
  );
  process.exit(1);
}

const pipelineConfigPath = resolve(process.cwd(), "orcha/dataPipelineBot/index.json");
const extractorConfigPath = resolve(process.cwd(), "orcha/dataExtractorBot/index.json");
const originalPipelineConfig = await readFile(pipelineConfigPath, "utf8");
const originalExtractorConfig = await readFile(extractorConfigPath, "utf8");

async function patchAgentProvider(filePath: string, originalRaw: string): Promise<void> {
  const parsed = JSON.parse(originalRaw) as Record<string, unknown>;
  parsed.provider = target.provider;
  parsed.model = process.env.TEST_MODEL?.trim() || target.model;
  await writeFile(filePath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
}

let exitCode = 0;

try {
  await patchAgentProvider(pipelineConfigPath, originalPipelineConfig);
  await patchAgentProvider(extractorConfigPath, originalExtractorConfig);

  const { orcha } = await import("orchajs");
  await import("../orcha/index.js");

  const accountId = process.env.TEST_ACCOUNT_ID ?? "ACC-2026-HEAVY";
  const modelName = process.env.TEST_MODEL?.trim() || target.model;
  const startedAt = Date.now();

  console.log(`\nRunning dataPipelineBot on ${target.provider}/${modelName} for ${accountId}...\n`);

  const execution = orcha.dataPipelineBot.run({
    content: `Run the complete FY2026 financial pipeline audit for account ${accountId}. Fetch config, medium portfolio, full 500-record ledger, delegate regional compliance extraction to dataExtractor, validate everything, and return the full structured JSON report.`,
    name: `Heavy Data Pipeline Audit (${target.provider}/${modelName})`,
    metadata: { accountId, provider: target.provider, model: modelName, scenario: "3-tier-session-storage" },
  });

  const result = await execution.result;
  const elapsedMs = Date.now() - startedAt;

  if (result.status !== "completed") {
    console.error("Run did not complete:", JSON.stringify(result, null, 2));
    await orcha.close();
    exitCode = 1;
  } else {
    const output = result.output as {
      accountId: string;
      fiscalYear: number;
      config: Record<string, unknown>;
      validationSummary: {
        passed: boolean;
        recordCount: number;
        holdingCount: number;
        totalGrossAmount: number;
        flaggedCount: number;
        checksum: string;
      };
      subagentInsight: string;
      holdings: unknown[];
      records: unknown[];
    };

    const outputJson = JSON.stringify(output);
    const outputBytes = Buffer.byteLength(outputJson, "utf8");
    const storageDir = resolve(
      process.cwd(),
      ".orcha/sessions/dataPipelineBot/storage",
      result.sessionId,
    );

    const storedFiles: Array<{ file: string; key: string; sizeBytes: number }> = [];
    try {
      const files = await readdir(storageDir);
      for (const file of files) {
        if (!file.endsWith(".json")) continue;
        const raw = JSON.parse(await readFile(resolve(storageDir, file), "utf8")) as {
          key: string;
          sizeBytes: number;
        };
        storedFiles.push({ file, key: raw.key, sizeBytes: raw.sizeBytes });
      }
    } catch (error) {
      console.warn("Could not read storage directory:", storageDir, error);
    }

    const leakedRefMarkers =
      outputJson.includes("_sessionRef") ||
      outputJson.includes("_orchaStorageKey") ||
      outputJson.includes("_offloaded") ||
      outputJson.includes('"ref":"session://') ||
      outputJson.includes('"ref": "session://');

    console.log(`=== 3-Tier Session Storage Verification (${target.provider}/${modelName}) ===`);
    console.log(`Session ID:          ${result.sessionId}`);
    console.log(`Elapsed:             ${(elapsedMs / 1000).toFixed(2)}s`);
    console.log(`Output JSON size:    ${(outputBytes / 1024).toFixed(1)} KB`);
    console.log(`Token usage:         `, result.usage);
    console.log(`Validation passed:   ${output.validationSummary.passed}`);
    console.log(`Validated records:   ${output.validationSummary.recordCount}`);
    console.log(`Returned records:    ${output.records.length}`);
    console.log(`Returned holdings:   ${output.holdings.length}`);
    console.log(`Checksum:            ${output.validationSummary.checksum}`);
    console.log(`Subagent insight:    ${output.subagentInsight}`);
    console.log(`Zero ref leakage:    ${!leakedRefMarkers}`);
    console.log(`\nPersisted session storage entries (${storedFiles.length}):`);
    for (const entry of storedFiles) {
      const tier =
        entry.sizeBytes >= 64 * 1024
          ? "Tier 3 (offloaded >64 KB)"
          : "Tier 2 (inline + stored 2-64 KB)";
      console.log(`  - ${entry.key} (${(entry.sizeBytes / 1024).toFixed(1)} KB) -> ${tier}`);
    }

    const tier1Stored = storedFiles.some((e) => e.key.includes("fetch_small_config"));
    console.log(`\nTier 1 (<2 KB) skipped storage: ${!tier1Stored}`);
    console.log(`Session JSONL: .orcha/sessions/dataPipelineBot/${result.sessionId}.jsonl`);
    console.log(`Storage dir:   .orcha/sessions/dataPipelineBot/storage/${result.sessionId}/\n`);

    await orcha.close();

    if (
      !output.validationSummary.passed ||
      output.validationSummary.recordCount !== 500 ||
      output.records.length !== 500 ||
      output.holdings.length !== 45 ||
      leakedRefMarkers ||
      tier1Stored
    ) {
      console.error("VERIFICATION FAILED — check assertions above.");
      exitCode = 1;
    } else {
      console.log(`PASSED (${target.provider}/${modelName})!`);
    }
  }
} finally {
  await writeFile(pipelineConfigPath, originalPipelineConfig, "utf8");
  await writeFile(extractorConfigPath, originalExtractorConfig, "utf8");
}
process.exit(exitCode);
