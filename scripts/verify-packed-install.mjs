import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const projectRoot = await mkdtemp(join(tmpdir(), "orchajs-packed-install-"));
const env = { ...process.env, NODE_ENV: "production" };
delete env.NODE_PATH;
delete env.ORCHA_PACKED_INSTALL_TEST_KEY;

function npm(args, { cwd = projectRoot, capture = false, environment = env } = {}) {
  const options = {
    cwd,
    env: environment,
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    encoding: "utf8",
  };
  return process.env.npm_execpath
    ? execFileSync(process.execPath, [process.env.npm_execpath, ...args], options)
    : execFileSync("npm", args, options);
}

async function assertBuilt(targets) {
  for (const target of [...targets, "manifest.json"]) {
    await access(join(projectRoot, ".orcha/dist", target));
  }
}

async function verifyNextDeployment() {
  const routes = ["chat", "sessions"].map((name) => `app/api/builder/${name}/route.js`);
  const nextEnv = { ...env, NEXT_TELEMETRY_DISABLED: "1" };
  npm(
    ["install", "--save-exact", "--no-audit", "--no-fund", "next@15.5.29", "react@19.1.10", "react-dom@19.1.10"],
    { environment: nextEnv },
  );
  await writeFile(join(projectRoot, "next.config.mjs"), `
    import { withOrcha } from "orchajs/next";
    export default () => withOrcha({ output: "standalone" });
  `);
  for (const route of routes) {
    const path = join(projectRoot, route);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `
      import { orcha } from "orchajs";
      export const dynamic = "force-dynamic";
      export async function GET() {
        const root = process.env.ORCHA_SMOKE_RUNTIME_ROOT;
        if (!root) throw new Error("Missing deployed runtime root");
        orcha.init({
          root,
          providers: { openai: "test-key" },
          agents: { assistant: "./assistant" },
        });
        const initialized = typeof orcha.assistant.run === "function";
        await orcha.close();
        return Response.json({ initialized });
      }
    `);
  }
  await rm(join(projectRoot, ".orcha"), { recursive: true });
  execFileSync(process.execPath, ["node_modules/next/dist/bin/next", "build"], {
    cwd: projectRoot,
    env: nextEnv,
    stdio: "inherit",
  });

  const manifestPath = ".orcha/dist/manifest.json";
  for (const route of routes) {
    const tracePath = join(projectRoot, ".next/server", `${route}.nft.json`);
    const { files } = JSON.parse(await readFile(tracePath, "utf8"));
    assert.ok(
      files.some((path) => resolve(dirname(tracePath), path) === resolve(projectRoot, manifestPath)),
      `${route} must trace the Orcha manifest`,
    );
  }

  const deployment = await mkdtemp(join(tmpdir(), "orchajs-next-deployment-"));
  try {
    const standalone = join(deployment, "standalone");
    await rename(join(projectRoot, ".next/standalone"), standalone);
    await access(join(standalone, manifestPath));
    // Keep deployment verification independent of the source-registry fallback.
    await rm(join(standalone, "orcha"), { recursive: true, force: true });
    for (const route of routes) {
      execFileSync(process.execPath, ["--input-type=commonjs", "-e", `
        const assert = require("node:assert/strict");
        const { routeModule } = require(${JSON.stringify(`./.next/server/${route}`)});
        (async () => {
          const response = await routeModule.userland.GET();
          assert.equal(response.status, 200);
          assert.deepEqual(await response.json(), { initialized: true });
        })().catch((error) => {
          console.error(error);
          process.exitCode = 1;
        });
      `], {
        cwd: standalone,
        env: { ...nextEnv, ORCHA_SMOKE_RUNTIME_ROOT: standalone },
        stdio: "inherit",
      });
    }
  } finally {
    await rm(deployment, { recursive: true, force: true });
  }
}

try {
  const [{ filename }] = JSON.parse(
    npm(
      ["pack", "--ignore-scripts", "--json", "--pack-destination", projectRoot],
      { cwd: repositoryRoot, capture: true },
    ),
  );
  const packagePath = join(projectRoot, "package.json");
  const initialManifest = JSON.stringify({
    name: "orchajs-production-smoke",
    private: true,
    type: "module",
    scripts: { build: "orchajs build --target node", dev: "node next-smoke.cjs" },
    dependencies: { orchajs: `file:./${filename}` },
    devDependencies: { dotenv: "16.6.1" },
  });
  await writeFile(packagePath, initialManifest);
  npm(["install", "--omit=dev", "--install-strategy=nested", "--no-audit", "--no-fund"]);

  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { createRequire } from "node:module";
    import { orcha } from "orchajs";
    import { nodeRuntimePlatform as esm } from "./node_modules/orchajs/dist/runtime/platform-node.js";
    import cjs from "./node_modules/orchajs/dist-cjs/runtime/platform-node.js";

    const require = createRequire(import.meta.url);
    const requireFromOrcha = createRequire(require.resolve("orchajs"));
    assert.throws(() => requireFromOrcha.resolve("@vercel/functions"), {
      code: "MODULE_NOT_FOUND",
    });
    assert.equal(typeof orcha.init, "function");
    assert.equal(typeof require("orchajs").orcha.init, "function");

    const scheduled = [];
    globalThis[Symbol.for("@vercel/request-context")] = {
      get: () => ({ waitUntil: (task) => scheduled.push(task) }),
    };
    for (const platform of [esm, cjs.nodeRuntimePlatform]) {
      const task = Promise.resolve();
      delete process.env.VERCEL;
      platform.scheduleBackgroundTask(() => assert.fail("Non-Vercel runtime scheduled a task"));
      process.env.VERCEL = "1";
      platform.scheduleBackgroundTask(() => task);
      assert.equal(scheduled.shift(), task);
      assert.equal(scheduled.length, 0);
    }
  `], { cwd: projectRoot, env, stdio: "inherit" });

  await mkdir(join(projectRoot, "orcha/assistant"), { recursive: true });
  const files = {
    ".env": "ORCHA_PACKED_INSTALL_TEST_KEY=test-key\n",
    "orcha/index.ts": `
      import assert from "node:assert/strict";
      import { orcha } from "orchajs";
      assert.equal(process.env.ORCHA_PACKED_INSTALL_TEST_KEY, "test-key");
      orcha.init({
        providers: { openai: process.env.ORCHA_PACKED_INSTALL_TEST_KEY },
        agents: { assistant: "./assistant" },
      });
    `,
    "orcha/assistant/index.json": JSON.stringify({
      name: "Assistant",
      provider: "openai",
      model: "gpt-test",
      outputType: "text",
    }),
    "orcha/assistant/instructions.md": "Answer briefly.\n",
    "next-smoke.cjs": `
      const assert = require("node:assert/strict");
      const { orcha } = require("orchajs");
      const { withOrcha } = require("orchajs/next");
      assert.equal(typeof orcha.init, "function");
      withOrcha().catch((error) => {
        console.error(error);
        process.exitCode = 1;
      });
    `,
  };
  for (const [path, content] of Object.entries(files)) {
    await writeFile(join(projectRoot, path), content);
  }

  const missing = spawnSync(process.execPath, ["next-smoke.cjs"], {
    cwd: projectRoot,
    env,
    encoding: "utf8",
  });
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /Missing Orcha build dependency "esbuild"/);
  assert.equal(await readFile(packagePath, "utf8"), initialManifest);

  const localDev = { ...env, NODE_ENV: "development" };
  delete localDev.CI;
  delete localDev.VERCEL;
  npm(["run", "dev"], { environment: localDev });
  await assertBuilt(["bundle.js", "bundle.browser.js"]);
  const configuredManifest = await readFile(packagePath, "utf8");
  const configured = JSON.parse(configuredManifest);
  assert.deepEqual(configured.orchaManagedDependencies, ["chokidar", "dotenv", "esbuild"]);
  for (const name of configured.orchaManagedDependencies) {
    assert.ok(configured.dependencies[name], `${name} must be a regular app dependency`);
  }
  assert.equal(configured.dependencies.dotenv, "16.6.1");
  assert.equal(configured.devDependencies?.dotenv, undefined);
  await rm(join(projectRoot, ".orcha"), { recursive: true });

  npm(["ci", "--omit=dev", "--no-audit", "--no-fund"]);
  execFileSync(process.execPath, ["next-smoke.cjs"], {
    cwd: projectRoot,
    env,
    stdio: "inherit",
  });
  await assertBuilt(["bundle.js", "bundle.browser.js"]);
  await rm(join(projectRoot, ".orcha"), { recursive: true });

  npm(["run", "build"]);
  await assertBuilt(["bundle.js"]);
  assert.equal(await readFile(packagePath, "utf8"), configuredManifest);

  npm(["uninstall", "chokidar", "--no-audit", "--no-fund"]);
  const ciManifest = await readFile(packagePath, "utf8");
  const ciEnvironment = { ...env, CI: "true" };
  delete ciEnvironment.NODE_ENV;
  execFileSync(process.execPath, ["-e", `
    const assert = require("node:assert/strict");
    const { withOrchaExpo } = require("orchajs/expo");
    assert.throws(() => require.resolve("chokidar"), { code: "MODULE_NOT_FOUND" });
    withOrchaExpo({}, { watch: true }).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  `], { cwd: projectRoot, env: ciEnvironment, stdio: "inherit" });
  await assertBuilt(["bundle.react-native.js"]);
  assert.equal(await readFile(packagePath, "utf8"), ciManifest);
  await verifyNextDeployment();
  console.log("Verified local setup, production-only reinstall, Expo CI, and a standalone Next.js deployment.");
} finally {
  await rm(projectRoot, { recursive: true, force: true });
}
