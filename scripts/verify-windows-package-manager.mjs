import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { installCommand, runPackageManager } from "../src/package-manager.ts";

assert.equal(process.platform, "win32");
const { command } = installCommand("npm", [], false);
assert.equal(command, "npm.cmd");
const root = await mkdtemp(join(tmpdir(), "orchajs-windows-shim-"));
try {
  const cwd = join(root, "consumer app");
  const bin = join(root, "package manager bin");
  await Promise.all([mkdir(cwd), mkdir(bin)]);
  assert.equal(await runPackageManager(command, ["--version"], { cwd }), 0);

  await Promise.all([
    writeFile(join(cwd, "app-marker.txt"), ""),
    writeFile(join(bin, "shim-marker.txt"), ""),
    writeFile(join(bin, command), [
      '@if not exist "%~dp0shim-marker.txt" exit /b 31',
      '@if not exist "app-marker.txt" exit /b 32',
      '@if not "%~1"=="install" exit /b 33',
      "@exit /b 0",
      "",
    ].join("\r\n")),
  ]);
  const env = { ...process.env };
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "Path";
  env[pathKey] = `${bin}${delimiter}${env[pathKey] ?? ""}`;
  assert.equal(await runPackageManager(command, ["install"], { cwd, env }), 0);
  await assert.rejects(
    runPackageManager(command, ["%PATH%"], { cwd, env }),
    /Unsupported argument/,
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
