import { afterEach, describe, expect, it, vi } from "vitest";
import {
	fetchGatewayModels,
	fetchModelsDevLabs,
	GATEWAY_COMPAT,
	GATEWAY_ID,
	llmGatewayProvider,
	MODELS_DEV_LABS_URL,
	resolveModels,
	toGatewayModel,
	type GatewayModelInfo,
	type ModelsDevModel,
	type ModelsDevProvider,
} from "../src/providers/llm-gateway.ts";
import { registerModelProfile } from "../src/tui/model-profile.ts";

const signal = new AbortController().signal;
const labs = new Map([
	["anthropic", "Anthropic"],
	["zhipuai", "Zhipu AI"],
	["minimax", "MiniMax"],
	["xiaomi", "Xiaomi"],
	["reflection", "Reflection"],
]);

function registerGateway() {
	let provider: unknown;
	const commands = new Map<string, unknown>();
	const shortcuts = new Map<string, unknown>();
	const flags = new Map<string, unknown>();
	const events = new Map<string, unknown>();
	const pi = {
		registerProvider(candidate: unknown) {
			provider = candidate;
		},
		on(event: string, handler: unknown) {
			events.set(event, handler);
		},
		registerFlag(name: string, definition: unknown) {
			flags.set(name, definition);
		},
		registerShortcut(key: string, definition: unknown) {
			shortcuts.set(key, definition);
		},
		registerCommand(name: string, definition: unknown) {
			commands.set(name, definition);
		},
	};
	pi.registerProvider(llmGatewayProvider);
	registerModelProfile(pi as never);
	return { provider, commands, shortcuts, flags, events };
}

function devModel(overrides: Partial<ModelsDevModel> = {}): ModelsDevModel {
	return {
		id: "model",
		type: "chat",
		name: "Model",
		modalities: { input: ["text"], output: ["text"] },
		capabilities: { reasoning: { supported: false } },
		limit: { context: 128_000, output: 16_384 },
		cost: { text: { input: { price: 1 }, output: { price: 2 } } },
		...overrides,
	};
}

const anthropicDoc: ModelsDevProvider = {
	name: "Anthropic",
	models: {
		"claude-haiku-5-5": devModel({
			id: "claude-haiku-5-5",
			canonical_id: "anthropic/claude-haiku-5-5",
			name: "Claude Haiku 5.5",
			modalities: { input: ["text", "image/png", "application/pdf"], output: ["text"] },
			capabilities: {
				reasoning: {
					supported: true,
					toggle: true,
					effort: ["low", "medium", "high", "xhigh", "max"],
				},
			},
			limit: { context: 1_000_000, output: 128_000 },
			cost: {
				text: {
					input: {
						price: 0.1,
						cache: { read: 0.01, write: { "1h": 0.2, "5m": 0.125 } },
						overrides: [
							{
								when: { context: { gt: 100_000 } },
								price: 0.5,
								cache: { read: 0.05, write: { "5m": 0.625, "1h": 1 } },
							},
						],
					},
					output: {
						price: 0.5,
						overrides: [{ when: { context: { gt: 100_000 } }, price: 2.5 }],
					},
				},
			},
		}),
	},
};

const opencodeGoDoc: ModelsDevProvider = {
	name: "OpenCode Go",
	models: {
		"glm-5.4": devModel({
			id: "glm-5.4",
			canonical_id: "zhipuai/glm-5.4",
			name: "GLM-5.4",
			modalities: { input: ["text", "image/jpeg", "video/mp4"], output: ["text"] },
			capabilities: { reasoning: { supported: true, effort: ["low", "high", "max"] } },
			limit: { context: 1_000_000, output: 131_072 },
			cost: { text: { input: { price: 1.4, cache: { read: 0.26 } }, output: { price: 4.4 } } },
		}),
		"minimax-m3": devModel({
			id: "minimax-m3",
			canonical_id: "minimax/MiniMax-M3",
			name: "MiniMax-M3",
			capabilities: { reasoning: { supported: true, toggle: true } },
		}),
		"mimo-v2.6-pro": devModel({
			id: "mimo-v2.6-pro",
			canonical_id: "xiaomi/mimo-v2.6-pro",
			name: "MiMo-V2.6-Pro",
			capabilities: { reasoning: { supported: true } },
		}),
		"beam-contributor": devModel({
			id: "beam-contributor",
			canonical_id: "reflection/beam-1.0-501b-a23b",
			name: "Beam Contributor",
			cost: { text: { input: { price: 0 }, output: { price: 0 } } },
		}),
	},
};

const opencodeDoc: ModelsDevProvider = {
	name: "OpenCode",
	models: {
		// No canonical_id: falls back to the matched models.dev provider's name.
		"only-in-opencode": devModel({ id: "only-in-opencode", name: "OpenCode Only" }),
	},
};

describe("models.dev conversion", () => {
	it("converts limits, modalities, reasoning and tiered pricing", () => {
		const model = toGatewayModel(
			{
				id: "claude-code/claude-haiku-5-5",
				name: "Claude Haiku 5.5",
				service_tiers: ["default", "priority"],
			},
			anthropicDoc.models!["claude-haiku-5-5"],
			{ labs },
		);

		expect(model.provider).toBe(GATEWAY_ID);
		expect(model.id).toBe("claude-code/claude-haiku-5-5");
		expect(model.name).toBe("Claude Haiku 5.5 (Anthropic)");
		expect(model.api).toBe("openai-completions");
		expect(model.baseUrl).toBe("https://ai.yorganci.dev/v1");
		expect(model.contextWindow).toBe(1_000_000);
		expect(model.maxTokens).toBe(128_000);
		expect(model.input).toEqual(["text", "image"]);
		expect(model.reasoning).toBe(true);
		expect(model.thinkingLevelMap).toEqual({
			off: null,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max",
		});
		expect(model.cost).toEqual({
			input: 0.1,
			output: 0.5,
			cacheRead: 0.01,
			cacheWrite: 0.125,
			tiers: [
				{
					inputTokensAbove: 100_000,
					input: 0.5,
					output: 2.5,
					cacheRead: 0.05,
					cacheWrite: 0.625,
				},
			],
		});
		expect(model.compat).toEqual(GATEWAY_COMPAT);
		expect(model.serviceTiers).toEqual(["default", "priority"]);
	});

	it("maps effort-only, toggle-only and effort-less reasoning models", () => {
		const glm = toGatewayModel({ id: "opencode/glm-5.4" }, opencodeGoDoc.models!["glm-5.4"], { labs });
		expect(glm.name).toBe("GLM-5.4 (Zhipu AI)");
		expect(glm.input).toEqual(["text", "image"]);
		expect(glm.thinkingLevelMap).toEqual({
			off: null,
			minimal: null,
			low: "low",
			medium: null,
			high: "high",
			xhigh: null,
			max: "max",
		});
		expect(glm.cost).toEqual({ input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 1.4 });

		const toggle = toGatewayModel({ id: "opencode/minimax-m3" }, opencodeGoDoc.models!["minimax-m3"], { labs });
		expect(toggle.name).toBe("MiniMax-M3 (MiniMax AI)");
		expect(toggle.thinkingLevelMap).toEqual({
			off: "none",
			minimal: null,
			low: null,
			medium: null,
			high: "high",
			xhigh: null,
			max: null,
		});

		const noEffort = toGatewayModel({ id: "opencode/mimo-v2.6-pro" }, opencodeGoDoc.models!["mimo-v2.6-pro"], { labs });
		expect(noEffort.name).toBe("MiMo-V2.6-Pro (Xiaomi)");
		expect(noEffort.thinkingLevelMap).toEqual({
			off: "none",
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: null,
			max: null,
		});
	});

	it("falls back to conservative defaults when models.dev has no entry", () => {
		const model = toGatewayModel({ id: "future/unknown", name: "Future Model" }, undefined);
		expect(model.name).toBe("Future Model");
		expect(model.reasoning).toBe(false);
		expect(model.input).toEqual(["text"]);
		expect(model.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(model.contextWindow).toBe(128_000);
		expect(model.maxTokens).toBe(16_384);
		expect(model.serviceTiers).toEqual(["default"]);
	});

	it("falls back to the matched provider's name and humanizes unknown vendors", () => {
		const oldClaude = toGatewayModel(
			{ id: "claude-code/claude-opus-4-8", name: "Claude Opus 4.8" },
			devModel({ id: "claude-opus-4-8", name: "Claude Opus 4.8" }),
			{ providerName: "Anthropic" },
		);
		expect(oldClaude.name).toBe("Claude Opus 4.8 (Anthropic)");

		const apiClaude = toGatewayModel(
			{ id: "anthropic/claude-opus-4-8", name: "Claude Opus 4.8" },
			devModel({ id: "claude-opus-4-8", name: "Claude Opus 4.8" }),
			{ providerName: "Anthropic" },
		);
		expect(apiClaude.name).toBe("Claude Opus 4.8 (Anthropic AI)");

		const unknown = toGatewayModel(
			{ id: "opencode/widget-1" },
			devModel({
				id: "widget-1",
				canonical_id: "acme-labs/widget-1",
				name: "Widget 1",
			}),
		);
		expect(unknown.name).toBe("Widget 1 (Acme Labs)");
	});
});

describe("gateway and models.dev resolution", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("maps prefixes to models.dev shards and only fetches the broader shard when needed", async () => {
		const gateway: GatewayModelInfo[] = [
			{ id: "claude-code/claude-haiku-5-5", service_tiers: ["default", "priority"] },
			{ id: "opencode/glm-5.4" },
			{ id: "opencode/only-in-opencode", name: "Fallback Name" },
			{ id: "future/unknown", name: "Future Model" },
		];
		const requested: string[] = [];
		const docs: Record<string, ModelsDevProvider> = {
			anthropic: anthropicDoc,
			"opencode-go": opencodeGoDoc,
			opencode: opencodeDoc,
		};

		const models = await resolveModels(
			gateway,
			async (providerId, receivedSignal) => {
				expect(receivedSignal).toBe(signal);
				requested.push(providerId);
				return docs[providerId];
			},
			signal,
			{ labs },
		);

		expect(requested).toEqual(["anthropic", "opencode-go", "future", "opencode"]);
		expect(models.map(model => model.id)).toEqual(gateway.map(entry => entry.id));
		expect(models[0]!.serviceTiers).toEqual(["default", "priority"]);
		expect(models[0]!.name).toBe("Claude Haiku 5.5 (Anthropic)");
		expect(models[1]!.name).toBe("GLM-5.4 (Zhipu AI)");
		expect(models[2]!.name).toBe("OpenCode Only (OpenCode AI)");
		expect(models[3]!.name).toBe("Future Model");
		expect(models[3]!.contextWindow).toBe(128_000);
	});

	it("resolves lab names from the models.dev search index", async () => {
		const fetchMock = vi.fn(
			async () =>
				new Response(
					JSON.stringify([
						{ type: "model", id: "zhipuai/glm-5.4", title: "GLM-5.4" },
						{ type: "lab", id: "zhipuai", title: "Zhipu AI" },
						{ type: "lab", id: " Anthropic ", title: " Anthropic " },
						{ type: "lab", id: "missing-title" },
					]),
					{ status: 200 },
				),
		);
		vi.stubGlobal("fetch", fetchMock);

		const resolved = await fetchModelsDevLabs(signal);
		expect(fetchMock).toHaveBeenCalledWith(MODELS_DEV_LABS_URL, {
			headers: { accept: "application/json" },
			signal,
		});
		expect([...resolved.entries()]).toEqual([
			["zhipuai", "Zhipu AI"],
			["anthropic", "Anthropic"],
		]);
	});

	it("reads /v1/models without dropping service tiers", async () => {
		const fetchMock = vi.fn(
			async () =>
				new Response(
					JSON.stringify({
						data: [
							{ id: "opencode/glm-5.4", object: "model", name: "GLM-5.4", service_tiers: ["default"] },
							{ id: "claude-code/claude-opus-5-6", object: "model", service_tiers: ["default", "priority"] },
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
		);
		vi.stubGlobal("fetch", fetchMock);

		const models = await fetchGatewayModels("https://ai.yorganci.dev/v1/", signal);
		expect(fetchMock).toHaveBeenCalledWith("https://ai.yorganci.dev/v1/models", {
			headers: { accept: "application/json" },
			signal,
		});
		expect(models).toEqual([
			{ id: "opencode/glm-5.4", name: "GLM-5.4", service_tiers: ["default"] },
			{ id: "claude-code/claude-opus-5-6", service_tiers: ["default", "priority"] },
		]);
	});

	it("registers a keyless provider and persists the refreshed catalogue", async () => {
		const { provider: registered, commands, shortcuts, flags, events } = registerGateway();
		expect(commands.has("context")).toBe(true);
		expect(commands.has("fast")).toBe(true);
		expect(shortcuts.size).toBe(2);
		expect(flags.has("fast")).toBe(true);
		expect(events.has("before_provider_request")).toBe(true);
		const gatewayProvider = registered as {
			id: string;
			auth: { apiKey?: { resolve: () => Promise<unknown> } };
			refreshModels?: (context: {
				stored?: unknown;
				publish: (publication: { persist?: unknown; update?: () => void }) => Promise<boolean>;
				allowNetwork: boolean;
				signal: AbortSignal;
				baseUrl?: string;
			}) => Promise<void>;
		};

		expect(gatewayProvider.id).toBe("llm-gateway");
		expect(await gatewayProvider.auth.apiKey?.resolve()).toEqual({
			auth: { apiKey: "netbird" },
			source: "NetBird network",
		});

		const gatewayResponse = {
			data: [
				{ id: "opencode/glm-5.4", service_tiers: ["default"] },
				{ id: "claude-code/claude-haiku-5-5", service_tiers: ["default", "priority"] },
			],
		};
		const fetchMock = vi.fn(async (url: string) => {
			if (url === "https://ai.yorganci.dev/v1/models") {
				return new Response(JSON.stringify(gatewayResponse), { status: 200 });
			}
			if (url === MODELS_DEV_LABS_URL) {
				return new Response(
					JSON.stringify([
						{ type: "lab", id: "anthropic", title: "Anthropic" },
						{ type: "lab", id: "zhipuai", title: "Zhipu AI" },
					]),
					{ status: 200 },
				);
			}
			if (url === "https://models.dev/experimental/v2.0/providers/anthropic.json") {
				return new Response(JSON.stringify(anthropicDoc), { status: 200 });
			}
			if (url === "https://models.dev/experimental/v2.0/providers/opencode-go.json") {
				return new Response(JSON.stringify(opencodeGoDoc), { status: 200 });
			}
			return new Response("not found", { status: 404 });
		});
		vi.stubGlobal("fetch", fetchMock);

		const publications: { persist?: unknown; update?: () => void }[] = [];
		await gatewayProvider.refreshModels?.({
			publish: async publication => {
				publications.push(publication);
				publication.update?.();
				return true;
			},
			allowNetwork: true,
			baseUrl: "https://ai.yorganci.dev/v1",
			signal,
		});

		expect(publications).toHaveLength(1);
		const persisted = publications[0]!.persist as { models: Array<{ id: string }>; checkedAt: number };
		expect(persisted.models.map(model => model.id)).toEqual(["opencode/glm-5.4", "claude-code/claude-haiku-5-5"]);
		expect(typeof persisted.checkedAt).toBe("number");
	});

	it("restores the stored catalogue without network access", async () => {
		const { provider: registered } = registerGateway();
		const gatewayProvider = registered as {
			refreshModels?: (context: {
				stored?: { models: unknown[]; checkedAt: number };
				publish: (publication: { persist?: unknown; update?: () => void }) => Promise<boolean>;
				allowNetwork: boolean;
				signal: AbortSignal;
			}) => Promise<void>;
		};

		const storedModel = toGatewayModel({ id: "opencode/glm-5.4" }, opencodeGoDoc.models!["glm-5.4"]);
		const publications: { persist?: unknown; update?: () => void }[] = [];
		await gatewayProvider.refreshModels?.({
			stored: { models: [storedModel], checkedAt: 1 },
			publish: async publication => {
				publications.push(publication);
				publication.update?.();
				return true;
			},
			allowNetwork: false,
			signal,
		});

		expect(publications).toHaveLength(1);
		expect(publications[0]!.persist).toBeUndefined();
	});
});
