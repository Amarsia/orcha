import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { loadBuildTool } from "./build-tooling.js";

export function loadProjectEnvironment(projectRoot: string): void {
  const path = resolve(projectRoot, ".env");
  if (existsSync(path)) {
    const { config } = loadBuildTool("dotenv", projectRoot);
    const result = config({ path, override: false, quiet: true });
    if (result.error) {
      throw result.error;
    }
  }
}
