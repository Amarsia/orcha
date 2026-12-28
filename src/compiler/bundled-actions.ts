import { mapBundleActions } from "../runtime/map-actions.js";
import type { CompiledBundle } from "../types.js";

/** Returns every action's code. It is appended to `bundle.js` as a footer. */
export const ACTION_CODE_FUNCTION = "__orchaActionCode";

/**
 * Splits action code out of a manifest so `bundle.js` holds each unique action
 * once. Native actions become real functions. The sandbox evaluates source
 * text, so its actions stay strings.
 */
export function splitActionCode(bundle: CompiledBundle): {
  bundle: CompiledBundle;
  code: string;
} {
  const actions = new Map<string, string>();
  const references = mapBundleActions(bundle, (action) => {
    const { source, ...reference } = action;
    if (!source || !action.sourceHash) {
      return action;
    }
    actions.set(
      action.sourceHash,
      bundle.actionRuntime === "sandbox"
        ? JSON.stringify(source)
        : `function (require) {\n${source}\nreturn __orchaActionModule.default;\n}`,
    );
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
