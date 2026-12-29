import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";
import { setNodeFileAccess } from "./file-access.js";

setNodeFileAccess({
  fs: { mkdir, readFile, rm, stat, writeFile },
  path: { basename, dirname, join, resolve },
  createHash,
  inflateRawSync,
});
