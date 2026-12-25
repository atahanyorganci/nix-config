import { describe, expect, it } from "vitest";
import { buildSearchQuery, matchesDomainFilters, normalizeDomainFilters } from "../src/lib/domain-filter.ts";
import {
	buildDuckDuckGoArgs,
	DuckDuckGoError,
	normalizeResultCount,
	parseCurlOutput,
	parseDuckDuckGoHtml,
	resolveDuckDuckGoUrl,
} from "../src/lib/sources/duckduckgo.ts";

function argAfter(args: string[], flag: string): string {
	const index = args.indexOf(flag);
	if (index < 0) throw new Error(`missing ${flag}`);
	return args[index + 1] ?? "";
}

describe("request construction", () => {
	it("matches SearXNG's DuckDuckGo POST form and browser headers", () => {
		const args = buildDuckDuckGoArgs({ query: "nix flakes", recencyFilter: "week" });
		expect(argAfter(args, "--request")).toBe("POST");
		expect(argAfter(args, "--cookie")).toBe("kl=us-en; df=w");
		expect(args).toContain("Sec-Fetch-Dest: document");
		expect(args).toContain("Sec-Fetch-Mode: navigate");
		expect(args).toContain("Sec-Fetch-Site: same-origin");
		expect(args).toContain("Sec-Fetch-User: ?1");
		expect(args).toContain("Content-Type: application/x-www-form-urlencoded");
		expect(args).toContain("Referer: https://html.duckduckgo.com/html/");
		expect(args.at(-1)).toBe("https://html.duckduckgo.com/html/");

		const form = new URLSearchParams(argAfter(args, "--data-raw"));
		expect(form.get("q")).toBe("nix flakes");
		expect(form.get("b")).toBe("");
		expect(form.get("kl")).toBe("us-en");
		expect(form.get("df")).toBe("w");
	});

	it("does not send a b field or vqd on page one", () => {
		const form = new URLSearchParams(argAfter(buildDuckDuckGoArgs({ query: "nix" }), "--data-raw"));
		expect(form.get("b")).toBe("");
		expect(form.has("vqd")).toBe(false);
	});

	it("builds SearXNG's follow-up page form when vqd is present", () => {
		const form = new URLSearchParams(
			argAfter(buildDuckDuckGoArgs({ query: "nix", page: 2, vqd: "4-123" }), "--data-raw"),
		);
		expect(form.has("b")).toBe(false);
		expect(form.get("vqd")).toBe("4-123");
		expect(form.get("api")).toBe("d.js");
		expect(form.get("o")).toBe("json");
		expect(form.get("v")).toBe("l");
		expect(form.get("dc")).toBe("11");
		expect(form.get("s")).toBe("10");
		expect(() => buildDuckDuckGoArgs({ query: "nix", page: 2 })).toThrow(DuckDuckGoError);
	});
});

describe("response parsing", () => {
	it("extracts status and body from curl's write-out marker", () => {
		const output = "<html>ok</html>\n__DUCKDUCKGO_HTTP_STATUS__:200\n";
		expect(parseCurlOutput(output)).toEqual({ body: "<html>ok</html>", status: 200 });
	});

	it("extracts web results, answers and vqd while skipping ads and missing hrefs", () => {
		const html = `<!doctype html><html><body>
			<div id="links">
				<div class="web-result">
					<h2><a class="result__a" href="https://nixos.wiki/wiki/Flakes">Flakes - NixOS Wiki</a></h2>
					<a class="result__snippet">Nix flakes guide</a>
				</div>
				<div class="web-result result--ad result--ad--small">
					<h2><a class="result__a" href="https://ads.example/">Ad</a></h2>
				</div>
				<div class="web-result">
					<h2><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnix.dev%2Fconcepts%2Fflakes.html&rut=abc">Flakes — nix.dev</a></h2>
					<a class="result__snippet">Official docs</a>
				</div>
				<div class="web-result">
					<h2><a class="result__a" href="https://blocked.example/page">Blocked</a></h2>
				</div>
				<div class="web-result"><h2><a class="result__a">No href</a></h2></div>
				<div class="web-result">
					<h2><a class="result__a" href="https://nixos.wiki/wiki/Flakes">Duplicate</a></h2>
				</div>
			</div>
			<div id="zero_click_abstract">A flake is a reproducible description.</div>
			<form><input name="vqd" value="4-123"></form>
		</body></html>`;

		const parsed = parseDuckDuckGoHtml(html, normalizeDomainFilters(["-blocked.example"]));
		expect(parsed.results).toEqual([
			{ title: "Flakes - NixOS Wiki", url: "https://nixos.wiki/wiki/Flakes", snippet: "Nix flakes guide" },
			{
				title: "Flakes — nix.dev",
				url: "https://nix.dev/concepts/flakes.html",
				snippet: "Official docs",
			},
		]);
		expect(parsed.answer).toBe("A flake is a reproducible description.");
		expect(parsed.vqd).toBe("4-123");
	});

	it("reports an anomaly challenge as an error", () => {
		expect(() => parseDuckDuckGoHtml('<form id="challenge-form"></form>')).toThrow(DuckDuckGoError);
		expect(() => parseDuckDuckGoHtml('<div class="anomaly-modal"></div>')).toThrow(DuckDuckGoError);
	});

	it("unwraps DuckDuckGo redirect links", () => {
		expect(
			resolveDuckDuckGoUrl("//duckduckgo.com/l/?uddg=https%3A%2F%2Fnix.dev%2Fconcepts%2Fflakes.html&rut=abc"),
		).toBe("https://nix.dev/concepts/flakes.html");
		expect(resolveDuckDuckGoUrl("https://nixos.wiki/wiki/Flakes")).toBe("https://nixos.wiki/wiki/Flakes");
		expect(resolveDuckDuckGoUrl("javascript:alert(1)")).toBeNull();
	});
});

describe("domain filters and limits", () => {
	it("injects site filters into the query and filters results again", () => {
		const filters = normalizeDomainFilters(["Example.com", "-bad.example"]);
		expect(buildSearchQuery("nix flakes", filters)).toBe("nix flakes site:example.com -site:bad.example");
		expect(matchesDomainFilters("https://docs.example.com/page", filters)).toBe(true);
		expect(matchesDomainFilters("https://bad.example/page", filters)).toBe(false);
	});

	it("clamps result counts to the tool range", () => {
		expect(normalizeResultCount(undefined)).toBe(5);
		expect(normalizeResultCount(0)).toBe(1);
		expect(normalizeResultCount(999)).toBe(20);
	});
});
