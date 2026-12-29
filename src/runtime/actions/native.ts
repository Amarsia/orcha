import { createRequire } from "node:module";
import type {
  ActionFactory,
  CompiledActionManifest,
} from "../../types.js";
import {
  createHostRequire,
  requireFile,
} from "../node-module-loader.js";
import type { LocalActionContext } from "./context.js";

const require = createRequire(import.meta.url);

type LocalActionFunction = (
  parameters: Record<string, unknown>,
  context: LocalActionContext,
) => unknown | Promise<unknown>;

export async function executeNativeAction(
  action: CompiledActionManifest,
  parameters: Record<string, unknown>,
  context: LocalActionContext,
): Promise<unknown> {
  const executable = action.file
    ? loadActionFile(action, action.file)
    : action.factory
      ? action.factory(require)
      : evaluateActionSource(action);
  if (typeof executable !== "function") {
    throw new Error(
      `Action "${action.name}" index.js must export a default function.`,
    );
  }

  const execution = Promise.resolve(
    (executable as LocalActionFunction)(parameters, context),
  );
  const timeoutMs = action.timeoutMs ?? 10_000;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      execution,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`Action timed out after ${timeoutMs}ms.`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

/** Node caches the file and its libraries; the factory runs for every call. */
function loadActionFile(action: CompiledActionManifest, file: string): unknown {
  const factory = requireFile<ActionFactory>(file);
  try {
    return factory(createHostRequire(action.moduleRoot, file));
  } catch (error) {
    const missing = (action.libraries ?? []).find(
      (library) =>
        (error as NodeJS.ErrnoException)?.code === "MODULE_NOT_FOUND" &&
        error instanceof Error &&
        error.message.includes(`'${library}'`),
    );
    if (missing) {
      throw new Error(
        `Action "${action.name}" needs "${missing}", which is not installed in this deployment. Deploy node_modules, or bundle the app with an Orcha plugin.`,
        { cause: error },
      );
    }
    throw error;
  }
}

function evaluateActionSource(action: CompiledActionManifest): unknown {
  if (!action.source) {
    throw new Error(`Action "${action.name}" has no compiled source.`);
  }
  const loadAction = new Function(
    "require",
    `"use strict";\n${action.source}\nreturn __orchaActionModule.default;`,
  ) as ActionFactory;
  return loadAction(require);
}
