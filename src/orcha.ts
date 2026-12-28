import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAmarsiaInferenceGenerator } from "./amarsia/inference.js";
import { generateProviderResponse } from "./providers/index.js";
import {
  setNativeRuntimeLoader,
  setSandboxRuntimeLoader,
} from "./runtime/actions/execute.js";
import { attachActionFiles } from "./runtime/action-files.js";
import { executeNativeAction } from "./runtime/actions/native.js";
import {
  getRegistryCompiler,
  setGlobalCompiledManifest,
} from "./runtime/compiler-hook.js";
import { createOrcha } from "./runtime/create-orcha.js";
import type { Orcha, OrchaClient } from "./runtime/create-orcha.js";
import {
  COMPILED_MANIFEST_PATH,
  PACKAGE_OUTPUT_DIRECTORY,
} from "./runtime/manifest-path.js";
import { setMcpClientFactory } from "./runtime/mcp/client.js";
import {
  importRuntimeModule,
  requireRuntimeModule,
} from "./runtime/node-module-loader.js";
import {
  setCloudSessionDataStoreFactory,
  setCloudSessionStoreFactory,
  setInferenceGeneratorFactory,
} from "./runtime/optional-features.js";
import { nodeRuntimePlatform } from "./runtime/platform-node.js";
import { CloudSessionDataStore, CloudSessionStore } from "./storage/cloud.js";
import type {
  CompiledBundle,
  OrchaInitConfiguration,
} from "./types.js";

export type { Orcha, OrchaClient };

setNativeRuntimeLoader(async () => ({ executeNativeAction }));
setSandboxRuntimeLoader(async () => {
  return importRuntimeModule<typeof import("./runtime/actions/sandbox.js")>([
    "orchajs",
    "runtime",
    "sandbox",
  ]);
});
setMcpClientFactory(async (server, credentials) => {
  const { createNodeMcpClient } = await importRuntimeModule<
    typeof import("./runtime/mcp/node-client.js")
  >(["orchajs", "runtime", "mcp-node"]);
  return createNodeMcpClient(server, credentials);
});
setInferenceGeneratorFactory(createAmarsiaInferenceGenerator);
setCloudSessionStoreFactory((options) => new CloudSessionStore(options));
setCloudSessionDataStoreFactory(
  (options) => new CloudSessionDataStore(options),
);

const NODE_ORCHA_SINGLETON_KEY = Symbol.for("orchajs.runtime");

function getSharedNodeOrcha(): OrchaClient {
  const globalRecord = globalThis as Record<
    symbol,
    OrchaClient | undefined
  >;
  if (!globalRecord[NODE_ORCHA_SINGLETON_KEY]) {
    globalRecord[NODE_ORCHA_SINGLETON_KEY] = createOrcha(
      (configuration) => {
        const projectRoot = resolve(
          configuration.root ??
            process.env.ORCHA_PROJECT_ROOT ??
            process.cwd(),
        );
        const compiler = getRegistryCompiler();
        if (process.env.ORCHA_COMPILING === "1" && compiler) {
          return compiler(configuration, projectRoot);
        }
        const precompiled = isPrecompiledRuntime();
        if (precompiled) {
          return loadCompiledManifest(projectRoot, configuration);
        }
        if (existsSync(resolve(projectRoot, "orcha"))) {
          return compileAtRuntime(configuration, projectRoot);
        }
        if (findCompiledManifest(projectRoot)) {
          return loadCompiledManifest(projectRoot, configuration);
        }
        throw new Error(
          'Orcha agents could not be found in "orcha/" and no precompiled manifest exists at ".orcha/dist/manifest.json". Run "npx orchajs init" or "npx orchajs build".',
        );
      },
      generateProviderResponse,
      nodeRuntimePlatform,
    );
  }
  return globalRecord[NODE_ORCHA_SINGLETON_KEY];
}

export const orcha: OrchaClient = getSharedNodeOrcha();

function isPrecompiledRuntime(): boolean {
  return (
    process.env.ORCHA_USE_BUILD === "1" ||
    process.env.NODE_ENV === "production" ||
    process.env.AWS_LAMBDA_FUNCTION_NAME !== undefined ||
    process.env.AWS_EXECUTION_ENV?.startsWith("AWS_Lambda_") === true
  );
}

function loadCompiledManifest(
  projectRoot: string,
  configuration: OrchaInitConfiguration,
): CompiledBundle {
  const manifestPath = findCompiledManifest(projectRoot);
  if (!manifestPath) {
    if (existsSync(resolve(projectRoot, "orcha"))) {
      return compileAtRuntime(configuration, projectRoot);
    }
    throw new Error(
      `ORCHA_PRODUCTION_BUNDLE_MISSING: "${resolve(projectRoot, COMPILED_MANIFEST_PATH)}" was not found. Run "npx orchajs build" after installing dependencies and before packaging. If the deployment reinstalls node_modules, also copy ".orcha/dist" into it.`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Orcha could not read the compiled manifest at "${manifestPath}". Run "npx orchajs build" again.`,
      { cause: error },
    );
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("schemaVersion" in parsed) ||
    parsed.schemaVersion !== 1 ||
    !("agents" in parsed) ||
    typeof parsed.agents !== "object" ||
    parsed.agents === null ||
    Array.isArray(parsed.agents)
  ) {
    throw new Error(
      `Orcha compiled manifest "${manifestPath}" is invalid. Run "npx orchajs build" again.`,
    );
  }

  const bundle = parsed as CompiledBundle;
  const registeredAgents = Object.keys(configuration.agents).sort();
  const compiledAgents = Object.keys(bundle.agents).sort();
  if (
    registeredAgents.length !== compiledAgents.length ||
    registeredAgents.some(
      (name, index) => name !== compiledAgents[index],
    )
  ) {
    if (
      !isPrecompiledRuntime() &&
      existsSync(resolve(projectRoot, "orcha"))
    ) {
      return compileAtRuntime(configuration, projectRoot);
    }
    throw new Error(
      `Orcha compiled manifest does not match the registered agents. Run "npx orchajs build" again. Expected [${registeredAgents.join(", ")}], found [${compiledAgents.join(", ")}].`,
    );
  }
  return attachActionFiles(bundle, dirname(manifestPath), projectRoot);
}

/** Finds build output in the project, then inside the installed package. */
function findCompiledManifest(projectRoot: string): string | undefined {
  const packageRoot = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "..",
  );
  return [
    resolve(projectRoot, COMPILED_MANIFEST_PATH),
    resolve(packageRoot, PACKAGE_OUTPUT_DIRECTORY, "manifest.json"),
  ].find((path) => existsSync(path));
}

function compileAtRuntime(
  configuration: OrchaInitConfiguration,
  projectRoot: string,
): CompiledBundle {
  const { compileNodeProject } = requireRuntimeModule<
    typeof import("./compiler/compile.js")
  >(["orchajs", "compiler"]);
  const { bundle, inlineBundle } = compileNodeProject(
    configuration.agents,
    projectRoot,
    configuration.actions?.runtime ?? "native",
  );
  setGlobalCompiledManifest(inlineBundle);
  return bundle;
}
