/**
 * llm-gateway — the custom provider for https://ai.yorganci.dev and the
 * per-model profiling that goes with it.
 *
 * The gateway is keyless: it sits behind NetBird, ignores caller credentials,
 * and speaks OpenAI chat completions. Its `/v1/models` lists which account-
 * prefixed models are available (and whether they offer the `priority` fast
 * tier), while models.dev supplies each model's context window, output limit,
 * price tiers, modalities and reasoning scale. Nothing about the catalogue is
 * configured here or in models.json.
 *
 * The same extension owns `/context` and `/fast`: it derives context budgets
 * from the resolved price tiers and fast capability from `service_tiers`.
 */

import { createProvider, openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import {
	fetchGatewayModels,
	fetchModelsDevLabs,
	fetchModelsDevProvider,
	GATEWAY_AUTH,
	GATEWAY_BASE_URL,
	GATEWAY_ID,
	GATEWAY_NAME,
	resolveModels,
} from "./catalog.ts";
import { registerModelProfile } from "./profile.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function llmGatewayExtension(pi: ExtensionAPI): void {
	const provider = createProvider({
		id: GATEWAY_ID,
		name: GATEWAY_NAME,
		baseUrl: GATEWAY_BASE_URL,
		auth: GATEWAY_AUTH,
		models: [],
		api: openAICompletionsApi(),
		async fetchModels(context) {
			// Present in newer pi-ai releases; older ones only expose the provider's own baseUrl.
			const baseUrl = (context as { baseUrl?: string }).baseUrl ?? GATEWAY_BASE_URL;
			const [gatewayModels, labs] = await Promise.all([
				fetchGatewayModels(baseUrl, context.signal),
				fetchModelsDevLabs(context.signal).catch(error => {
					if (context.signal.aborted) throw error;
					// Lab names are cosmetic; keep the provider usable if the search index is down.
					return new Map<string, string>();
				}),
			]);
			return resolveModels(
				gatewayModels,
				providerId => fetchModelsDevProvider(providerId, context.signal),
				context.signal,
				{ baseUrl, labs },
			);
		},
	});

	pi.registerProvider(provider);
	registerModelProfile(pi);
}

export {
	fetchGatewayModels,
	fetchModelsDevLabs,
	fetchModelsDevProvider,
	GATEWAY_AUTH,
	GATEWAY_BASE_URL,
	GATEWAY_COMPAT,
	GATEWAY_ID,
	GATEWAY_NAME,
	MODELS_DEV_LABS_URL,
	resolveModels,
	toGatewayModel,
} from "./catalog.ts";
export type { GatewayModel, GatewayModelInfo, ModelsDevModel, ModelsDevProvider } from "./catalog.ts";
