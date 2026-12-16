import { chmod, copyFile, readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDirectory = resolve(root, "dist");

await chmod(resolve(distDirectory, "bin.js"), 0o755);
await verifyDeclarationCompatibility(distDirectory);
await bundleVercelScheduler();

async function bundleVercelScheduler() {
  const adapter = "runtime/vercel-wait-until";
  const entryPoint = resolve(root, `src/${adapter}.ts`);
  const require = createRequire(import.meta.url);
  const vercelPackage = dirname(require.resolve("@vercel/functions"));

  await Promise.all([
    ...[["dist", "esm"], ["dist-cjs", "cjs"]].map(([directory, format]) =>
      build({
        entryPoints: [entryPoint],
        outfile: resolve(root, directory, `${adapter}.js`),
        bundle: true,
        format,
        platform: "node",
        target: "node18",
      }),
    ),
    copyFile(
      resolve(vercelPackage, "LICENSE"),
      resolve(distDirectory, "LICENSE.vercel-functions"),
    ),
  ]);
}

async function verifyDeclarationCompatibility(directory) {
  const declarationFiles = await collectDeclarationFiles(directory);
  const inlineTypePattern = /(?:import|export)\s*\{[^}]*\btype\s+[A-Za-z0-9_$]/s;

  for (const filePath of declarationFiles) {
    const contents = await readFile(filePath, "utf8");
    if (inlineTypePattern.test(contents)) {
      throw new Error(
        `Declaration file "${filePath}" contains an inline type import/export specifier, which breaks TypeScript < 4.5 consumers. Use statement-level "import type" or "export type" in src/.`,
      );
    }
  }
}

async function collectDeclarationFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        return collectDeclarationFiles(path);
      }
      return entry.name.endsWith(".d.ts") ? [path] : [];
    }),
  );
  return files.flat();
}
