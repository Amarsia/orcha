import type { ActionFactory, CompiledBundle } from "../types.js";
import { mapBundleActions } from "./map-actions.js";

/** Reconnects a `bundle.js` manifest with the action code built into it. */
export function attachActionCode(
  bundle: CompiledBundle,
  code: Record<string, ActionFactory | string>,
): CompiledBundle {
  return mapBundleActions(bundle, (action) => {
    const compiled = action.sourceHash ? code[action.sourceHash] : undefined;
    if (!compiled) {
      return action;
    }
    return typeof compiled === "string"
      ? { ...action, source: compiled }
      : { ...action, factory: compiled };
  });
}
