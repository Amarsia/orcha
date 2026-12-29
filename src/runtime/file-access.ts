import { OrchaError } from "../errors.js";

/**
 * File and native code that only exists in Node.js. Node entry points register
 * it, so browser and React Native bundles never contain a `node:` import.
 */
export interface NodeFileAccess {
  fs: Pick<
    typeof import("node:fs/promises"),
    "mkdir" | "readFile" | "rm" | "stat" | "writeFile"
  >;
  path: Pick<
    typeof import("node:path"),
    "basename" | "dirname" | "join" | "resolve"
  >;
  createHash: typeof import("node:crypto").createHash;
  inflateRawSync: typeof import("node:zlib").inflateRawSync;
}

/**
 * Kept on globalThis because one process can run two copies of OrchaJS: an app
 * that bundles it still loads providers from node_modules.
 */
const NODE_FILE_ACCESS_KEY = Symbol.for("orchajs.nodeFileAccess");
const registry = globalThis as typeof globalThis & {
  [NODE_FILE_ACCESS_KEY]?: NodeFileAccess;
};

/** @internal Registers Node's file access. */
export function setNodeFileAccess(access: NodeFileAccess): void {
  registry[NODE_FILE_ACCESS_KEY] = access;
}

export function getNodeFileAccess(): NodeFileAccess | undefined {
  return registry[NODE_FILE_ACCESS_KEY];
}

/** For work that has no portable alternative, such as reading a path. */
export function requireNodeFileAccess(filePath: string): NodeFileAccess {
  const access = getNodeFileAccess();
  if (!access) {
    throw new OrchaError(
      "invalid_input",
      `Cannot read "${filePath}": reading a file by path needs Node.js. Attach the file's data instead.`,
      { retryable: false, details: { filePath } },
    );
  }
  return access;
}
