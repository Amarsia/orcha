import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { ensureCompiledMcpDependencies } from "../dist/providers/dependencies.js";

test("does not reinstall an MCP SDK whose root cannot be resolved", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orcha-dependencies-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (path, contents) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), contents);
  };

  await write(
    "package.json",
    JSON.stringify({
      dependencies: { "@modelcontextprotocol/sdk": "1.32.1", zod: "3.25.76" },
    }),
  );
  // Like the published SDK, the root export points at a file that is not shipped.
  await write(
    "node_modules/@modelcontextprotocol/sdk/package.json",
    JSON.stringify({ exports: { ".": "./index.js", "./client": "./client.js" } }),
  );
  await write("node_modules/@modelcontextprotocol/sdk/client.js", "");
  await write("node_modules/zod/index.js", "");

  const log = t.mock.method(console, "log", () => {});
  await ensureCompiledMcpDependencies(
    { agents: { tester: { mcpServers: { memory: {} } } } },
    root,
  );

  assert.equal(log.mock.callCount(), 0);
});
