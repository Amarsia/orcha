import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { CompiledActionManifest, CompiledBundle } from "../types.js";
import { mapBundleActions } from "./map-actions.js";
import { createHostRequire } from "./node-module-loader.js";

/**
 * Points a manifest's action references at files on disk. Missing files fail
 * here, at startup, instead of during an agent run.
 */
export function attachActionFiles(
  bundle: CompiledBundle,
  directory: string,
  projectRoot: string,
): CompiledBundle {
  const missingLibraries = new Map<string, Set<string>>();
  const sources = new Map<string, string>();
  const attachAction = (
    action: CompiledActionManifest,
  ): CompiledActionManifest => {
    if (!action.file) {
      return action;
    }
    const file = resolve(directory, action.file);
    if (!existsSync(file)) {
      throw new Error(
        `ORCHA_ACTION_FILE_MISSING: Action "${action.name}" was compiled to "${file}", but that file is not in this deployment. Run "npx orchajs build" and deploy the whole "${directory}" directory.`,
      );
    }
    if (bundle.actionRuntime === "sandbox") {
      const source = sources.get(file) ?? readFileSync(file, "utf8");
      sources.set(file, source);
      const { file: _file, ...reference } = action;
      return { ...reference, source };
    }
    const hostRequire = createHostRequire(projectRoot, file);
    for (const library of action.libraries ?? []) {
      try {
        hostRequire.resolve(library);
      } catch {
        const actions = missingLibraries.get(library) ?? new Set<string>();
        actions.add(action.name);
        missingLibraries.set(library, actions);
      }
    }
    return { ...action, file, moduleRoot: projectRoot };
  };
  const attached = mapBundleActions(bundle, attachAction);
  for (const [library, actions] of missingLibraries) {
    console.warn(
      `[orcha] "${library}" is not installed in this deployment, so these actions will fail when called: ${[...actions].join(", ")}. Deploy node_modules, or bundle the app with an Orcha plugin.`,
    );
  }
  return attached;
}
