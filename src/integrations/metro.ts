import { resolve } from "node:path";
import { isLocalDevelopment, prepareBuildTooling } from "../build-tooling.js";
import {
  generatedBundlePath,
  queueRuntimeBuild,
  watchRuntimeTargets,
} from "./runtime-build.js";

export interface OrchaMetroOptions {
  projectRoot?: string;
  watch?: boolean;
}

interface MetroResolverContext {
  resolveRequest(
    context: MetroResolverContext,
    moduleName: string,
    platform: string | null,
  ): unknown;
}

interface MetroConfiguration {
  resolver?: {
    resolveRequest?: MetroResolverContext["resolveRequest"];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export async function withOrchaMetro<T extends MetroConfiguration>(
  configuration: T,
  options: OrchaMetroOptions = {},
): Promise<T> {
  const projectRoot = resolve(options.projectRoot ?? process.cwd());
  const watch = options.watch !== false && isLocalDevelopment(options.watch);
  if (watch) {
    await prepareBuildTooling(projectRoot, { watch, development: true });
  }
  await queueRuntimeBuild(projectRoot, "react-native");
  if (watch) {
    watchRuntimeTargets(projectRoot, ["react-native"]);
  }
  const existingResolver = configuration.resolver?.resolveRequest;

  return {
    ...configuration,
    resolver: {
      ...configuration.resolver,
      resolveRequest(context, moduleName, platform) {
        const requestedModule =
          moduleName === "orchajs"
            ? generatedBundlePath(projectRoot, "react-native")
            : moduleName;
        if (existingResolver) {
          return existingResolver(context, requestedModule, platform);
        }
        return context.resolveRequest(context, requestedModule, platform);
      },
    },
  };
}
