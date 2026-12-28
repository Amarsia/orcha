export const COMPILED_MANIFEST_PATH = ".orcha/dist/manifest.json";

/**
 * The Node runtime loads manifest.json, so builds for other targets must not
 * overwrite it.
 */
export function manifestFileName(
  target: "node" | "browser" | "react-native",
): string {
  return target === "node" ? "manifest.json" : `manifest.${target}.json`;
}

/** Build output stored inside the installed orchajs package. */
export const PACKAGE_OUTPUT_DIRECTORY = "compiled";
