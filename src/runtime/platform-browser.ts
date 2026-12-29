import {
  BrowserIndexedDbSessionDataStore,
  BrowserIndexedDbSessionStore,
} from "../storage/browser-indexeddb.js";
import { sharedMemorySessionStore } from "../storage/memory-session-store.js";
import { MemorySessionDataStore } from "../storage/session-data-store.js";
import type { RuntimePlatform } from "./platform.js";
import {
  createCloudSessionDataStore,
  createCloudSessionStore,
} from "./optional-features.js";
import { portableRandomUUID } from "./random-id.js";

export const browserRuntimePlatform: RuntimePlatform = {
  randomUUID: portableRandomUUID,
  projectRoot(configuration) {
    return configuration.root ?? "/";
  },
  createSessionStore({ configuration, manifest }) {
    const strategy = configuration.storage?.strategy ?? "indexeddb";
    if (strategy !== "indexeddb" && strategy !== "cloud") {
      throw new Error(
        `Browser runtimes require storage strategy "indexeddb" or "cloud", received "${strategy}".`,
      );
    }
    const agentName = manifest.key ?? manifest.name;
    // Edge runtimes have no IndexedDB. History then lasts for this process.
    const local =
      typeof indexedDB === "undefined"
        ? sharedMemorySessionStore(agentName)
        : new BrowserIndexedDbSessionStore(
            agentName,
            configuration.storage?.directory ?? "orchajs",
          );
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
  createSessionDataStore({ configuration, manifest }) {
    const strategy = configuration.storage?.strategy ?? "indexeddb";
    const agentName = manifest.key ?? manifest.name;
    const local =
      typeof indexedDB === "undefined"
        ? new MemorySessionDataStore()
        : new BrowserIndexedDbSessionDataStore(
            agentName,
            configuration.storage?.directory ?? "orchajs",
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
};
