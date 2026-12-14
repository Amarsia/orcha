import assert from "node:assert/strict";
import { installCommand, runPackageManager } from "../src/package-manager.ts";

assert.equal(process.platform, "win32");
const { command } = installCommand("npm", [], false);
assert.equal(command, "npm.cmd");
assert.equal(await runPackageManager(command, ["--version"]), 0);
await assert.rejects(
  runPackageManager(command, ["%PATH%"]),
  /Unsupported argument/,
);
