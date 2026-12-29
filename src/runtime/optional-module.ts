/** Hidden from bundlers, and created on use so pages that forbid eval load. */
function dynamicImport(specifier: string): Promise<unknown> {
  const load = new Function("specifier", "return import(specifier)");
  return load(specifier) as Promise<unknown>;
}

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

function isNodeRuntime(): boolean {
  return (
    typeof process !== "undefined" &&
    typeof process.versions?.node === "string"
  );
}

function collectCandidateRoots(
  preferredRoots: readonly (string | undefined)[],
  dirname: (path: string) => string,
  resolve: (...segments: string[]) => string,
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

/**
 * Loads an optional package with zero top-level Node built-in imports so this
 * helper stays safe in browser and React Native bundles.
 *
 * Callers pass a literal `() => import("...")` callback as `directImport` so
 * bundlers (esbuild, Next.js, Turbopack, Webpack, Metro) can still statically
 * trace and bundle the package when an application uses that feature.
 *
 * If standard resolution fails in Node (for example under strict pnpm
 * isolation where `orchajs` intentionally declares no peerDependencies), this
 * falls back to resolving the package from the host application's root.
 */
export async function importOptionalModule<T>(
  specifier: string,
  directImport: () => Promise<T>,
  preferredRoots: readonly (string | undefined)[] = [],
): Promise<T> {
  try {
    return await directImport();
  } catch (originalError) {
    if (!isNodeRuntime() || !isModuleNotFoundError(originalError)) {
      throw originalError;
    }

    try {
      const [{ createRequire }, { dirname, resolve }, { pathToFileURL }] =
        (await Promise.all([
          dynamicImport("node:module"),
          dynamicImport("node:path"),
          dynamicImport("node:url"),
        ])) as [
          typeof import("node:module"),
          typeof import("node:path"),
          typeof import("node:url"),
        ];

      for (const root of collectCandidateRoots(
        preferredRoots,
        dirname,
        resolve,
      )) {
        try {
          const hostRequire = createRequire(resolve(root, "package.json"));
          const resolvedPath = hostRequire.resolve(specifier);
          return (await dynamicImport(pathToFileURL(resolvedPath).href)) as T;
        } catch {
          // Try next candidate host directory.
        }
      }
    } catch {
      // Preserve the original module-not-found error below.
    }

    throw originalError;
  }
}
