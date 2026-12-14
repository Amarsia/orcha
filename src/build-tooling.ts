import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import {
  detectPackageManager,
  installCommand,
  runPackageManager,
} from "./package-manager.js";

const versions = {
  esbuild: "^0.25.9",
  dotenv: "16.6.1",
  chokidar: "4.0.3",
} as const;

type Tool = keyof typeof versions;
type ToolModules = {
  esbuild: typeof import("esbuild");
  dotenv: typeof import("dotenv");
  chokidar: typeof import("chokidar");
};

interface PackageManifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  orchaManagedDependencies?: Tool[];
}

const compilerTools = ["esbuild", "dotenv"] as const;
const packageRequire = createRequire(import.meta.url);
const installations = new Map<string, Promise<void>>();

export function isLocalDevelopment(development = false): boolean {
  const lifecycle = process.env.npm_lifecycle_event;
  return (
    process.env.NODE_ENV !== "production" &&
    !process.env.CI &&
    !process.env.VERCEL &&
    (development ||
      process.env.NODE_ENV === "development" ||
      lifecycle === "dev" ||
      lifecycle === "predev")
  );
}

export async function prepareBuildTooling(
  projectRoot: string,
  options: { watch?: boolean; development?: boolean; setup?: boolean } = {},
): Promise<void> {
  if (!options.setup && !isLocalDevelopment(options.development)) {
    return;
  }

  const tools: readonly Tool[] = options.watch
    ? [...compilerTools, "chokidar"]
    : compilerTools;
  const packagePath = resolve(projectRoot, "package.json");
  if (!existsSync(packagePath)) {
    return;
  }
  const previous = installations.get(packagePath) ?? Promise.resolve();
  const installation = previous.catch(() => undefined).then(() =>
    installBuildTooling(packagePath, projectRoot, tools),
  );
  installations.set(packagePath, installation);
  try {
    await installation;
  } finally {
    if (installations.get(packagePath) === installation) {
      installations.delete(packagePath);
    }
  }
}

async function installBuildTooling(
  packagePath: string,
  projectRoot: string,
  tools: readonly Tool[],
): Promise<void> {
  const source = await readFile(packagePath, "utf8");
  const manifest = JSON.parse(source) as PackageManifest;
  const toAdd = tools.filter((name) => !manifest.dependencies?.[name]);
  const projectRequire = createRequire(packagePath);
  if (!toAdd.length && tools.every((name) => resolveTool(projectRequire, name))) {
    return;
  }

  let updated = source;
  if (toAdd.length) {
    const managed = new Set(
      Array.isArray(manifest.orchaManagedDependencies)
        ? manifest.orchaManagedDependencies
        : [],
    );
    const dependencies = (manifest.dependencies ??= {});
    for (const name of toAdd) {
      dependencies[name] = manifest.devDependencies?.[name] ?? versions[name];
      if (manifest.devDependencies) {
        delete manifest.devDependencies[name];
      }
      managed.add(name);
    }
    manifest.orchaManagedDependencies = [...managed].sort();
    const indent = source.match(/^[\t ]+(?=")/m)?.[0] ?? "  ";
    updated = `${JSON.stringify(manifest, null, indent)}\n`;
    await writeFile(packagePath, updated, "utf8");
  }

  const manager = detectPackageManager(projectRoot);
  const { command } = installCommand(manager, [], false);
  console.log(`[orcha] Installing app build dependencies with ${manager}: ${tools.join(", ")}`);
  try {
    const code = await runPackageManager(command, ["install"], { cwd: projectRoot });
    if (code !== 0) {
      throw new Error(`Could not install Orcha build dependencies (${manager} exited with ${code}).`);
    }
  } catch (error) {
    if (source !== updated && await readFile(packagePath, "utf8") === updated) {
      await writeFile(packagePath, source, "utf8");
    }
    throw error;
  }
}

export function loadBuildTool<T extends Tool>(
  name: T,
  projectRoot: string,
): ToolModules[T] {
  const projectRequire = createRequire(resolve(projectRoot, "package.json"));
  const path = resolveTool(projectRequire, name) ?? resolveTool(packageRequire, name);
  if (path) {
    return projectRequire(path) as ToolModules[T];
  }
  const manager = detectPackageManager(projectRoot);
  const { arguments: args } = installCommand(manager, [`${name}@${versions[name]}`], false);
  throw new Error(
    `Missing Orcha build dependency "${name}". Run your local dev command to set up build tooling, or run "${[manager, ...args].join(" ")}" in the app and commit package.json and the lockfile.`,
  );
}

function resolveTool(
  require: ReturnType<typeof createRequire>,
  name: Tool,
): string | undefined {
  try {
    return require.resolve(name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND") {
      throw error;
    }
    return undefined;
  }
}
