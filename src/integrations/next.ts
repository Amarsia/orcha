import { readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { isLocalDevelopment, prepareBuildTooling } from "../build-tooling.js";
import { COMPILED_MANIFEST_PATH } from "../runtime/manifest-path.js";
import {
  generatedBundlePath,
  queueRuntimeBuild,
  watchRuntimeTargets,
} from "./runtime-build.js";
import type { RuntimeBuildTarget } from "./runtime-build.js";
import type { CompiledAgentManifest, CompiledBundle } from "../types.js";
import { OrchaWebpackPlugin } from "./webpack.js";

export interface OrchaNextOptions {
  projectRoot?: string;
  /** Directory containing next.config when it differs from the Orcha project root. */
  nextProjectRoot?: string;
  watch?: boolean;
}

interface NextWebpackContext {
  isServer: boolean;
  nextRuntime?: string;
}

interface WebpackConfiguration {
  plugins?: unknown[];
  resolve?: {
    alias?: Record<string, unknown>;
  };
}

interface NextConfiguration {
  outputFileTracingIncludes?: Record<string, string[]>;
  turbopack?: {
    resolveAlias?: Record<string, unknown>;
    [key: string]: unknown;
  };
  webpack?: (
    configuration: WebpackConfiguration,
    context: NextWebpackContext,
  ) => WebpackConfiguration;
  [key: string]: unknown;
}

export async function withOrcha<T extends NextConfiguration>(
  configuration: T = {} as T,
  options: OrchaNextOptions = {},
): Promise<T> {
  const projectRoot = resolve(
    options.projectRoot ?? options.nextProjectRoot ?? process.cwd(),
  );
  const nextRoot = resolve(options.nextProjectRoot ?? projectRoot);
  const watch = options.watch !== false && isLocalDevelopment(options.watch);
  if (watch) {
    await prepareBuildTooling(projectRoot, { watch, development: true });
  }
  await queueRuntimeBuild(projectRoot, "browser");
  // Next.js can omit libraries it does not see imported, so keep them bundled.
  await queueRuntimeBuild(projectRoot, "node", { libraries: "bundled" });
  if (watch) {
    watchRuntimeTargets(projectRoot, ["browser", "node"], {
      libraries: "bundled",
    });
  }
  const traces = configuration.outputFileTracingIncludes;
  const tracedFiles = compiledFiles(projectRoot).map((path) => {
    const relativePath = relative(nextRoot, path).split(sep).join("/");
    return relativePath.startsWith("../") ? relativePath : `./${relativePath}`;
  });
  const existingWebpack = configuration.webpack;
  return {
    ...configuration,
    outputFileTracingIncludes: {
      ...traces,
      // Next applies this only to routes with a Node server trace.
      "/*": [...new Set([...(traces?.["/*"] ?? []), ...tracedFiles])],
    },
    turbopack: {
      ...configuration.turbopack,
      resolveAlias: {
        ...configuration.turbopack?.resolveAlias,
        orchajs: {
          browser: generatedBundlePath(projectRoot, "browser"),
        },
      },
    },
    webpack(webpackConfiguration, context) {
      const target = nextTarget(context);
      if (target === "node") {
        return existingWebpack
          ? existingWebpack(webpackConfiguration, context)
          : webpackConfiguration;
      }
      const plugin = new OrchaWebpackPlugin({
        projectRoot,
        target,
      });
      webpackConfiguration.resolve ??= {};
      webpackConfiguration.resolve.alias = {
        ...webpackConfiguration.resolve.alias,
        orchajs$: plugin.bundlePath,
      };
      webpackConfiguration.plugins = [
        ...(webpackConfiguration.plugins ?? []),
        plugin,
      ];
      return existingWebpack
        ? existingWebpack(webpackConfiguration, context)
        : webpackConfiguration;
    },
  } as T;
}

/** The manifest and every action file it references. */
function compiledFiles(projectRoot: string): string[] {
  const manifestPath = resolve(projectRoot, COMPILED_MANIFEST_PATH);
  const { agents } = JSON.parse(
    readFileSync(manifestPath, "utf8"),
  ) as CompiledBundle;
  const files = new Set([manifestPath]);
  const visit = (agent: CompiledAgentManifest): void => {
    for (const action of Object.values(agent.actions ?? {})) {
      if (action.file) {
        files.add(resolve(dirname(manifestPath), action.file));
      }
    }
    Object.values(agent.subagents ?? {}).forEach(visit);
  };
  Object.values(agents).forEach(visit);
  return [...files];
}

function nextTarget(context: NextWebpackContext): RuntimeBuildTarget {
  return context.isServer && context.nextRuntime !== "edge"
    ? "node"
    : "browser";
}
