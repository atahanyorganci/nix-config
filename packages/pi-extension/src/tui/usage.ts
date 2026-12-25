import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { isRecord } from "../lib/json.ts";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";

/**
 * The gateway's `/_/usage` response, drawn as a widget below the editor.
 *
 * The response is keyed by `provider:account`. A successful entry's `data` is
 * a provider report, `{ usage, resets, credits }`:
 *
 * - `usage` -- limit windows keyed by a provider-specific name, `used` 0 to 1;
 * - `resets` -- banked usage-limit resets, `{ available, total, expiresAt }`;
 * - `credits` -- pay-as-you-go usage, `{ unit, available, used }`.
 *
 * Failed entries, `{ success: false, error }`, are skipped: one account being
 * unreachable should not hide the others.
 */

type UsageWindow = {
	used: number;
	resetAt: string | null;
};

type Reset = {
	available: number;
	total: number | null;
	expiresAt: string | null;
};

type Credit = {
	unit: string;
	available: number | null;
	used: number | null;
};

type ProviderReport = {
	usage: Record<string, UsageWindow>;
	resets: Reset[];
	credits: Credit[];
};

/** One limit window, drawn as a bar. */
type WindowRow = UsageWindow & {
	kind: "window";
	label: string;
};

/** An account's banked resets and credits, drawn as text after its windows. */
type ExtrasRow = Pick<ProviderReport, "resets" | "credits"> & {
	kind: "extras";
	label: string;
};

type UsageRow = WindowRow | ExtrasRow;

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

const nullableNumber = (value: unknown): number | null => (isFiniteNumber(value) ? value : null);

const nullableString = (value: unknown): string | null => (typeof value === "string" ? value : null);

function humanize(value: string): string {
	return value.replaceAll("_", " ");
}

function parseWindows(value: unknown): Record<string, UsageWindow> {
	if (!isRecord(value)) return {};
	const windows: Record<string, UsageWindow> = {};
	for (const [name, window] of Object.entries(value)) {
		if (!isRecord(window) || !isFiniteNumber(window.used)) continue;
		windows[name] = {
			used: Math.max(0, Math.min(1, window.used)),
			resetAt: nullableString(window.resetAt),
		};
	}
	return windows;
}

function parseResets(value: unknown): Reset[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((reset): Reset[] =>
		isRecord(reset) && isFiniteNumber(reset.available)
			? [{ available: reset.available, total: nullableNumber(reset.total), expiresAt: nullableString(reset.expiresAt) }]
			: [],
	);
}

function parseCredits(value: unknown): Credit[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((credit): Credit[] =>
		isRecord(credit) && typeof credit.unit === "string"
			? [{ unit: credit.unit, available: nullableNumber(credit.available), used: nullableNumber(credit.used) }]
			: [],
	);
}

/** Decodes the response leniently: a malformed part is dropped, not fatal. */
export function parseReports(value: unknown): Map<string, ProviderReport> {
	if (!isRecord(value)) throw new Error("invalid response");

	const reports = new Map<string, ProviderReport>();
	for (const [provider, result] of Object.entries(value)) {
		if (!isRecord(result) || result.success !== true || !isRecord(result.data)) continue;
		reports.set(provider, {
			usage: parseWindows(result.data.usage),
			resets: parseResets(result.data.resets),
			credits: parseCredits(result.data.credits),
		});
	}
	return reports;
}

function formatDuration(at: string | null, now = Date.now()): string | undefined {
	if (!at) return undefined;
	const milliseconds = new Date(at).getTime() - now;
	if (Number.isNaN(milliseconds)) return undefined;
	if (milliseconds <= 0) return "now";

	const totalMinutes = Math.ceil(milliseconds / 60_000);
	const days = Math.floor(totalMinutes / 1_440);
	const hours = Math.floor((totalMinutes % 1_440) / 60);
	const minutes = totalMinutes % 60;

	if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
	if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
	return `${minutes}m`;
}

export function formatReset(reset: Reset, now = Date.now()): string {
	const showTotal = reset.total !== null && reset.total !== reset.available;
	const of = showTotal ? ` of ${reset.total}` : "";
	const noun = (showTotal ? reset.total : reset.available) === 1 ? "reset" : "resets";
	const expiry = formatDuration(reset.expiresAt, now);
	return `${reset.available}${of} ${noun}${expiry ? ` (expires in ${expiry})` : ""}`;
}

/** `unit` is an ISO currency code, or `credits` for a plain count. */
export function formatAmount(amount: number, unit: string): string {
	if (unit === "credits") {
		return `${amount.toLocaleString("en", { maximumFractionDigits: 2 })} ${amount === 1 ? "credit" : "credits"}`;
	}
	try {
		return amount.toLocaleString("en", { style: "currency", currency: unit });
	} catch {
		// Not a currency `Intl` knows; show the unit as the provider gave it.
		return `${amount.toLocaleString("en", { maximumFractionDigits: 2 })} ${unit}`;
	}
}

function formatCredit(credit: Credit): string | undefined {
	const parts: string[] = [];
	if (credit.available !== null) parts.push(`${formatAmount(credit.available, credit.unit)} left`);
	if (credit.used !== null) parts.push(`${formatAmount(credit.used, credit.unit)} used`);
	return parts.length > 0 ? parts.join(", ") : undefined;
}

/** The account's resets and credits as one line, or nothing when it has neither. */
export function formatExtras(report: Pick<ProviderReport, "resets" | "credits">, now = Date.now()): string | undefined {
	const parts = [
		...report.resets.filter(reset => reset.available > 0).map(reset => formatReset(reset, now)),
		...report.credits.flatMap(credit => formatCredit(credit) ?? []),
	];
	return parts.length > 0 ? parts.join("  ·  ") : undefined;
}

/** Each account's windows, followed by a line for its resets and credits. */
function toRows(reports: Map<string, ProviderReport>): UsageRow[] {
	const rows: UsageRow[] = [];
	for (const [provider, report] of reports) {
		for (const [name, window] of Object.entries(report.usage)) {
			rows.push({ kind: "window", label: `${humanize(provider)} ${humanize(name)}`, ...window });
		}
		// Expiries are formatted when drawn, so only check there is something to draw.
		if (formatExtras(report) !== undefined) {
			rows.push({ kind: "extras", label: humanize(provider), resets: report.resets, credits: report.credits });
		}
	}
	return rows;
}

export function parseRows(value: unknown): UsageRow[] {
	const rows = toRows(parseReports(value));
	if (rows.length === 0) throw new Error("response contained no usage data");
	return rows;
}

// Matches the gateway the models are served from. `PI_USAGE_ENDPOINT` overrides
// it so the widget follows a gateway that is not on the default port.
const ENDPOINT = process.env.PI_USAGE_ENDPOINT ?? "http://localhost:3000/_/usage";
const WIDGET_ID = "local-usage";
const MIN_BAR_WIDTH = 6;
const MAX_BAR_WIDTH = 30;

function progressBar(used: number, width: number): string {
	const filled = Math.round(used * width);
	return `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
}

function usageColor(used: number): "accent" | "warning" | "error" {
	if (used >= 0.95) return "error";
	if (used >= 0.8) return "warning";
	return "accent";
}

function renderRows(allRows: UsageRow[], width: number, theme: Theme): string[] {
	if (width <= 0) return [];

	// Bars are sized from the window rows alone; extras rows are free text that
	// only shares the label column, and is truncated to whatever width is left.
	const rows = allRows.filter((row): row is WindowRow => row.kind === "window");
	const now = Date.now();
	const percentages = rows.map(row => `${Math.round(row.used * 100)}`.padStart(3) + "%");
	const resetDurations = rows.map(row => formatDuration(row.resetAt, now));
	const fullResets = resetDurations.map(duration => (duration ? `  ·  resets in ${duration}` : ""));
	const shortResets = resetDurations.map(duration => (duration ? ` · ${duration}` : ""));
	const longestLabel = Math.max(0, ...allRows.map(row => visibleWidth(row.label)));

	let resets = fullResets;
	let resetWidth = Math.max(0, ...resets.map(visibleWidth));
	let labelWidth = longestLabel;
	// Two spaces after the label, one after the bar, and four for "100%".
	const chromeWidth = 2 + 1 + 4;
	let barWidth = width - labelWidth - chromeWidth - resetWidth;

	if (barWidth < MIN_BAR_WIDTH) {
		resets = shortResets;
		resetWidth = Math.max(0, ...resets.map(visibleWidth));
		barWidth = width - labelWidth - chromeWidth - resetWidth;
	}

	if (barWidth < MIN_BAR_WIDTH) {
		resets = rows.map(() => "");
		resetWidth = 0;
		barWidth = width - labelWidth - chromeWidth;
	}

	if (barWidth < MIN_BAR_WIDTH) {
		labelWidth = Math.max(1, width - MIN_BAR_WIDTH - chromeWidth);
		barWidth = width - labelWidth - chromeWidth;
	}

	barWidth = Math.max(1, Math.min(MAX_BAR_WIDTH, barWidth));

	const padLabel = (text: string): string => {
		const label = truncateToWidth(text, labelWidth, "…");
		return label + " ".repeat(Math.max(0, labelWidth - visibleWidth(label)));
	};

	return allRows.map(row => {
		if (row.kind === "extras") {
			const line = `${theme.fg("muted", padLabel(row.label))}  ${theme.fg("dim", formatExtras(row, now) ?? "")}`;
			return truncateToWidth(line, width, "…");
		}
		const index = rows.indexOf(row);
		const line =
			`${theme.fg("muted", padLabel(row.label))}  ` +
			`${theme.fg(usageColor(row.used), progressBar(row.used, barWidth))} ` +
			`${theme.fg("text", percentages[index] ?? "  ?%")}` +
			`${theme.fg("dim", resets[index] ?? "")}`;
		return truncateToWidth(line, width, "");
	});
}

export function registerUsage(pi: ExtensionAPI): void {
	let visible = false;
	let rows: UsageRow[] = [];
	let error: string | undefined;
	let loading = false;
	let activeTui: TUI | undefined;
	let activeRequest: AbortController | undefined;
	let requestGeneration = 0;

	const requestRender = () => activeTui?.requestRender();

	const installWidget = (ctx: ExtensionContext) => {
		if (!ctx.hasUI || !visible) {
			ctx.ui.setWidget(WIDGET_ID, undefined);
			return;
		}

		ctx.ui.setWidget(
			WIDGET_ID,
			(tui, theme): Component & { dispose(): void } => {
				activeTui = tui;
				return {
					render(width: number): string[] {
						if (rows.length > 0) return renderRows(rows, width, theme);
						const message = loading ? "Fetching usage…" : `Usage unavailable: ${error ?? "no data"}`;
						const color = loading ? "dim" : "error";
						return [truncateToWidth(theme.fg(color, message), width, "")];
					},
					invalidate() {},
					dispose() {
						if (activeTui === tui) activeTui = undefined;
					},
				};
			},
			{ placement: "belowEditor" },
		);
	};

	const refresh = async (ctx: ExtensionContext, notifyOnError = false) => {
		if (!visible) return;

		activeRequest?.abort();
		const controller = new AbortController();
		activeRequest = controller;
		const generation = ++requestGeneration;
		const timeout = setTimeout(() => controller.abort(), 5_000);
		loading = true;
		error = undefined;
		requestRender();

		try {
			const response = await fetch(ENDPOINT, { signal: controller.signal });
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			const nextRows = parseRows(await response.json());
			if (generation !== requestGeneration) return;
			rows = nextRows;
		} catch (cause) {
			if (generation !== requestGeneration) return;
			error = controller.signal.aborted ? "request timed out" : cause instanceof Error ? cause.message : String(cause);
			if (notifyOnError && ctx.hasUI) ctx.ui.notify(`Usage refresh failed: ${error}`, "error");
		} finally {
			clearTimeout(timeout);
			if (generation === requestGeneration) {
				loading = false;
				activeRequest = undefined;
				requestRender();
			}
		}
	};

	const setVisible = async (ctx: ExtensionContext, nextVisible: boolean) => {
		visible = nextVisible;
		installWidget(ctx);
		if (visible) await refresh(ctx, true);
		else activeRequest?.abort();
		ctx.ui.notify(`Usage widget ${visible ? "shown" : "hidden"}`, "info");
	};

	pi.registerCommand("usage", {
		description: "Toggle local usage widget; options: on, off, refresh",
		handler: async (args, ctx) => {
			switch (args.trim().toLowerCase()) {
				case "on":
					await setVisible(ctx, true);
					break;
				case "off":
					await setVisible(ctx, false);
					break;
				case "refresh":
					if (!visible) {
						visible = true;
						installWidget(ctx);
					}
					await refresh(ctx, true);
					break;
				default:
					await setVisible(ctx, !visible);
			}
		},
	});

	pi.registerShortcut("super+shift+u", {
		description: "Toggle local usage widget",
		handler: async ctx => setVisible(ctx, !visible),
	});

	pi.on("session_start", async (_event, ctx) => {
		installWidget(ctx);
		if (visible) await refresh(ctx);
	});

	pi.on("agent_settled", async (_event, ctx) => {
		await refresh(ctx);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		requestGeneration++;
		activeRequest?.abort();
		activeRequest = undefined;
		activeTui = undefined;
		ctx.ui.setWidget(WIDGET_ID, undefined);
	});
}
