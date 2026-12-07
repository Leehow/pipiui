import { getApiProvider } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { createFlapcodeBootstrap } from "./bootstrap.js";
import { stripUnsupportedFlapcodeParams } from "./client.js";
import { resolveFlapcodeApiKey } from "./config.js";
import { createFlapcodeProvider, FLAPCODE_PROVIDER_ID } from "./provider.js";
import { captureFlapcodeRateLimitHeaders } from "./quota.js";

/** Minimal shape of the hook context this extension reads. */
type FlapcodeHookContext = {
  model?: { provider?: string };
  modelRegistry?: { getApiKeyForProvider?(provider: string): Promise<string | undefined> };
};

function isFlapcodeModel(model: { provider?: string } | undefined): boolean {
  return (model?.provider || "").toLowerCase() === FLAPCODE_PROVIDER_ID;
}

function rejectAstra(modelId: unknown): void {
  if (typeof modelId === "string" && /(?:^|[^a-z0-9])astra(?:$|[^a-z0-9])/i.test(modelId)) {
    throw new Error("Flapcode 已禁用 Astra，请切换到 Flapcode 的其他模型。");
  }
}

const streamFlapcode: NonNullable<ProviderConfig["streamSimple"]> = (model, context, options) => {
  rejectAstra(model.id);
  const adapter = getApiProvider(model.api);
  if (!adapter) throw new Error(`Flapcode: no API adapter for ${model.api}`);
  return adapter.streamSimple(model, context, {
    ...options,
    onPayload: async (payload, requestModel) => {
      const transformed = await options?.onPayload?.(payload, requestModel);
      const request = transformed === undefined ? payload : transformed;
      // Pi reports extension hook exceptions and continues. Check the final
      // payload outside that hook, where throwing stops the HTTP request.
      if (request && typeof request === "object" && "model" in request) rejectAstra(request.model);
      return request;
    },
  });
};

export default function (pi: ExtensionAPI): void {
  const registration = { ...createFlapcodeProvider(), streamSimple: streamFlapcode };
  pi.registerProvider(FLAPCODE_PROVIDER_ID, registration as never);

  // Subscription snapshot for the quota pill. The relay itself stays pinned;
  // see bootstrap.ts for why no gateway discovery runs here.
  const bootstrap = createFlapcodeBootstrap();

  // The relay 400s on parameters pi always sends (live-probed:
  // max_output_tokens, prompt_cache_retention); strip them on the wire.
  pi.on(
    "before_provider_request",
    (event: { payload?: unknown }, ctx: FlapcodeHookContext) => {
      if (!isFlapcodeModel(ctx.model)) return;
      // First Flapcode traffic is also the first context that can hand us the
      // key pi resolved, including a provider login stored in auth.json.
      const registry = ctx.modelRegistry;
      if (registry?.getApiKeyForProvider) {
        bootstrap.runWith(() => registry.getApiKeyForProvider!(FLAPCODE_PROVIDER_ID));
      }
      return stripUnsupportedFlapcodeParams(event.payload);
    },
  );

  // The relay forwards the ChatGPT Codex x-codex-* rate-limit headers on every
  // response; persist them for the host quota pill (there is no standalone
  // usage endpoint to probe).
  pi.on(
    "after_provider_response",
    (event: { headers?: Record<string, unknown> }, ctx: FlapcodeHookContext) => {
      if (!isFlapcodeModel(ctx.model)) return;
      captureFlapcodeRateLimitHeaders(event.headers, Date.now());
    },
  );

  // Vault/settings key: bootstrap right away, before any model is selected.
  bootstrap.run(resolveFlapcodeApiKey());
}
