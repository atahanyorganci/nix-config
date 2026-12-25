import { parseHTML } from "linkedom";
import { buildSearchQuery, matchesDomainFilters, normalizeDomainFilters } from "../domain-filter.ts";
import { run } from "../process.ts";
import type { DomainFilters } from "../domain-filter.ts";

export const RECENCY_FILTERS = ["day", "week", "month", "year"] as const;

export type RecencyFilter = (typeof RECENCY_FILTERS)[number];

export interface SearchResult {
	title: string;
	url: string;
	snippet: string;
}

export interface SearchResponse {
	answer: string;
	results: SearchResult[];
}

// Properties accept an explicit `undefined` so callers can forward optional
// tool parameters directly under `exactOptionalPropertyTypes`.
export interface SearchOptions {
	numResults?: number | undefined;
	recencyFilter?: RecencyFilter | undefined;
	/** Domains to restrict to, or `-example.com` to exclude a domain. */
	domainFilter?: string[] | undefined;
	signal?: AbortSignal | undefined;
}

const DEFAULT_CURL_BIN = "curl_firefox147";
const DUCKDUCKGO_URL = "https://html.duckduckgo.com/html/";
const DEFAULT_KL = "us-en";
const SEARCH_TIMEOUT_MS = 30_000;
const MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const STATUS_MARKER = "\n__DUCKDUCKGO_HTTP_STATUS__:";
const RECENCY_PARAM: Record<RecencyFilter, string> = { day: "d", week: "w", month: "m", year: "y" };

export class DuckDuckGoError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DuckDuckGoError";
	}
}

export function getCurlBin(): string {
	const configured = process.env.WEB_SEARCH_CURL_BIN?.trim();
	return configured || DEFAULT_CURL_BIN;
}

export interface DuckDuckGoPageOptions {
	query: string;
	page?: number | undefined;
	vqd?: string | null | undefined;
	kl?: string | undefined;
	recencyFilter?: RecencyFilter | undefined;
}

export function buildDuckDuckGoArgs(options: DuckDuckGoPageOptions): string[] {
	const page = options.page ?? 1;
	if (!Number.isInteger(page) || page < 1) throw new DuckDuckGoError("DuckDuckGo page must be a positive integer");
	if (page > 1 && !options.vqd) throw new DuckDuckGoError("DuckDuckGo follow-up pages require a vqd token");

	const kl = options.kl?.trim() || DEFAULT_KL;
	const form = new URLSearchParams();
	form.set("q", options.query);
	if (page === 1) form.set("b", "");
	form.set("kl", kl);

	const cookies = [`kl=${kl}`];
	if (options.recencyFilter) {
		const df = RECENCY_PARAM[options.recencyFilter];
		form.set("df", df);
		cookies.push(`df=${df}`);
	}

	if (page > 1) {
		form.set("vqd", options.vqd ?? "");
		form.set("nextParams", "");
		form.set("api", "d.js");
		form.set("o", "json");
		form.set("v", "l");
		const offset = 10 + (page - 2) * 15;
		form.set("dc", String(offset + 1));
		form.set("s", String(offset));
	}

	return [
		"--silent",
		"--show-error",
		"--compressed",
		"--max-time",
		String(SEARCH_TIMEOUT_MS / 1000),
		"--request",
		"POST",
		"--header",
		"Accept-Language: en-US,en;q=0.9",
		"--header",
		"Sec-Fetch-Dest: document",
		"--header",
		"Sec-Fetch-Mode: navigate",
		"--header",
		"Sec-Fetch-Site: same-origin",
		"--header",
		"Sec-Fetch-User: ?1",
		"--header",
		`Referer: ${DUCKDUCKGO_URL}`,
		"--header",
		"Content-Type: application/x-www-form-urlencoded",
		"--cookie",
		cookies.join("; "),
		"--data-raw",
		form.toString(),
		"--write-out",
		`${STATUS_MARKER}%{http_code}\n`,
		DUCKDUCKGO_URL,
	];
}

export function parseCurlOutput(stdout: string): { body: string; status: number } {
	const markerIndex = stdout.lastIndexOf(STATUS_MARKER);
	if (markerIndex === -1) throw new DuckDuckGoError("curl did not report an HTTP status");
	const status = Number.parseInt(stdout.slice(markerIndex + STATUS_MARKER.length).trim(), 10);
	if (!Number.isFinite(status)) throw new DuckDuckGoError("curl returned an invalid HTTP status");
	return { body: stdout.slice(0, markerIndex), status };
}

interface PageElement {
	getAttribute(name: string): string | null;
	readonly textContent: string | null;
	querySelector(selector: string): PageElement | null;
}

interface PageDocument {
	querySelector(selector: string): PageElement | null;
	querySelectorAll(selector: string): Iterable<PageElement>;
}

export interface ParsedDuckDuckGoPage {
	results: SearchResult[];
	answer: string;
	vqd: string | null;
}

export function resolveDuckDuckGoUrl(raw: string): string | null {
	try {
		const absolute = raw.startsWith("//") ? `https:${raw}` : raw;
		const url = new URL(absolute, DUCKDUCKGO_URL);
		if (url.hostname === "duckduckgo.com" || url.hostname.endsWith(".duckduckgo.com")) {
			const target = url.pathname.startsWith("/l/")
				? url.searchParams.get("uddg")
				: url.pathname === "/y.js"
					? url.searchParams.get("u")
					: null;
			if (target) return new URL(target).toString();
		}
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		return url.toString();
	} catch {
		return null;
	}
}

export function parseDuckDuckGoHtml(
	html: string,
	filters: DomainFilters = { allowed: [], blocked: [] },
): ParsedDuckDuckGoPage {
	const { document } = parseHTML(html);
	const page = document as unknown as PageDocument;
	if (page.querySelector("form#challenge-form") || page.querySelector(".anomaly-modal")) {
		throw new DuckDuckGoError("DuckDuckGo returned a bot challenge");
	}

	const results: SearchResult[] = [];
	const seen = new Set<string>();
	for (const node of Array.from(page.querySelectorAll("#links .web-result"))) {
		const classes = node.getAttribute("class") ?? "";
		if (/(?:^|\s)result--ad(?:\s|$)/.test(classes)) continue;
		const link = node.querySelector("h2 a[href]") ?? node.querySelector("h2 a");
		const href = link?.getAttribute("href")?.trim();
		if (!link || !href) continue;
		const url = resolveDuckDuckGoUrl(href);
		if (!url || !matchesDomainFilters(url, filters) || seen.has(url)) continue;
		seen.add(url);
		const title = (link.textContent ?? "").trim() || url;
		const snippet = (node.querySelector(".result__snippet")?.textContent ?? "").trim();
		results.push({ title, url, snippet });
	}

	const zeroClick = (page.querySelector("#zero_click_abstract")?.textContent ?? "").trim();
	const answer =
		zeroClick &&
		!zeroClick.includes("Your IP address is") &&
		!zeroClick.includes("Your user agent:") &&
		!zeroClick.includes("URL Decoded:")
			? zeroClick
			: "";
	const vqd = page.querySelector('input[name="vqd"]')?.getAttribute("value")?.trim() || null;
	return { results, answer, vqd };
}

interface FetchPageOptions {
	page?: number | undefined;
	vqd?: string | null | undefined;
	recencyFilter?: RecencyFilter | undefined;
	signal?: AbortSignal | undefined;
}

async function fetchPage(query: string, options: FetchPageOptions): Promise<{ body: string; status: number }> {
	const args = buildDuckDuckGoArgs({
		query,
		page: options.page,
		vqd: options.vqd,
		recencyFilter: options.recencyFilter,
	});
	try {
		const { stdout } = await run(getCurlBin(), args, {
			encoding: "utf8",
			maxBuffer: MAX_BUFFER_BYTES,
			timeout: SEARCH_TIMEOUT_MS,
			...(options.signal ? { signal: options.signal } : {}),
		});
		const { body, status } = parseCurlOutput(stdout);
		if (status === 202) throw new DuckDuckGoError("DuckDuckGo returned a bot challenge (HTTP 202)");
		if (status === 303) return { body, status };
		if (status < 200 || status >= 300) throw new DuckDuckGoError(`DuckDuckGo search failed with HTTP ${status}`);
		return { body, status };
	} catch (error) {
		if (error instanceof DuckDuckGoError) throw error;
		if (options.signal?.aborted) throw new DuckDuckGoError("DuckDuckGo search aborted");
		const missing =
			typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT";
		if (missing) {
			throw new DuckDuckGoError(`curl impersonation binary not found: ${getCurlBin()}`);
		}
		const message = error instanceof Error ? error.message : String(error);
		throw new DuckDuckGoError(`curl impersonation failed: ${message}`);
	}
}

function formatAnswer(answer: string, results: SearchResult[]): string {
	const parts: string[] = [];
	if (answer) parts.push(answer);
	for (const result of results) {
		parts.push(
			result.snippet
				? `${result.snippet}\nSource: ${result.title} (${result.url})`
				: `Source: ${result.title} (${result.url})`,
		);
	}
	return parts.join("\n\n");
}

export function normalizeResultCount(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return 5;
	return Math.max(1, Math.min(Math.floor(value), 20));
}

export async function searchWithDuckDuckGo(query: string, options: SearchOptions = {}): Promise<SearchResponse> {
	const numResults = normalizeResultCount(options.numResults);
	const filters = normalizeDomainFilters(options.domainFilter);
	const searchQuery = buildSearchQuery(query, filters);

	const first = await fetchPage(searchQuery, {
		page: 1,
		recencyFilter: options.recencyFilter,
		signal: options.signal,
	});
	const firstPage = parseDuckDuckGoHtml(first.body, filters);
	const results = [...firstPage.results];
	let answer = firstPage.answer;

	if (results.length < numResults && firstPage.vqd) {
		try {
			const second = await fetchPage(searchQuery, {
				page: 2,
				vqd: firstPage.vqd,
				recencyFilter: options.recencyFilter,
				signal: options.signal,
			});
			const secondPage = parseDuckDuckGoHtml(second.body, filters);
			for (const result of secondPage.results) {
				if (results.length >= numResults) break;
				if (results.some(existing => existing.url === result.url)) continue;
				results.push(result);
			}
			if (!answer) answer = secondPage.answer;
		} catch (error) {
			if (options.signal?.aborted) throw error;
			// The first page is still useful if a follow-up page fails.
		}
	}

	const limited = results.slice(0, numResults);
	return { answer: formatAnswer(answer, limited), results: limited };
}
