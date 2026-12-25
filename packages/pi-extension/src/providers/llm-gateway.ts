/**
 * Resolving the agent gateway's model list against models.dev.
 *
 * The gateway's `/v1/models` is the availability list: which account-prefixed
 * ids it serves and whether each offers the `priority` service tier. It carries
 * no context limits, prices, modalities or reasoning scale. models.dev has
 * those, so we map each gateway prefix to a models.dev provider shard and merge
 * the two per model.
 */

import { createProvider, type ApiKeyAuth, type Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import { isRecord } from "../lib/json.ts";

export const GATEWAY_ID = "llm-gateway";
const GATEWAY_NAME = "Agent Gateway";
const GATEWAY_BASE_URL = "https://ai.yorganci.dev/v1";
const MODELS_DEV_BASE_URL = "https://models.dev/experimental/v2.0/providers";
export const MODELS_DEV_LABS_URL = "https://models.dev/search-index.json";

/**
 * Verified compatibility for the gateway's OpenAI-completions surface. Its URL
 * is not auto-detected as OpenAI, so every flag Pi would otherwise infer has to
 * be explicit.
 */
export const GATEWAY_COMPAT = {
	supportsDeveloperRole: true,
	supportsReasoningEffort: true,
	supportsUsageInStreaming: true,
} as const;

/**
 * gateway model prefix -> models.dev provider ids, in lookup order.
 *
 * `claude-code` is served by the same Anthropic account catalogue as
 * `anthropic`. The gateway's `opencode` catalogue is OpenCode Go (its prices
 * and effort scales are the Go shard's); the fallback covers ids that only
 * exist in the broader OpenCode shard.
 */
const PROVIDER_CANDIDATES: Record<string, readonly string[]> = {
	"claude-code": ["anthropic"],
	anthropic: ["anthropic"],
	opencode: ["opencode-go", "opencode"],
};

/** A model as `/v1/models` returns it. */
export interface GatewayModelInfo {
	id: string;
	name?: string;
	owned_by?: string;
	service_tiers?: readonly string[];
}

export interface ModelsDevModel {
	id?: string;
	canonical_id?: string;
	type?: string;
	name?: string;
	modalities?: {
		input?: readonly string[];
		output?: readonly string[];
	};
	capabilities?: {
		reasoning?: {
			supported?: boolean;
			toggle?: boolean;
			effort?: readonly string[];
		};
	};
	limit?: {
		context?: number;
		output?: number;
	};
	cost?: {
		text?: {
			input?: {
				price?: number;
				cache?: {
					read?: number;
					write?: number | Record<string, number>;
				};
				overrides?: readonly ModelsDevCostOverride[];
			};
			output?: {
				price?: number;
				overrides?: readonly ModelsDevCostOverride[];
			};
		};
	};
}

interface ModelsDevCostOverride {
	price?: number;
	cache?: {
		read?: number;
		write?: number | Record<string, number>;
	};
	when?: {
		context?: {
			gt?: number;
		};
	};
}

export interface ModelsDevProvider {
	id?: string;
	name?: string;
	models?: Record<string, ModelsDevModel>;
}

/** A Pi chat model plus the gateway's supported service tiers. */
type GatewayModel = Model<"openai-completions"> & {
	serviceTiers: readonly string[];
};

type ProviderFetcher = (providerId: string, signal: AbortSignal) => Promise<ModelsDevProvider | undefined>;

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const FALLBACK_CONTEXT_WINDOW = 128_000;
const FALLBACK_MAX_TOKENS = 16_384;
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** Human-readable lab name for a canonical id's vendor prefix. */
function vendorName(
	canonicalId: string | undefined,
	labs: ReadonlyMap<string, string> | undefined,
): string | undefined {
	const prefix = canonicalId?.split("/", 1)[0]?.trim().toLowerCase();
	if (!prefix) return undefined;
	return (
		labs?.get(prefix) ??
		prefix
			.split(/[-_]+/)
			.filter(Boolean)
			.map(part => part[0]!.toUpperCase() + part.slice(1))
			.join(" ")
	);
}

function splitLabel(value: string): string[] {
	return value
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter(Boolean);
}

/** Mirrors pi's model picker: true when the name adds no word beyond the ID. */
function nameAddsNothing(name: string, id: string): boolean {
	const idWords = splitLabel(id);
	const idTokens = new Set(idWords);
	const compactId = idWords.join("");
	const isCovered = (word: string) => idTokens.has(word) || (word.length > 1 && compactId.includes(word));
	return splitLabel(name).every(isCovered);
}

function displayName(
	model: ModelsDevModel,
	info: GatewayModelInfo,
	providerName: string | undefined,
	labs: ReadonlyMap<string, string> | undefined,
): string {
	const base = model.name ?? info.name ?? info.id;
	const vendor = vendorName(model.canonical_id, labs) ?? providerName?.trim();
	if (!vendor) return base;
	// Do not repeat a suffix the source name already carries, e.g. a future
	// model named "Foo by Bar (Bar)".
	if (base.endsWith(`(${vendor})`)) return base;

	const candidates = [`${base} (${vendor})`, `${base} (${vendor} AI)`, `${base} (${vendor} lab)`];
	return candidates.find(candidate => !nameAddsNothing(candidate, info.id)) ?? candidates[0]!;
}

const finite = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** Parses a models.dev cache-write rate, whose v2 form can be keyed by TTL. */
function cacheWriteRate(value: unknown): number | undefined {
	const direct = finite(value);
	if (direct !== undefined) return direct;
	if (!isRecord(value)) return undefined;

	let best: { minutes: number; rate: number } | undefined;
	for (const [ttl, raw] of Object.entries(value)) {
		const rate = finite(raw);
		const minutes = ttlMinutes(ttl);
		if (rate === undefined || minutes === undefined) continue;
		if (!best || minutes < best.minutes) best = { minutes, rate };
	}
	return best?.rate;
}

/** `"5m"` -> 5, `"1h"` -> 60; undefined for anything else. */
function ttlMinutes(ttl: string): number | undefined {
	const match = /^(\d+(?:\.\d+)?)\s*([mh])$/.exec(ttl);
	if (!match) return undefined;
	const amount = Number(match[1]);
	return match[2] === "h" ? amount * 60 : amount;
}

function modelCost(model: ModelsDevModel): { input: number; output: number; cacheRead: number; cacheWrite: number } {
	const text = model.cost?.text;
	const input = finite(text?.input?.price) ?? 0;
	const output = finite(text?.output?.price) ?? 0;
	// Pi requires every rate. A rate models.dev omits is billed at the input
	// rate, matching how the gateway's own pricing treats it.
	const cacheRead = finite(text?.input?.cache?.read) ?? input;
	const cacheWrite = cacheWriteRate(text?.input?.cache?.write) ?? input;
	return { input, output, cacheRead, cacheWrite };
}

function costTiers(
	model: ModelsDevModel,
	base: { input: number; output: number; cacheRead: number; cacheWrite: number },
): Model<"openai-completions">["cost"]["tiers"] {
	const text = model.cost?.text;
	const overrides = new Map<number, { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }>();

	const entry = (threshold: number) => {
		let current = overrides.get(threshold);
		if (!current) {
			current = {};
			overrides.set(threshold, current);
		}
		return current;
	};

	for (const override of text?.input?.overrides ?? []) {
		const threshold = finite(override.when?.context?.gt);
		if (threshold === undefined || threshold <= 0) continue;
		const target = entry(threshold);
		const price = finite(override.price);
		if (price !== undefined) target.input = price;
		const cacheRead = finite(override.cache?.read);
		if (cacheRead !== undefined) target.cacheRead = cacheRead;
		const cacheWrite = cacheWriteRate(override.cache?.write);
		if (cacheWrite !== undefined) target.cacheWrite = cacheWrite;
	}

	for (const override of text?.output?.overrides ?? []) {
		const threshold = finite(override.when?.context?.gt);
		if (threshold === undefined || threshold <= 0) continue;
		const price = finite(override.price);
		if (price !== undefined) entry(threshold).output = price;
	}

	const tiers = [...overrides.entries()]
		.sort(([a], [b]) => a - b)
		.map(([threshold, patch]) => {
			const input = patch.input ?? base.input;
			return {
				inputTokensAbove: threshold,
				input,
				output: patch.output ?? base.output,
				cacheRead: patch.cacheRead ?? input,
				cacheWrite: patch.cacheWrite ?? input,
			};
		});

	return tiers.length > 0 ? tiers : undefined;
}

function modelInput(model: ModelsDevModel): ("text" | "image")[] {
	const modalities = model.modalities?.input ?? [];
	const input: ("text" | "image")[] = ["text"];
	if (modalities.some(value => value === "image" || value.startsWith("image/"))) input.push("image");
	return input;
}

function reasoningSupported(model: ModelsDevModel): boolean {
	return model.capabilities?.reasoning?.supported === true;
}

function thinkingLevelMap(model: ModelsDevModel): Model<"openai-completions">["thinkingLevelMap"] {
	if (!reasoningSupported(model)) return undefined;
	const reasoning = model.capabilities?.reasoning ?? {};
	const efforts = reasoning.effort ?? [];

	if (efforts.length > 0) {
		const map: Record<string, string | null> = {};
		for (const level of THINKING_LEVELS) {
			const effort = level === "off" ? "none" : level;
			map[level] = efforts.includes(effort) ? effort : null;
		}
		return map;
	}

	// Toggle-only models take thinking on or off; models that reason without
	// declaring an effort scale take the OpenAI levels.
	if (reasoning.toggle === true) {
		return {
			off: "none",
			minimal: null,
			low: null,
			medium: null,
			high: "high",
			xhigh: null,
			max: null,
		};
	}
	return {
		off: "none",
		minimal: null,
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: null,
		max: null,
	};
}

function providerCandidates(prefix: string): readonly string[] {
	return PROVIDER_CANDIDATES[prefix] ?? (prefix ? [prefix] : []);
}

function splitGatewayId(id: string): { prefix: string; suffix: string } {
	const separator = id.indexOf("/");
	if (separator <= 0 || separator === id.length - 1) return { prefix: "", suffix: id };
	return { prefix: id.slice(0, separator), suffix: id.slice(separator + 1) };
}

function isChatModel(model: ModelsDevModel): boolean {
	return model.type === undefined || model.type === "chat";
}

function findModelsDevModel(provider: ModelsDevProvider | undefined, suffix: string): ModelsDevModel | undefined {
	const models = provider?.models;
	if (!models) return undefined;
	const direct = models[suffix];
	if (direct && isChatModel(direct)) return direct;
	for (const model of Object.values(models)) {
		if (isChatModel(model) && model.id === suffix) return model;
	}
	return undefined;
}

/** Builds one Pi model from the gateway entry and its models.dev entry. */
export function toGatewayModel(
	info: GatewayModelInfo,
	modelsDevModel: ModelsDevModel | undefined,
	options: {
		baseUrl?: string;
		providerName?: string | undefined;
		labs?: ReadonlyMap<string, string> | undefined;
	} = {},
): GatewayModel {
	const serviceTiers = info.service_tiers?.length ? info.service_tiers : ["default"];
	const baseUrl = options.baseUrl ?? GATEWAY_BASE_URL;

	if (!modelsDevModel) {
		return {
			id: info.id,
			name: info.name ?? info.id,
			api: "openai-completions",
			provider: GATEWAY_ID,
			baseUrl,
			reasoning: false,
			input: ["text"],
			cost: { ...ZERO_COST },
			contextWindow: FALLBACK_CONTEXT_WINDOW,
			maxTokens: FALLBACK_MAX_TOKENS,
			compat: GATEWAY_COMPAT,
			serviceTiers,
		};
	}

	const reasoning = reasoningSupported(modelsDevModel);
	const map = thinkingLevelMap(modelsDevModel);
	const contextWindow = finite(modelsDevModel.limit?.context) ?? FALLBACK_CONTEXT_WINDOW;
	const maxTokens = finite(modelsDevModel.limit?.output) ?? FALLBACK_MAX_TOKENS;
	const base = modelCost(modelsDevModel);
	const tiers = costTiers(modelsDevModel, base);

	return {
		id: info.id,
		name: displayName(modelsDevModel, info, options.providerName, options.labs),
		api: "openai-completions",
		provider: GATEWAY_ID,
		baseUrl,
		reasoning,
		...(map ? { thinkingLevelMap: map } : {}),
		input: modelInput(modelsDevModel),
		cost: tiers ? { ...base, tiers } : base,
		contextWindow,
		maxTokens,
		compat: GATEWAY_COMPAT,
		serviceTiers,
	};
}

/**
 * Merges the gateway's model list with models.dev metadata. Provider shards are
 * fetched lazily: a model stops at the first candidate shard that lists it, so
 * the broader `opencode` shard is only requested when an id is absent from
 * `opencode-go`.
 */
export async function resolveModels(
	gatewayModels: readonly GatewayModelInfo[],
	fetchProvider: ProviderFetcher,
	signal: AbortSignal,
	options: { baseUrl?: string; labs?: ReadonlyMap<string, string> | undefined } = {},
): Promise<GatewayModel[]> {
	const docs = new Map<string, ModelsDevProvider | undefined>();

	const load = async (providerId: string): Promise<ModelsDevProvider | undefined> => {
		if (docs.has(providerId)) return docs.get(providerId);
		const doc = await fetchProvider(providerId, signal);
		docs.set(providerId, doc);
		return doc;
	};

	const pending = gatewayModels.map(info => {
		const { prefix, suffix } = splitGatewayId(info.id);
		return {
			info,
			suffix,
			candidates: providerCandidates(prefix),
			modelsDev: undefined as ModelsDevModel | undefined,
			providerName: undefined as string | undefined,
		};
	});

	let remaining = pending;
	for (let step = 0; remaining.length > 0; step++) {
		const active = remaining.filter(entry => entry.candidates[step] !== undefined);
		if (active.length === 0) break;

		const providerIds = [...new Set(active.map(entry => entry.candidates[step]!))];
		await Promise.all(providerIds.map(load));
		if (signal.aborted) throw new DOMException("Aborted", "AbortError");

		for (const entry of active) {
			const doc = docs.get(entry.candidates[step]!);
			entry.modelsDev = findModelsDevModel(doc, entry.suffix);
			if (entry.modelsDev) entry.providerName = doc?.name;
		}
		remaining = active.filter(entry => entry.modelsDev === undefined);
		// Entries that never had this step's candidate are never revisited.
		remaining = remaining.filter(entry => entry.candidates.length > step + 1);
	}

	return pending.map(entry =>
		toGatewayModel(entry.info, entry.modelsDev, { ...options, providerName: entry.providerName }),
	);
}

/** Fetches the gateway's model availability list. */
export async function fetchGatewayModels(baseUrl: string, signal: AbortSignal): Promise<GatewayModelInfo[]> {
	const url = `${baseUrl.replace(/\/+$/, "")}/models`;
	const response = await fetch(url, { headers: { accept: "application/json" }, signal });
	if (!response.ok) throw new Error(`Gateway models request failed (${response.status}): ${url}`);
	const payload: unknown = await response.json();
	if (!isRecord(payload) || !Array.isArray(payload.data)) {
		throw new Error(`Gateway models response from ${url} is not an OpenAI model list`);
	}
	const models: GatewayModelInfo[] = [];
	for (const entry of payload.data) {
		if (!isRecord(entry) || typeof entry.id !== "string" || entry.id.length === 0) continue;
		models.push({
			id: entry.id,
			...(typeof entry.name === "string" ? { name: entry.name } : {}),
			...(typeof entry.owned_by === "string" ? { owned_by: entry.owned_by } : {}),
			...(Array.isArray(entry.service_tiers)
				? { service_tiers: entry.service_tiers.filter(value => typeof value === "string") }
				: {}),
		});
	}
	return models;
}

/** Fetches one models.dev provider shard; a missing provider is not an error. */
async function fetchModelsDevProvider(providerId: string, signal: AbortSignal): Promise<ModelsDevProvider | undefined> {
	const url = `${MODELS_DEV_BASE_URL}/${encodeURIComponent(providerId)}.json`;
	const response = await fetch(url, { headers: { accept: "application/json" }, signal });
	if (response.status === 404) return undefined;
	if (!response.ok) throw new Error(`models.dev request failed (${response.status}): ${url}`);
	const payload: unknown = await response.json();
	if (!isRecord(payload)) throw new Error(`models.dev response from ${url} is not an object`);
	return payload as ModelsDevProvider;
}

/** Fetches models.dev's search index and extracts the lab id -> display name map. */
export async function fetchModelsDevLabs(signal: AbortSignal): Promise<Map<string, string>> {
	const response = await fetch(MODELS_DEV_LABS_URL, { headers: { accept: "application/json" }, signal });
	if (!response.ok) throw new Error(`models.dev labs request failed (${response.status}): ${MODELS_DEV_LABS_URL}`);
	const payload: unknown = await response.json();
	if (!Array.isArray(payload)) {
		throw new Error(`models.dev labs response from ${MODELS_DEV_LABS_URL} is not a list`);
	}

	const labs = new Map<string, string>();
	for (const entry of payload) {
		if (!isRecord(entry) || entry.type !== "lab") continue;
		if (typeof entry.id !== "string" || typeof entry.title !== "string") continue;
		const id = entry.id.trim().toLowerCase();
		const title = entry.title.trim();
		if (id && title) labs.set(id, title);
	}
	return labs;
}

/** Keyless auth: NetBird decides who can reach the gateway, so there is no login. */
const GATEWAY_AUTH: { apiKey: ApiKeyAuth } = {
	apiKey: {
		name: "NetBird network",
		resolve: async () => ({ auth: { apiKey: "netbird" }, source: "NetBird network" }),
	},
};

export const llmGatewayProvider = createProvider({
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
