import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { buildProject } from "../dist/compiler/build-project.js";
import { splitActionCode } from "../dist/compiler/bundled-actions.js";
import {
  compileNodeProject,
  compileRegistry,
} from "../dist/compiler/compile.js";
import {
  emitActionFiles,
  writeEmittedProject,
} from "../dist/compiler/action-files.js";
import { attachActionFiles } from "../dist/runtime/action-files.js";
import { executeNativeAction as executeBrowserAction } from "../dist/runtime/actions/browser-native.js";
import { executeNativeAction } from "../dist/runtime/actions/native.js";
import { attachActionCode } from "../dist/runtime/bundled-actions.js";

const registrations = {
  parser: "./parser",
  coordinator: {
    path: "./coordinator",
    subagents: { parser: "./parser" },
  },
};

async function withProject(run, packageManifest = {}) {
  const root = await mkdtemp(resolve(tmpdir(), "orchajs-action-files-"));
  const agent = (name) =>
    JSON.stringify({ name, provider: "openai", model: "gpt-test" });
  const files = {
    "package.json": JSON.stringify({
      name: "action-files-fixture",
      dependencies: { "common-lib": "1.0.0", "module-lib": "1.0.0" },
      ...packageManifest,
    }),
    "node_modules/common-lib/package.json": JSON.stringify({
      name: "common-lib",
      version: "1.0.0",
      main: "index.js",
    }),
    "node_modules/common-lib/index.js":
      'let calls = 0;\nexports.marker = "COMMON_LIBRARY_CODE";\nexports.count = () => ++calls;\n',
    "node_modules/module-lib/package.json": JSON.stringify({
      name: "module-lib",
      version: "1.0.0",
      type: "module",
      exports: "./index.js",
    }),
    "node_modules/module-lib/index.js":
      'export default "MODULE_LIBRARY_CODE";\n',
    "orcha/parser/index.json": agent("Parser"),
    "orcha/parser/instructions.md": "Parse.",
    "orcha/parser/actions/parse/index.json": JSON.stringify({
      name: "parse",
      description: "Parses.",
      parameters: { type: "object" },
    }),
    "orcha/parser/actions/parse/index.js": [
      'import { count, marker } from "common-lib";',
      'import moduleMarker from "module-lib";',
      "let actionCalls = 0;",
      "export default () => ({",
      "  marker,",
      "  moduleMarker,",
      "  actionCalls: ++actionCalls,",
      "  libraryCalls: count(),",
      "});",
      "",
    ].join("\n"),
    "orcha/coordinator/index.json": agent("Coordinator"),
    "orcha/coordinator/instructions.md": "Coordinate.",
  };
  try {
    for (const [path, contents] of Object.entries(files)) {
      const target = resolve(root, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, contents, "utf8");
    }
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function readActionFile(root) {
  const directory = resolve(root, ".orcha/dist/actions");
  const names = await readdir(directory);
  assert.equal(names.length, 1, "shared agents must share one action file");
  return readFile(resolve(directory, names[0]), "utf8");
}

test("writes a shared action once and keeps code out of the manifest", async () => {
  await withProject(async (root) => {
    compileNodeProject(registrations, root);
    const manifest = await readFile(
      resolve(root, ".orcha/dist/manifest.json"),
      "utf8",
    );
    const { agents } = JSON.parse(manifest);
    assert.doesNotMatch(manifest, /__orchaActionModule/);
    assert.equal(
      agents.parser.actions.parse.file,
      agents.coordinator.subagents.parser.actions.parse.file,
    );
    await readActionFile(root);
  });
});

test("loads CommonJS libraries from the project and bundles ESM libraries", async () => {
  await withProject(async (root) => {
    const { bundle } = compileNodeProject(registrations, root);
    const code = await readActionFile(root);
    assert.doesNotMatch(code, /COMMON_LIBRARY_CODE/);
    assert.match(code, /MODULE_LIBRARY_CODE/);

    const action = bundle.agents.parser.actions.parse;
    assert.deepEqual(action.libraries, ["common-lib"]);
    const first = await executeNativeAction(action, {}, {});
    const second = await executeNativeAction(action, {}, {});
    assert.deepEqual(first, {
      marker: "COMMON_LIBRARY_CODE",
      moduleMarker: "MODULE_LIBRARY_CODE",
      actionCalls: 1,
      libraryCalls: 1,
    });
    assert.equal(second.actionCalls, 1, "action state resets on every call");
    assert.equal(second.libraryCalls, 2, "libraries load once per process");
  });
});

test("bundles libraries that are undeclared or used with a bundler", async () => {
  for (const packageManifest of [
    { dependencies: {}, devDependencies: { "common-lib": "1.0.0" } },
    { scripts: { build: "tsup src/index.ts" } },
  ]) {
    await withProject(async (root) => {
      compileNodeProject(registrations, root);
      assert.match(await readActionFile(root), /COMMON_LIBRARY_CODE/);
    }, packageManifest);
  }
});

test("keeps source hashes based on the fully bundled code", async () => {
  await withProject(async (root) => {
    const inline = compileRegistry(registrations, resolve(root, "orcha"));
    const { bundle } = compileNodeProject(registrations, root);
    assert.match(inline.agents.parser.actions.parse.source, /COMMON_LIBRARY_CODE/);
    assert.equal(
      bundle.agents.parser.actions.parse.sourceHash,
      inline.agents.parser.actions.parse.sourceHash,
    );
  });
});

test("removes stale action files only when cleaning", async () => {
  await withProject(async (root) => {
    const actionEntries = new Map();
    const bundle = compileRegistry(
      registrations,
      resolve(root, "orcha"),
      "native",
      "node",
      actionEntries,
    );
    const project = emitActionFiles({ projectRoot: root, bundle, actionEntries });
    const directory = resolve(root, ".orcha/dist");
    const stale = resolve(directory, "actions/stale.cjs");
    await mkdir(dirname(stale), { recursive: true });
    await writeFile(stale, "", "utf8");
    writeEmittedProject(directory, project);
    assert.equal(existsSync(stale), true);
    writeEmittedProject(directory, project, { clean: true });
    assert.equal(existsSync(stale), false);
  });
});

test("fails at startup when an action file was not deployed", async () => {
  await withProject(async (root) => {
    compileNodeProject(registrations, root);
    const directory = resolve(root, ".orcha/dist");
    const manifest = JSON.parse(
      await readFile(resolve(directory, "manifest.json"), "utf8"),
    );
    await rm(resolve(directory, "actions"), { recursive: true });
    assert.throws(
      () => attachActionFiles(manifest, directory, root),
      /ORCHA_ACTION_FILE_MISSING: Action "parse"/,
    );
  });
});

test("holds a shared action once as a function for bundle.js", async () => {
  await withProject(async (root) => {
    const inline = compileRegistry(registrations, resolve(root, "orcha"));
    const split = splitActionCode(inline);
    assert.equal(split.code.split("COMMON_LIBRARY_CODE").length - 1, 1);
    assert.doesNotMatch(JSON.stringify(split.bundle), /COMMON_LIBRARY_CODE/);

    const modulePath = resolve(root, "action-code.mjs");
    await writeFile(
      modulePath,
      `${split.code}export default __orchaActionCode();`,
      "utf8",
    );
    const { default: code } = await import(pathToFileURL(modulePath).href);
    const { agents } = attachActionCode(split.bundle, code);
    const action = agents.coordinator.subagents.parser.actions.parse;
    assert.equal(action.factory, agents.parser.actions.parse.factory);
    await executeNativeAction(action, {}, {});
    const result = await executeNativeAction(action, {}, {});
    assert.equal(result.marker, "COMMON_LIBRARY_CODE");
    assert.equal(result.actionCalls, 1, "each call starts with fresh state");
  });
});

test("keeps sandboxed action code as text for bundle.js", async () => {
  await withProject(async (root) => {
    const inline = compileRegistry(
      registrations,
      resolve(root, "orcha"),
      "sandbox",
    );
    const split = splitActionCode(inline);
    const modulePath = resolve(root, "action-code.mjs");
    await writeFile(
      modulePath,
      `${split.code}export default __orchaActionCode();`,
      "utf8",
    );
    const { default: code } = await import(pathToFileURL(modulePath).href);
    const restored = attachActionCode(split.bundle, code);
    assert.equal(
      restored.agents.parser.actions.parse.source,
      inline.agents.parser.actions.parse.source,
    );
  });
});

test("action names survive an app's minifier without changing session hashes", async () => {
  await withProject(async (root) => {
    const entry = resolve(root, "orcha/parser/actions/parse/index.js");
    await writeFile(
      entry,
      "class ParseError {}\nfunction refund() {}\nexport default () => [new ParseError().constructor.name, refund.name];\n",
      "utf8",
    );
    await writeFile(
      resolve(root, "orcha/index.ts"),
      [
        'import { orcha } from "orchajs";',
        `orcha.init({ providers: { openai: "test-key" }, agents: ${JSON.stringify(registrations)} });`,
      ].join("\n"),
      "utf8",
    );
    await symlink(
      fileURLToPath(new URL("..", import.meta.url)),
      resolve(root, "node_modules/orchajs"),
      "dir",
    );
    const outfile = resolve(root, "app.mjs");
    await build({
      entryPoints: [await buildProject({ projectRoot: root })],
      outfile,
      bundle: true,
      minify: true,
      platform: "node",
      format: "esm",
      // A banner the app's bundler cannot see, common in server builds.
      banner: {
        js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
      },
      logLevel: "silent",
    });

    const { orcha } = await import(pathToFileURL(outfile).href);
    orcha.init({ providers: { openai: "test-key" }, agents: registrations });
    const action = orcha.getCompiledBundle().agents.parser.actions.parse;
    assert.deepEqual(await executeNativeAction(action, {}, {}), [
      "ParseError",
      "refund",
    ]);

    // Older browsers cannot parse the static blocks keepNames would add.
    const compiled = compileRegistry(registrations, resolve(root, "orcha"));
    assert.doesNotMatch(compiled.agents.parser.actions.parse.source, /static \{/);

    // Sessions stored by 1.4.0 hold the hash of the build without kept names.
    const original = await build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      format: "iife",
      globalName: "__orchaActionModule",
      platform: "node",
      target: "es2022",
      logLevel: "silent",
    });
    assert.equal(
      action.sourceHash,
      createHash("sha256").update(original.outputFiles[0].text).digest("hex"),
    );
    await orcha.close();
  });
});

test("writes a shared sandboxed action once and loads it at startup", async () => {
  await withProject(async (root) => {
    const inline = compileRegistry(
      registrations,
      resolve(root, "orcha"),
      "sandbox",
    );
    const actionEntries = new Map();
    const project = emitActionFiles({
      projectRoot: root,
      bundle: inline,
      actionEntries,
    });
    assert.equal(project.files.size, 1);
    assert.doesNotMatch(JSON.stringify(project.bundle), /COMMON_LIBRARY_CODE/);

    const directory = resolve(root, ".orcha/dist");
    writeEmittedProject(directory, project);
    const attached = attachActionFiles(project.bundle, directory, root);
    assert.equal(
      attached.agents.coordinator.subagents.parser.actions.parse.source,
      inline.agents.parser.actions.parse.source,
    );
  });
});

test("browser output runs actions without evaluating text", async () => {
  await withProject(async (root) => {
    await writeFile(
      resolve(root, "orcha/parser/actions/parse/index.js"),
      "class ParseError {}\nexport default () => new ParseError().constructor.name;\n",
      "utf8",
    );
    await writeFile(
      resolve(root, "orcha/index.ts"),
      [
        'import { orcha } from "orchajs";',
        `orcha.init({ providers: { openai: "test-key" }, agents: ${JSON.stringify(registrations)} });`,
      ].join("\n"),
      "utf8",
    );
    await symlink(
      fileURLToPath(new URL("..", import.meta.url)),
      resolve(root, "node_modules/orchajs"),
      "dir",
    );
    const bundlePath = await buildProject({
      projectRoot: root,
      target: "browser",
    });
    assert.doesNotMatch(
      await readFile(bundlePath, "utf8"),
      /__orchaActionModule\.default;`/,
    );
    // Bundlers without Node support reject these even when they never run.
    for (const target of ["browser", "react-native"]) {
      const path = await buildProject({ projectRoot: root, target });
      assert.doesNotMatch(
        await readFile(path, "utf8"),
        /(?:\bimport\(|\brequire\(|\bfrom\s*)["']node:/,
      );
    }

    const outfile = resolve(root, "browser.mjs");
    await writeFile(outfile, await readFile(bundlePath, "utf8"), "utf8");
    const { orcha } = await import(pathToFileURL(outfile).href);
    orcha.init({ providers: { openai: "test-key" }, agents: registrations });
    const action = orcha.getCompiledBundle().agents.parser.actions.parse;
    assert.equal(await executeBrowserAction(action, {}, {}), "ParseError");
    await orcha.close();
  });
});
