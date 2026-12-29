import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";
import type { Metafile } from "esbuild";
import { mapBundleActions } from "../runtime/map-actions.js";
import { requireOptionalModule } from "../runtime/node-module-loader.js";
import type { CompiledActionManifest, CompiledBundle } from "../types.js";

/** Where an action was compiled from, keyed by its source hash. */
export interface ActionEntry {
  entryPath: string;
  metafile: Metafile;
  workingDirectory: string;
}

export type LibraryMode = "external" | "bundled";

export interface EmittedProject {
  /** Manifest whose local actions reference files instead of inline source. */
  bundle: CompiledBundle;
  /** File contents keyed by path relative to the output directory. */
  files: Map<string, string>;
  libraries: LibraryMode;
}

const ACTIONS_DIRECTORY = "actions";

/** Frameworks and packagers that can deploy without a full node_modules. */
const BUNDLING_DEPENDENCIES = [
  "next",
  "nuxt",
  "nitropack",
  "astro",
  "@sveltejs/kit",
  "@remix-run/dev",
  "@react-router/dev",
  "serverless-esbuild",
  "serverless-webpack",
  "wrangler",
];
const BUNDLING_SCRIPT =
  /\b(?:tsup|tsdown|esbuild|rollup|rolldown|webpack|rspack|parcel|ncc|pkgroll|unbuild|nitro|wrangler|bun build|vite build)\b/;

interface PackageManifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
}

/**
 * An app's minifier renames functions and classes. keepNames records each name
 * as a string, so an action that reads one behaves the same. It would add class
 * static blocks, which older browsers cannot parse, so those are lowered.
 */
export const KEEP_NAMES = {
  keepNames: true,
  supported: { "class-static-blocks": false },
};

export function loadEsbuildSync(): typeof import("esbuild").buildSync {
  try {
    return requireOptionalModule<typeof import("esbuild")>("esbuild").buildSync;
  } catch (error) {
    throw new Error(
      'Compiling local actions on the fly requires "esbuild". Install it with "npm install --save-dev esbuild" or run "npx orchajs build" before deploying.',
      { cause: error },
    );
  }
}

/**
 * Libraries stay in node_modules unless the project is packaged by a tool that
 * may leave them out, where a self-contained action file is the safe choice.
 */
export function detectLibraryMode(projectRoot: string): LibraryMode {
  const manifest = readPackageManifest(projectRoot);
  const installed = { ...manifest.dependencies, ...manifest.devDependencies };
  const usesBundler =
    BUNDLING_DEPENDENCIES.some((name) => name in installed) ||
    Object.entries(manifest.scripts ?? {}).some(
      ([name, script]) =>
        /^(?:pre|post)?(?:build|deploy)/.test(name) &&
        BUNDLING_SCRIPT.test(script),
    );
  return usesBundler ? "bundled" : "external";
}

export function emitActionFiles(options: {
  projectRoot: string;
  bundle: CompiledBundle;
  actionEntries: ReadonlyMap<string, ActionEntry>;
  libraries?: LibraryMode;
}): EmittedProject {
  const { projectRoot, bundle, actionEntries } = options;
  const libraries = options.libraries ?? detectLibraryMode(projectRoot);
  const files = new Map<string, string>();
  const declared = declaredDependencies(projectRoot);
  const emitted = new Map<string, { file: string; libraries: string[] }>();
  const emitAction = (
    action: CompiledActionManifest,
  ): CompiledActionManifest => {
    const { source, ...reference } = action;
    if (!source || !action.sourceHash) {
      return action;
    }
    let output = emitted.get(action.sourceHash);
    const fileName = `${ACTIONS_DIRECTORY}/${action.name}-${action.sourceHash.slice(0, 16)}`;
    // The sandbox evaluates source text, so its file is that text.
    if (!output && bundle.actionRuntime === "sandbox") {
      output = { file: `${fileName}.sandbox.js`, libraries: [] };
      files.set(output.file, source);
      emitted.set(action.sourceHash, output);
    }
    if (!output) {
      const entry = actionEntries.get(action.sourceHash);
      const external =
        entry && libraries === "external"
          ? selectExternalLibraries(entry, projectRoot, declared)
          : { packages: [], specifiers: [] };
      const code =
        entry && external.packages.length > 0
          ? bundleWithExternalLibraries(entry, external.packages)
          : source;
      output = {
        file: `${fileName}.cjs`,
        libraries: external.specifiers,
      };
      files.set(output.file, createActionModule(code));
      emitted.set(action.sourceHash, output);
    }
    return {
      ...reference,
      file: output.file,
      ...(output.libraries.length > 0 ? { libraries: output.libraries } : {}),
    };
  };
  return { bundle: mapBundleActions(bundle, emitAction), files, libraries };
}

/**
 * Writes action files before the manifest that references them. Stale files are
 * kept unless `clean` is set, because a running dev server may still load them.
 */
export function writeEmittedProject(
  directory: string,
  project: EmittedProject,
  options: { clean?: boolean; manifestFile?: string } = {},
): void {
  mkdirSync(directory, { recursive: true });
  for (const [file, contents] of project.files) {
    writeFileAtomically(resolve(directory, file), contents);
  }
  writeFileAtomically(
    resolve(directory, options.manifestFile ?? "manifest.json"),
    `${JSON.stringify(project.bundle)}\n`,
  );
  const actionsDirectory = resolve(directory, ACTIONS_DIRECTORY);
  if (options.clean && existsSync(actionsDirectory)) {
    for (const name of readdirSync(actionsDirectory)) {
      if (!project.files.has(`${ACTIONS_DIRECTORY}/${name}`)) {
        rmSync(resolve(actionsDirectory, name), { force: true });
      }
    }
  }
}

/** Replaces the file instead of editing it, so pnpm's shared store is safe. */
export function writeFileAtomically(path: string, contents: string): void {
  if (existsSync(path) && readFileSync(path, "utf8") === contents) {
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temporaryPath, contents, "utf8");
    renameSync(temporaryPath, path);
  } finally {
    rmSync(temporaryPath, { force: true });
  }
}

/**
 * Returns the installed orchajs package only when this project owns it. Linked
 * packages and workspace installs are shared, so they must not be written to.
 */
export function ownedPackageDirectory(projectRoot: string): string | undefined {
  const installed = resolve(projectRoot, "node_modules/orchajs");
  if (!existsSync(installed)) {
    return undefined;
  }
  const packageDirectory = realpathSync(installed);
  const modulesDirectory = realpathSync(resolve(projectRoot, "node_modules"));
  return packageDirectory.startsWith(`${modulesDirectory}${sep}`)
    ? packageDirectory
    : undefined;
}

/**
 * A library is external only when Node's require() loads the exact CommonJS
 * file esbuild bundled. ESM builds, mismatched versions, and undeclared
 * packages stay bundled so an action behaves the same either way.
 */
function selectExternalLibraries(
  entry: ActionEntry,
  projectRoot: string,
  declared: ReadonlySet<string>,
): { packages: string[]; specifiers: string[] } {
  const projectRequire = createRequire(resolve(projectRoot, "package.json"));
  const { inputs } = entry.metafile;
  const imported = new Map<string, Set<string>>();
  const unsafe = new Set<string>();

  for (const [importer, input] of Object.entries(inputs)) {
    for (const dependency of input.imports) {
      const specifier = dependency.original;
      if (
        dependency.external ||
        !specifier ||
        !isLibraryPath(dependency.path)
      ) {
        continue;
      }
      const name = packageName(specifier);
      if (!name) {
        continue;
      }
      const loadsSameFile =
        inputs[dependency.path]?.format === "cjs" &&
        resolvesTo(
          projectRequire,
          specifier,
          resolve(entry.workingDirectory, dependency.path),
        );
      if (!declared.has(name) || !loadsSameFile) {
        unsafe.add(name);
      }
      if (!isLibraryPath(importer)) {
        const specifiers = imported.get(name) ?? new Set<string>();
        specifiers.add(specifier);
        imported.set(name, specifiers);
      }
    }
  }

  const packages = [...imported.keys()].filter((name) => !unsafe.has(name));
  return {
    packages,
    specifiers: packages.flatMap((name) => [...(imported.get(name) ?? [])]),
  };
}

function bundleWithExternalLibraries(
  entry: ActionEntry,
  external: string[],
): string {
  const result = loadEsbuildSync()({
    entryPoints: [entry.entryPath],
    bundle: true,
    write: false,
    format: "iife",
    globalName: "__orchaActionModule",
    platform: "node",
    target: "es2022",
    keepNames: KEEP_NAMES.keepNames,
    external,
    // Routes import() through the same require() as static imports.
    supported: { ...KEEP_NAMES.supported, "dynamic-import": false },
    logLevel: "silent",
  });
  return result.outputFiles[0]?.text ?? "";
}

/** The factory runs on every call, giving each call fresh module state. */
function createActionModule(code: string): string {
  return [
    "// Generated by OrchaJS. Do not edit manually.",
    '"use strict";',
    "module.exports = (require) => {",
    code,
    "return __orchaActionModule.default;",
    "};",
    "",
  ].join("\n");
}

function readPackageManifest(projectRoot: string): PackageManifest {
  try {
    return JSON.parse(
      readFileSync(resolve(projectRoot, "package.json"), "utf8"),
    ) as PackageManifest;
  } catch {
    return {};
  }
}

function declaredDependencies(projectRoot: string): Set<string> {
  const manifest = readPackageManifest(projectRoot);
  return new Set(
    Object.keys({
      ...manifest.dependencies,
      ...manifest.optionalDependencies,
      ...manifest.peerDependencies,
    }),
  );
}

function resolvesTo(
  projectRequire: NodeJS.Require,
  specifier: string,
  expectedPath: string,
): boolean {
  try {
    return (
      relative(
        realpathSync(projectRequire.resolve(specifier)),
        realpathSync(expectedPath),
      ) === ""
    );
  } catch {
    return false;
  }
}

function isLibraryPath(path: string): boolean {
  return path.split(/[\\/]/).includes("node_modules");
}

function packageName(specifier: string): string | undefined {
  if (/^[./#]/.test(specifier)) {
    return undefined;
  }
  const segments = specifier.split("/");
  return specifier.startsWith("@")
    ? segments.slice(0, 2).join("/")
    : segments[0];
}
