import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { delimiter, resolve } from "node:path";

export type PackageManager = "npm" | "yarn" | "pnpm" | "bun";

export function detectPackageManager(
  projectRoot: string = process.cwd(),
): PackageManager {
  if (existsSync(resolve(projectRoot, "yarn.lock"))) {
    return "yarn";
  }
  if (existsSync(resolve(projectRoot, "pnpm-lock.yaml"))) {
    return "pnpm";
  }
  if (
    existsSync(resolve(projectRoot, "bun.lock")) ||
    existsSync(resolve(projectRoot, "bun.lockb"))
  ) {
    return "bun";
  }
  const userAgent = process.env.npm_config_user_agent;
  if (userAgent?.startsWith("yarn/")) {
    return "yarn";
  }
  if (userAgent?.startsWith("pnpm/")) {
    return "pnpm";
  }
  if (userAgent?.startsWith("bun/")) {
    return "bun";
  }
  return "npm";
}

export function installCommand(
  packageManager: PackageManager,
  packages: readonly string[],
  development: boolean,
): { command: string; arguments: string[] } {
  switch (packageManager) {
    case "yarn":
      return {
        command: executable("yarn"),
        arguments: ["add", ...(development ? ["--dev"] : []), ...packages],
      };
    case "pnpm":
      return {
        command: executable("pnpm"),
        arguments: [
          "add",
          ...(development ? ["--save-dev"] : []),
          ...packages,
        ],
      };
    case "bun":
      return {
        command: executable("bun"),
        arguments: ["add", ...(development ? ["--dev"] : []), ...packages],
      };
    default:
      return {
        command: executable("npm"),
        arguments: [
          "install",
          ...(development ? ["--save-dev"] : []),
          ...packages,
        ],
      };
  }
}

export function runPackageManager(
  command: string,
  arguments_: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<number> {
  return new Promise((resolveProcess, reject) => {
    const env = options.env ?? process.env;
    const cwd = options.cwd ?? process.cwd();
    const isWindowsShim =
      process.platform === "win32" && /^(npm|pnpm|yarn)\.cmd$/.test(command);
    let executable = command;
    let args = arguments_;
    if (isWindowsShim) {
      // Only fixed shim names and package-manager tokens cross the shell boundary.
      if (args.some((argument) => !/^[\w.@/+=~^-]+$/.test(argument))) {
        reject(new Error("Unsupported argument for a Windows package-manager shim."));
        return;
      }
      // Shims such as npm.cmd locate their CLI relative to %~dp0. Pass
      // an absolute path so cmd.exe doesn't derive it from the app's cwd.
      const shim = resolveWindowsShim(command, cwd, env);
      if (!shim) {
        reject(new Error(`Could not find ${command} on PATH.`));
        return;
      }
      if (/["%!\r\n]/.test(shim)) {
        reject(new Error(`Unsupported path for the Windows package-manager shim ${command}.`));
        return;
      }
      const invocation = [shim, ...args].map((token) => `"${token}"`).join(" ");
      executable = windowsEnv(env, "ComSpec") || "cmd.exe";
      args = ["/d", "/v:off", "/s", "/c", `"${invocation}"`];
    }
    const child = spawn(executable, args, {
      cwd,
      env,
      windowsVerbatimArguments: isWindowsShim,
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (signal) {
        process.kill(process.pid, signal);
        return;
      }
      resolveProcess(code ?? 1);
    });
  });
}

function resolveWindowsShim(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  for (const entry of (windowsEnv(env, "Path") ?? "").split(delimiter)) {
    const directory = entry.trim().replace(/^"(.*)"$/, "$1");
    if (!directory) continue;
    const path = resolve(cwd, directory, command);
    if (statSync(path, { throwIfNoEntry: false })?.isFile()) return path;
  }
  return undefined;
}

function windowsEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((key) => key.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

function executable(command: string): string {
  return process.platform === "win32" && command !== "bun" ? `${command}.cmd` : command;
}
