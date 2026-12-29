import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Defined only by the CommonJS build.
declare const __ORCHA_COMMONJS__: boolean | undefined;

// These paths are only known at runtime. `turbopackIgnore` stops Turbopack
// from failing the build while trying to bundle them.
const runtimeRequire = createRequire(import.meta.url);
const runtimeImport = new Function(
  "specifier",
  "return import(specifier)",
) as (specifier: string) => Promise<Record<string, unknown>>;

function isModuleNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const code = (error as NodeJS.ErrnoException).code;
  return (
    code === "ERR_MODULE_NOT_FOUND" ||
    code === "MODULE_NOT_FOUND" ||
    error.message.includes("Cannot find package") ||
    error.message.includes("Cannot find module")
  );
}

function candidateHostRoots(
  preferredRoots: readonly (string | undefined)[] = [],
): string[] {
  const roots = new Set<string>();
  const add = (value: string | undefined) => {
    if (!value?.trim()) {
      return;
    }
    roots.add(resolve(value));
  };

  for (const root of preferredRoots) {
    add(root);
  }
  add(process.env.ORCHA_PROJECT_ROOT);
  try {
    add(process.cwd());
  } catch {
    // Ignore environments where process.cwd() is unavailable.
  }
  if (process.argv[1]) {
    add(dirname(process.argv[1]));
  }
  return [...roots];
}

function resolveFromHostRoots(
  specifier: string,
  preferredRoots: readonly (string | undefined)[] = [],
): string | undefined {
  for (const root of candidateHostRoots(preferredRoots)) {
    try {
      const hostRequire = createRequire(resolve(root, "package.json"));
      return hostRequire.resolve(specifier);
    } catch {
      // Try next candidate host directory.
    }
  }
  return undefined;
}

/**
 * Loads a Node-only package subpath without exposing it to consumer bundlers.
 * Callers pass path segments so no optional module specifier is statically
 * discoverable from the default package graph.
 */
export function requireRuntimeModule<T>(
  specifierSegments: string[],
): T {
  return runtimeRequire(/* turbopackIgnore: true */ specifierSegments.join("/")) as T;
}

/**
 * Loads an optional package subpath on demand, without exposing its specifier to
 * consumer bundlers. It stays in the module format that is already running:
 * import() from the CommonJS build would load a second, ESM copy of OrchaJS.
 */
export async function importRuntimeModule<T>(
  specifierSegments: string[],
): Promise<T> {
  if (typeof __ORCHA_COMMONJS__ !== "undefined") {
    return requireRuntimeModule<T>(specifierSegments);
  }
  return await runtimeImport(specifierSegments.join("/")) as T;
}

/** Loads a generated CommonJS file by absolute path, using Node's cache. */
export function requireFile<T>(path: string): T {
  return runtimeRequire(/* turbopackIgnore: true */ path) as T;
}

/**
 * Creates a require() that resolves from the application first, then from the
 * given file, so compiled actions use the application's own libraries.
 */
export function createHostRequire(
  projectRoot: string | undefined,
  filePath: string,
): NodeJS.Require {
  const fileRequire = createRequire(filePath);
  if (!projectRoot) {
    return fileRequire;
  }
  const projectRequire = createRequire(resolve(projectRoot, "package.json"));
  const resolveModule = (
    specifier: string,
    options?: { paths?: string[] },
  ): string => {
    try {
      return projectRequire.resolve(specifier, options);
    } catch (error) {
      if (!isModuleNotFoundError(error)) {
        throw error;
      }
      return fileRequire.resolve(specifier, options);
    }
  };
  return Object.assign(
    (specifier: string) => projectRequire(/* turbopackIgnore: true */ resolveModule(specifier)),
    projectRequire,
    { resolve: Object.assign(resolveModule, projectRequire.resolve) },
  ) as NodeJS.Require;
}

/**
 * Synchronously loads an optional Node dependency (e.g. `better-sqlite3`,
 * `esbuild`, `chokidar`), falling back to the host application's `node_modules`
 * under strict package managers such as pnpm when `orchajs` declares no
 * peerDependencies.
 */
export function requireOptionalModule<T>(
  specifier: string,
  preferredRoots: readonly (string | undefined)[] = [],
): T {
  try {
    return runtimeRequire(/* turbopackIgnore: true */ specifier) as T;
  } catch (originalError) {
    if (!isModuleNotFoundError(originalError)) {
      throw originalError;
    }
    const resolvedPath = resolveFromHostRoots(specifier, preferredRoots);
    if (!resolvedPath) {
      throw originalError;
    }
    return runtimeRequire(/* turbopackIgnore: true */ resolvedPath) as T;
  }
}

/**
 * Resolves the filesystem path of an optional package asset (such as
 * `@orchajs/playground-ui/*`), falling back to the host application's
 * `node_modules` under strict package managers such as pnpm.
 */
export function resolveOptionalAssetPath(
  specifier: string,
  preferredRoots: readonly (string | undefined)[] = [],
): string {
  try {
    return fileURLToPath(import.meta.resolve(specifier));
  } catch (originalError) {
    const resolvedPath = resolveFromHostRoots(specifier, preferredRoots);
    if (!resolvedPath) {
      throw originalError;
    }
    return resolvedPath;
  }
}
