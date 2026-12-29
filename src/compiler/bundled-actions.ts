import { mapBundleActions } from "../runtime/map-actions.js";
import type { CompiledBundle } from "../types.js";

/** Returns every action's code. It is appended to bundled output. */
export const ACTION_CODE_FUNCTION = "__orchaActionCode";

/**
 * Splits action code out of a manifest so bundled output holds each unique
 * action once. The sandbox evaluates source text, so its actions stay strings.
 *
 * Native actions become real functions, so they run without `new Function`.
 * Passing `toText` keeps them as strings instead: an app's minifier renames
 * functions and classes, but cannot reach inside a string.
 */
export function splitActionCode(
  bundle: CompiledBundle,
  toText?: (source: string) => string,
): {
  bundle: CompiledBundle;
  code: string;
} {
  const actions = new Map<string, string>();
  const references = mapBundleActions(bundle, (action) => {
    const { source, ...reference } = action;
    if (!source || !action.sourceHash) {
      return action;
    }
    if (!actions.has(action.sourceHash)) {
      actions.set(
        action.sourceHash,
        bundle.actionRuntime === "sandbox"
          ? JSON.stringify(source)
          : toText
            ? JSON.stringify(toText(source))
            : `function (require) {\n${source}\nreturn __orchaActionModule.default;\n}`,
      );
    }
    return reference;
  });

  return {
    bundle: references,
    code: [
      `function ${ACTION_CODE_FUNCTION}() {`,
      "return {",
      ...[...actions].map(([hash, code]) => `${JSON.stringify(hash)}: ${code},`),
      "};",
      "}",
      "",
    ].join("\n"),
  };
}
