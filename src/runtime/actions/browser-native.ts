import type { CompiledActionManifest } from "../../types.js";
import type { LocalActionContext } from "./context.js";

type BrowserActionFunction = (
  parameters: Record<string, unknown>,
  context: LocalActionContext,
) => unknown | Promise<unknown>;

export async function executeNativeAction(
  action: CompiledActionManifest,
  parameters: Record<string, unknown>,
  context: LocalActionContext,
): Promise<unknown> {
  if (!action.factory) {
    throw new Error(
      `Action "${action.name}" has no compiled code. Run "npx orchajs build" again.`,
    );
  }

  // Runs as built code, so it works where `new Function` is not allowed.
  const executable = action.factory((specifier) => {
    throw new Error(
      `Browser action "${action.name}" requires "${specifier}", which is only available in Node.js.`,
    );
  });
  if (typeof executable !== "function") {
    throw new Error(
      `Action "${action.name}" index.js must export a default function.`,
    );
  }

  const timeoutMs = action.timeoutMs ?? 10_000;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(
        (executable as BrowserActionFunction)(parameters, context),
      ),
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
