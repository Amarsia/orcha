import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { buildProject } from "../dist/compiler/build-project.js";

const run = promisify(execFile);
const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const registration = `providers: { openai: "test-key" }, agents: { reader: "./reader" }`;

// Stands in for the provider, and reports whether the file reached it.
const agentRun = `
globalThis.fetch = async (_url, init) => {
  console.log(String(init.body).includes("FILE_MARKER") ? "file sent" : "file missing");
  process.exit(0);
};
orcha.reader
  .run({ content: [{ type: "file", filePath: resolve("note.txt"), mimeType: "text/plain" }] })
  .result.then((result) => { console.log(result.error?.message); process.exit(0); });
`;
const esmApp = [
  'import { resolve } from "node:path";',
  'import { orcha } from "orchajs";',
  `orcha.init({ ${registration} });`,
  agentRun,
].join("\n");
const commonJsApp = [
  'const { resolve } = require("node:path");',
  'const { orcha } = require("orchajs");',
  `orcha.init({ ${registration} });`,
  agentRun,
].join("\n");

async function withProject(callback) {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-module-copies-"));
  const files = {
    "package.json": JSON.stringify({ name: "module-copies-fixture" }),
    "orcha/reader/index.json": JSON.stringify({
      name: "Reader",
      provider: "openai",
      model: "gpt-test",
    }),
    "orcha/reader/instructions.md": "Read.",
    "orcha/index.ts": `import { orcha } from "orchajs";\norcha.init({ ${registration} });\n`,
    "note.txt": "FILE_MARKER",
    "app.mjs": esmApp,
    "app.cjs": commonJsApp,
  };
  try {
    for (const [path, contents] of Object.entries(files)) {
      const target = resolve(root, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, contents, "utf8");
    }
    await mkdir(resolve(root, "node_modules"));
    await symlink(packageRoot, resolve(root, "node_modules/orchajs"), "dir");
    await callback(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function output(root, file) {
  const { stdout } = await run(process.execPath, [file], { cwd: root });
  return stdout.trim().split("\n").at(-1);
}

function bundleApp(root, entryPoint, format, outfile) {
  return build({
    absWorkingDir: root,
    entryPoints: [entryPoint],
    outfile,
    bundle: true,
    platform: "node",
    format,
    external: ["esbuild", "chokidar"],
    banner:
      format === "esm"
        ? { js: 'import { createRequire as hostRequire } from "node:module"; const require = hostRequire(import.meta.url);' }
        : {},
    logLevel: "silent",
  });
}

test("reads attached files however the app loads OrchaJS", async () => {
  await withProject(async (root) => {
    await bundleApp(root, "app.mjs", "esm", "bundled-esm.mjs");
    await bundleApp(root, "app.cjs", "cjs", "bundled-commonjs.cjs");
    for (const app of ["app.mjs", "app.cjs", "bundled-esm.mjs", "bundled-commonjs.cjs"]) {
      assert.equal(await output(root, app), "file sent", app);
    }
  });
});

test("reads attached files from a precompiled app bundle", async () => {
  await withProject(async (root) => {
    const entry = await buildProject({ projectRoot: root });
    await writeFile(
      resolve(root, "plugin-app.mjs"),
      [
        'import { resolve } from "node:path";',
        `import { orcha } from ${JSON.stringify(entry)};`,
        `orcha.init({ ${registration} });`,
        agentRun,
      ].join("\n"),
      "utf8",
    );
    await bundleApp(root, "plugin-app.mjs", "esm", "plugin-bundle.mjs");
    assert.equal(await output(root, "plugin-bundle.mjs"), "file sent");
  });
});

test("a CommonJS app loads providers from the CommonJS build", async () => {
  const modules = [
    "providers/anthropic",
    "providers/bedrock",
    "providers/deepseek",
    "providers/google-genai",
    "providers/openai",
    "providers/vertex-ai",
    "runtime/mcp-node",
    "runtime/sandbox",
  ];
  await withProject(async (root) => {
    const loader = resolve(packageRoot, "dist-cjs/runtime/node-module-loader.js");
    await writeFile(
      resolve(root, "copies.cjs"),
      `const { importRuntimeModule } = require(${JSON.stringify(loader)});
(async () => {
  const duplicated = [];
  for (const name of ${JSON.stringify(modules)}) {
    const loaded = await importRuntimeModule(["orchajs", name]);
    if (loaded !== require("orchajs/" + name)) duplicated.push(name);
  }
  console.log(JSON.stringify(duplicated));
})();
`,
      "utf8",
    );
    assert.equal(await output(root, "copies.cjs"), "[]");
  });
});
