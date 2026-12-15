import type {
  CompiledAgentManifest,
  CompiledBundle,
  OrchaInitConfiguration,
  SessionStore,
} from "../types.js";
import type { SessionDataStore } from "../storage/session-data-store.js";

export interface RuntimePlatform {
  randomUUID(): string;
  scheduleBackgroundTask?(task: () => Promise<void>): void;
  projectRoot(configuration: OrchaInitConfiguration): string;
  createSessionStore(options: {
    configuration: OrchaInitConfiguration;
    projectRoot: string;
    manifest: CompiledAgentManifest;
  }): SessionStore;
  createSessionDataStore?(options: {
    configuration: OrchaInitConfiguration;
    projectRoot: string;
    manifest: CompiledAgentManifest;
  }): SessionDataStore;
  resolveParsedFilesDirectory?(options: {
    configuration: OrchaInitConfiguration;
    projectRoot: string;
  }): string | undefined;
  syncProject?(options: {
    configuration: OrchaInitConfiguration;
    bundle: CompiledBundle;
    projectRoot: string;
  }): void;
}
