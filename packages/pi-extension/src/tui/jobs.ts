/** Background jobs in the TUI: a line per job above the editor, and `/job`. */

import { Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { CLEAR_SECONDS, formatDuration, formatOutcome, formatState, formatSummary } from "../lib/jobs/job.ts";
import type { JobId, JobState, JobSummary } from "../lib/jobs/job.ts";
import type { JobTable } from "../lib/jobs/table.ts";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";

const WIDGET_ID = "jobs";
const SHOWN_LINES = 40;

type Color = Parameters<Theme["fg"]>[0];

const STATUS: Record<JobState["status"], { icon: string; color: Color }> = {
	running: { icon: "●", color: "accent" },
	"left running": { icon: "●", color: "accent" },
	success: { icon: "✓", color: "success" },
	error: { icon: "✗", color: "error" },
	stopped: { icon: "■", color: "warning" },
	ended: { icon: "■", color: "dim" },
};

/** The jobs to show: those running, and those that ended within `CLEAR_SECONDS`. */
export function visibleJobs(jobs: readonly JobSummary[], now: number): JobSummary[] {
	return jobs.filter(({ state }) => {
		if (state.status === "running" || state.status === "left running") return true;
		return state.endedAt !== undefined && now - state.endedAt < CLEAR_SECONDS * 1000;
	});
}

export function renderJobs(jobs: readonly JobSummary[], width: number, theme: Theme): string[] {
	const rows = jobs.map(job => ({
		job,
		id: job.id,
		elapsed: job.elapsedMs === undefined ? "" : formatDuration(job.elapsedMs),
		state: `${formatState(job.state)}${job.detached ? ", detached" : ""}`,
	}));
	const widest = (values: string[]) => Math.max(0, ...values.map(value => visibleWidth(value)));
	const idWidth = widest(rows.map(row => row.id));
	const elapsedWidth = widest(rows.map(row => row.elapsed));
	const stateWidth = widest(rows.map(row => row.state));
	// The description gives way first: icon, separators and the other columns are fixed.
	const room = Math.max(0, width - (idWidth + elapsedWidth + stateWidth + 9));
	const descriptionWidth = Math.min(room, widest(rows.map(row => row.job.description)));

	return rows.map(({ job, id, elapsed, state }) => {
		const { icon, color } = STATUS[job.state.status];
		const description = truncateToWidth(job.description, descriptionWidth, "…", true);
		const line = [
			`${theme.fg(color, icon)} ${id.padStart(idWidth)}`,
			description,
			theme.fg("dim", elapsed.padStart(elapsedWidth)),
			theme.fg(color, state),
		].join("  ");
		return truncateToWidth(line, width, "");
	});
}

/** Keeps the job lines current, and gone while there are none. */
export class JobWidget {
	readonly #jobs: () => readonly JobSummary[];
	#ctx: ExtensionContext | undefined;
	#tui: TUI | undefined;
	#timer: NodeJS.Timeout | undefined;

	constructor(jobs: () => readonly JobSummary[]) {
		this.#jobs = jobs;
	}

	start(ctx: ExtensionContext): void {
		this.#ctx = ctx.hasUI ? ctx : undefined;
		this.update();
	}

	update(): void {
		if (!this.#ctx) return;
		if (visibleJobs(this.#jobs(), Date.now()).length === 0) return this.#hide();
		if (!this.#timer) {
			this.#ctx.ui.setWidget(WIDGET_ID, (tui, theme) => this.#component(tui, theme));
			// Running times advance, and jobs that ended disappear.
			this.#timer = setInterval(() => this.update(), 1000);
			this.#timer.unref();
		}
		this.#tui?.requestRender();
	}

	stop(): void {
		if (this.#ctx) this.#hide();
		this.#ctx = undefined;
	}

	#hide(): void {
		if (!this.#timer) return;
		clearInterval(this.#timer);
		this.#timer = undefined;
		this.#tui = undefined;
		this.#ctx?.ui.setWidget(WIDGET_ID, undefined);
	}

	#component(tui: TUI, theme: Theme): Component {
		this.#tui = tui;
		return {
			render: width => renderJobs(visibleJobs(this.#jobs(), Date.now()), width, theme),
			invalidate() {},
		};
	}
}

/** Draws the message about jobs that ended: a line per job, and all of it when expanded. */
export function registerJobMessage(pi: ExtensionAPI, customType: string): void {
	pi.registerMessageRenderer<{ jobs: JobSummary[] }>(customType, (message, { expanded, outputPad }, theme) => {
		if (!message.details) return undefined;
		const lines = message.details.jobs.map(job => {
			const { icon, color } = STATUS[job.state.status];
			return `${theme.fg(color, icon)} ${formatOutcome(job)}`;
		});
		if (expanded && typeof message.content === "string") lines.push("", theme.fg("dim", message.content));
		return new Text(lines.join("\n"), outputPad, 0);
	});
}

export type JobCommand =
	| { action: "list" }
	| { action: "show"; id: JobId }
	| { action: "stop"; id: JobId }
	| { action: "detach"; id: JobId };

const USAGE = "Usage: /job, /job <id>, /job stop <id>, /job detach <id>";

export function parseJobCommand(args: string): JobCommand | undefined {
	const match = /^(?:(?:(stop|detach)\s+)?([a-z][a-z\d]{2}))?$/.exec(args.trim().toLowerCase());
	if (!match) return undefined;
	if (match[2] === undefined) return { action: "list" };
	return { action: (match[1] as "stop" | "detach" | undefined) ?? "show", id: match[2] };
}

export function registerJobCommand(pi: ExtensionAPI, table: () => JobTable): void {
	pi.registerCommand("job", {
		description: "List background jobs; options: <id> to show output, stop <id>, detach <id> to keep it after Pi quits",
		getArgumentCompletions(prefix) {
			const jobs = summaries(table());
			const label = (job: JobSummary) => `${job.description} · ${formatState(job.state)}`;
			const items = [
				...jobs.map(job => ({ value: job.id, description: label(job) })),
				...jobs
					.filter(({ state }) => state.status === "running" || state.status === "left running")
					.flatMap(job => [
						{ value: `stop ${job.id}`, description: label(job) },
						...(job.detached ? [] : [{ value: `detach ${job.id}`, description: label(job) }]),
					]),
			].filter(item => item.value.startsWith(prefix.trimStart().toLowerCase()));
			return items.length > 0 ? items.map(item => ({ ...item, label: item.value })) : null;
		},
		handler: async (args, ctx) => {
			const command = parseJobCommand(args);
			if (!command) {
				ctx.ui.notify(USAGE, "warning");
				return;
			}
			try {
				ctx.ui.notify(await runJobCommand(command, table()), "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}

const summaries = (table: JobTable) => table.list().map(job => table.summary(job.id));

async function runJobCommand(command: JobCommand, table: JobTable): Promise<string> {
	switch (command.action) {
		case "list": {
			const jobs = summaries(table);
			return jobs.length === 0 ? "There are no background jobs." : jobs.map(formatSummary).join("\n");
		}
		case "show": {
			const { text, missing } = await table.peek(command.id, SHOWN_LINES);
			const empty = missing ? "(the log is gone)" : "(no output yet)";
			return `${text === "" ? empty : text}\n\n${formatSummary(table.summary(command.id))}`;
		}
		case "stop":
			await table.stop(command.id, "user");
			return formatOutcome(table.summary(command.id));
		case "detach": {
			table.detach(command.id);
			const job = table.summary(command.id);
			return `Job ${job.id} "${job.description}" is detached: it keeps running after Pi quits, without its limits. Log: ${job.logPath}`;
		}
	}
}
