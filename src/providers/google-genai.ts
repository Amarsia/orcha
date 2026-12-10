import type { GoogleGenAI } from "@google/genai/web";
import { importOptionalModule } from "../runtime/optional-module.js";
import type { ProviderConfiguration } from "../types.js";
import { ClientPool } from "./client-pool.js";
import {
  generateGoogleContent,
  toGoogleContentClient,
} from "./google-gemini.js";
import type {
  ProviderAdapter,
  ProviderRequest,
  ProviderResponse,
} from "./types.js";

const googleGenAIClientPool = new ClientPool<GoogleGenAI>({ maxEntries: 16 });
let googleGenAISdkPromise:
  | Promise<typeof import("@google/genai/web")>
  | undefined;

function loadGoogleGenAISdk(): Promise<typeof import("@google/genai/web")> {
  if (!googleGenAISdkPromise) {
    googleGenAISdkPromise = importOptionalModule(
      "@google/genai/web",
      () => import("@google/genai/web"),
    ).catch((error) => {
      googleGenAISdkPromise = undefined;
      throw error;
    });
  }
  return googleGenAISdkPromise;
}

export const googleGenAIProvider: ProviderAdapter = {
  name: "googlegenai",
  generate: generateGoogleGenAI,
};

async function generateGoogleGenAI(
  configuration: ProviderConfiguration,
  request: ProviderRequest,
): Promise<ProviderResponse> {
  if (!configuration.apiKey?.trim()) {
    throw new Error(
      'Missing Google GenAI API key in orcha.init({ providers: { googlegenai: "..." } }).',
    );
  }

  const client = await getPooledGoogleGenAIClient(configuration);
  return generateGoogleContent(
    toGoogleContentClient(client),
    request,
    "googlegenai",
  );
}

async function getPooledGoogleGenAIClient(
  configuration: ProviderConfiguration,
): Promise<GoogleGenAI> {
  const { GoogleGenAI } = await loadGoogleGenAISdk();
  const cacheKey = JSON.stringify([
    configuration.apiKey,
    configuration.baseUrl ?? "",
  ]);
  return googleGenAIClientPool.getOrCreate(
    cacheKey,
    () =>
      new GoogleGenAI({
        apiKey: configuration.apiKey,
        ...(configuration.baseUrl
          ? { httpOptions: { baseUrl: configuration.baseUrl } }
          : {}),
      }),
  );
}
