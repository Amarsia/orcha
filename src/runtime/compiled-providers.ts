import type { ProviderAdapter } from "../providers/types.js";

/**
 * Browser and React Native providers that need an SDK. `orchajs build` adds the
 * ones the project's agents use, so apps never install the others.
 */
export const googleGenAIProvider: ProviderAdapter | undefined = undefined;
