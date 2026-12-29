import type {
  CompiledActionManifest,
  CompiledAgentManifest,
  CompiledBundle,
} from "../types.js";

/** Rebuilds a manifest with every action of every agent and subagent mapped. */
export function mapBundleActions(
  bundle: CompiledBundle,
  transform: (action: CompiledActionManifest) => CompiledActionManifest,
): CompiledBundle {
  const mapAgent = (agent: CompiledAgentManifest): CompiledAgentManifest => ({
    ...agent,
    actions: mapValues(agent.actions, transform),
    subagents: mapValues(agent.subagents, mapAgent),
  });
  return { ...bundle, agents: mapValues(bundle.agents, mapAgent) };
}

function mapValues<T>(
  values: Record<string, T> | undefined,
  transform: (value: T) => T,
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(values ?? {}).map(([key, value]) => [key, transform(value)]),
  );
}
