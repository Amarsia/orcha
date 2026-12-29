import { isOrchaError, OrchaError } from "../errors.js";
import "../runtime/file-access-node.js";
import { importRuntimeModule } from "../runtime/node-module-loader.js";
import type { ProviderName } from "../types.js";
import {
  builtInProviderCatalog,
  isBuiltInProvider,
} from "./catalog.js";
import type {
  ProviderAdapter,
  ProviderResponseGenerator,
} from "./types.js";

export { isBuiltInProvider } from "./catalog.js";

const loadedProviders = new Map<
  ProviderName,
  Promise<ProviderAdapter>
>();

export const generateProviderResponse: ProviderResponseGenerator =
  async (name, configuration, request) => {
    try {
      const provider = await loadProvider(name);
      return await provider.generate(configuration, request);
    } catch (error) {
      throw wrapMissingProviderDependency(name, error);
    }
  };

function loadProvider(name: ProviderName): Promise<ProviderAdapter> {
  const existing = loadedProviders.get(name);
  if (existing) {
    return existing;
  }
  if (!isBuiltInProvider(name)) {
    throw new OrchaError(
      "provider_error",
      `Provider "${name}" is not implemented by this version of OrchaJS.`,
    );
  }

  const descriptor = builtInProviderCatalog[name];
  const moduleName = descriptor.moduleFile.replace(/\.js$/, "");
  const loading = importRuntimeModule<Record<string, unknown>>([
    "orchajs",
    "providers",
    moduleName,
  ])
    .then((module) => {
      const provider: unknown = module[descriptor.exportName];
      if (!isProviderAdapter(provider) || provider.name !== name) {
        throw new Error(
          `Provider module "${descriptor.moduleFile}" does not export "${descriptor.exportName}".`,
        );
      }
      return provider;
    })
    .catch((error: unknown) => {
      loadedProviders.delete(name);
      throw wrapMissingProviderDependency(name, error);
    });
  loadedProviders.set(name, loading);
  return loading;
}

function wrapMissingProviderDependency(
  name: ProviderName,
  error: unknown,
): unknown {
  if (isOrchaError(error)) {
    return error;
  }
  const dependency = missingProviderDependency(name, error);
  if (!dependency) {
    return error;
  }
  const nodeRequirement =
    dependency === "@google/genai"
      ? " Node.js 20 or newer is also required."
      : "";
  return new OrchaError(
    "provider_error",
    `Provider "${name}" requires the optional "${dependency}" package.${nodeRequirement} Install it in the application that uses this provider.`,
    { cause: error },
  );
}

function missingProviderDependency(
  name: ProviderName,
  error: unknown,
): string | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }
  if (
    name === "bedrock" &&
    error.message.includes("@aws-sdk/client-bedrock-runtime")
  ) {
    return "@aws-sdk/client-bedrock-runtime";
  }
  if (
    (name === "googlegenai" || name === "vertexai") &&
    error.message.includes("@google/genai")
  ) {
    return "@google/genai";
  }
  return undefined;
}

function isProviderAdapter(value: unknown): value is ProviderAdapter {
  return (
    typeof value === "object" &&
    value !== null &&
    "name" in value &&
    "generate" in value &&
    typeof value.generate === "function"
  );
}
