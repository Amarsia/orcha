import { randomUUID } from "node:crypto";
import { basename, resolve } from "node:path";
import { syncAmarsiaProject } from "../amarsia/sync.js";
import { createSessionStore } from "../storage/create-store.js";
import { NodeFileSessionDataStore } from "../storage/node-session-data-store.js";
import { NodeSqliteSessionDataStore } from "../storage/node-sqlite-facade.js";
import {
  createCloudSessionDataStore,
  createCloudSessionStore,
} from "./optional-features.js";
import "./file-access-node.js";
import type { RuntimePlatform } from "./platform.js";
import { waitUntil } from "./vercel-wait-until.js";

export const nodeRuntimePlatform: RuntimePlatform = {
  randomUUID,
  scheduleBackgroundTask(task) {
    if (process.env.VERCEL === "1") {
      waitUntil(task());
    }
  },
  projectRoot(configuration) {
    return resolve(
      configuration.root ??
        process.env.ORCHA_PROJECT_ROOT ??
        process.cwd(),
    );
  },
  createSessionStore({ configuration, projectRoot, manifest }) {
    const strategy = configuration.storage?.strategy;
    const local = createSessionStore({
      strategy: strategy === "cloud" ? "node-jsonl" : strategy,
      directory: configuration.storage?.directory,
      projectRoot,
      agentName: manifest.key ?? manifest.name,
    });
    if (strategy !== "cloud") {
      return local;
    }
    if (!configuration.amarsia?.key) {
      throw new Error('Storage strategy "cloud" requires amarsia.key.');
    }
    return createCloudSessionStore({
      local,
      key: configuration.amarsia.key,
      endpoint: configuration.amarsia.endpoint,
      agentName: manifest.key ?? manifest.name,
    });
  },
  createSessionDataStore({ configuration, projectRoot, manifest }) {
    const strategy = configuration.storage?.strategy;
    const agentName = manifest.key ?? manifest.name;
    const local =
      strategy === "sqlite"
        ? new NodeSqliteSessionDataStore(
            configuration.storage?.directory,
            projectRoot,
            agentName,
          )
        : new NodeFileSessionDataStore(
            configuration.storage?.directory,
            projectRoot,
            agentName,
          );
    if (strategy !== "cloud") {
      return local;
    }
    if (!configuration.amarsia?.key) {
      throw new Error('Storage strategy "cloud" requires amarsia.key.');
    }
    return createCloudSessionDataStore({
      local,
      key: configuration.amarsia.key,
      endpoint: configuration.amarsia.endpoint,
      agentName,
    });
  },
  resolveParsedFilesDirectory({ configuration, projectRoot }) {
    // SQLite keeps parsed files inside the SQLite session_data table so the DB stays self-contained.
    if (configuration.storage?.strategy === "sqlite") {
      return undefined;
    }
    const sessionsDir = resolve(
      projectRoot,
      configuration.storage?.directory ?? ".orcha/sessions",
    );
    return basename(sessionsDir) === "sessions"
      ? resolve(sessionsDir, "..", "parsed")
      : resolve(sessionsDir, "parsed");
  },
  syncProject({ configuration, bundle, projectRoot }) {
    if (!configuration.amarsia?.key) {
      return;
    }
    syncAmarsiaProject({
      key: configuration.amarsia.key,
      endpoint: configuration.amarsia.endpoint,
      bundle,
      projectRoot,
    });
  },
};
