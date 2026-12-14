import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadBuildTool, prepareBuildTooling } from "./build-tooling.js";
import { compileRegistry } from "./compiler/compile.js";
import { loadProjectEnvironment } from "./env.js";
import { orcha } from "./orcha.js";
import {
  ensureCompiledMcpDependencies,
  ensureCompiledProviderDependencies,
  ensureSandboxDependencies,
  ensureSqliteDependencies,
} from "./providers/dependencies.js";
import { setRegistryCompiler } from "./runtime/compiler-hook.js";

export async function loadProject(projectRoot: string): Promise<void> {
  setRegistryCompiler((configuration, compilerProjectRoot) =>
    compileRegistry(
      configuration.agents,
      resolve(compilerProjectRoot, "orcha"),
      configuration.actions?.runtime ?? "native",
      "node",
    ),
  );
  const registryPath = resolve(projectRoot, "orcha/index.ts");
  if (!existsSync(registryPath)) {
    throw new Error('Missing "orcha/index.ts". Run "orchajs init" first.');
  }
  await prepareBuildTooling(projectRoot);
  const { build: bundleEntry } = loadBuildTool("esbuild", projectRoot);
  loadProjectEnvironment(projectRoot);
  const temporaryDirectory = resolve(projectRoot, ".orcha/.cli");
  const bundlePath = resolve(
    temporaryDirectory,
    `registry-${process.pid}-${Date.now()}.mjs`,
  );
  await mkdir(temporaryDirectory, { recursive: true });
  try {
    if (orcha.isInitialized()) {
      await orcha.close();
    }
    await bundleEntry({
      entryPoints: [registryPath],
      outfile: bundlePath,
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node18",
      packages: "external",
      logLevel: "silent",
    });
    const previousRoot = process.env.ORCHA_PROJECT_ROOT;
    const previousCompiling = process.env.ORCHA_COMPILING;
    process.env.ORCHA_PROJECT_ROOT = projectRoot;
    process.env.ORCHA_COMPILING = "1";
    try {
      await import(
        `${pathToFileURL(bundlePath).href}?time=${Date.now()}`
      );
    } finally {
      restoreEnvironment("ORCHA_PROJECT_ROOT", previousRoot);
      restoreEnvironment("ORCHA_COMPILING", previousCompiling);
    }
    if (!orcha.isInitialized()) {
      throw new Error(
        '"orcha/index.ts" must call orcha.init({ agents, ... }).',
      );
    }
    const compiledBundle = orcha.getCompiledBundle();
    if (!orcha.isInferenceEnabled()) {
      await ensureCompiledProviderDependencies(
        compiledBundle,
        projectRoot,
      );
    }
    await ensureCompiledMcpDependencies(compiledBundle, projectRoot);
    await ensureSandboxDependencies(compiledBundle, projectRoot);
    await ensureSqliteDependencies(
      orcha.isSqliteStorageEnabled(),
      projectRoot,
    );
  } finally {
    await rm(bundlePath, { force: true });
  }
}

function restoreEnvironment(
  name: string,
  value: string | undefined,
): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}
