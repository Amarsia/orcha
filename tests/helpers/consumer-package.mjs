import { cp, mkdir, readFile, symlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

export async function copyPackageToConsumerNodeModules(root) {
  const nodeModules = resolve(root, "node_modules");
  const packageRoot = resolve(nodeModules, "orchajs");
  const manifestPath = resolve(repositoryRoot, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));

  await mkdir(packageRoot, { recursive: true });
  await Promise.all([
    cp(manifestPath, resolve(packageRoot, "package.json")),
    ...["dist", "dist-cjs"].map((directory) =>
      cp(resolve(repositoryRoot, directory), resolve(packageRoot, directory), {
        recursive: true,
      }),
    ),
    // Model an install without optional integrations, using the workspace's
    // installed runtime dependencies without a network-dependent npm install.
    ...Object.keys(manifest.dependencies ?? {}).map(async (dependency) => {
      const target = resolve(nodeModules, dependency);
      await mkdir(dirname(target), { recursive: true });
      await symlink(resolve(repositoryRoot, "node_modules", dependency), target, "junction");
    }),
  ]);
  return packageRoot;
}
