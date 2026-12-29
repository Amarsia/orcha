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

let nodeFileAccess: NodeFileAccess | undefined;

/** @internal Registers Node's file access. */
export function setNodeFileAccess(access: NodeFileAccess): void {
  nodeFileAccess = access;
}

export function getNodeFileAccess(): NodeFileAccess | undefined {
  return nodeFileAccess;
}

/** For work that has no portable alternative, such as reading a path. */
export function requireNodeFileAccess(filePath: string): NodeFileAccess {
  if (!nodeFileAccess) {
    throw new OrchaError(
      "invalid_input",
      `Cannot read "${filePath}": reading a file by path needs Node.js. Attach the file's data instead.`,
      { retryable: false, details: { filePath } },
    );
  }
  return nodeFileAccess;
}
