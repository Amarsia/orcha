import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type {
  CompiledActionManifest,
  CompiledAgentManifest,
  CompiledBundle,
} from "../types.js";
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
  const attachAgent = (
    agent: CompiledAgentManifest,
  ): CompiledAgentManifest => ({
    ...agent,
    actions: mapValues(agent.actions, attachAction),
    subagents: mapValues(agent.subagents, attachAgent),
  });

  const attached = {
    ...bundle,
    agents: mapValues(bundle.agents, attachAgent),
  };
  for (const [library, actions] of missingLibraries) {
    console.warn(
      `[orcha] "${library}" is not installed in this deployment, so these actions will fail when called: ${[...actions].join(", ")}. Deploy node_modules, or bundle the app with an Orcha plugin.`,
    );
  }
  return attached;
}

function mapValues<T>(
  values: Record<string, T> | undefined,
  transform: (value: T) => T,
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(values ?? {}).map(([key, value]) => [key, transform(value)]),
  );
}
