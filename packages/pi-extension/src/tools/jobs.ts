/** Tools for the background jobs `bash` starts. */

import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { formatOutcome, formatSummary } from "../lib/jobs/job.ts";
import type { JobSummary } from "../lib/jobs/job.ts";
import type { JobTable } from "../lib/jobs/table.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULT_LINES = 50;

const id = Type.String({ description: "Job id, such as k3f" });

export interface JobListDetails {
	jobs: JobSummary[];
}

export interface JobReadDetails {
	job: JobSummary;
	/** Whether earlier output was left out. */
	truncated: boolean;
}

export interface JobStopDetails {
	job: JobSummary;
}

export function registerJobTools(pi: ExtensionAPI, table: () => JobTable): void {
	pi.registerTool({
		name: "job_list",
		label: "Jobs",
		description:
			"List the background jobs bash started, with their status, running time and log file. Not a way to wait for one: a message arrives when a job ends.",
		promptSnippet: "List background jobs",
		parameters: Type.Object({}),
		annotations: { readOnlyHint: true },
		async execute() {
			const jobs = table()
				.list()
				.map(job => table().summary(job.id));
			const text = jobs.length === 0 ? "There are no background jobs." : jobs.map(formatSummary).join("\n");
			return { content: [{ type: "text", text }], details: { jobs } satisfies JobListDetails };
		},
	});

	pi.registerTool({
		name: "job_read",
		label: "Job output",
		description:
			"Show the latest output of a background job and its status. To search the output or read its start, use grep or read on the log file.",
		promptSnippet: "Show a background job's latest output",
		parameters: Type.Object({
			id,
			mode: Type.Optional(
				StringEnum(["tail", "new"] as const, {
					description: "tail (default): the last lines. new: only what was written since you last saw its output.",
				}),
			),
			lines: Type.Optional(
				Type.Integer({ description: `Most lines to show (default ${DEFAULT_LINES}, at most 2000)`, minimum: 1 }),
			),
		}),
		annotations: { readOnlyHint: true },
		async execute(_toolCallId, params) {
			const mode = params.mode ?? "tail";
			const { text, truncated, missing } = await table().read(params.id, mode, params.lines ?? DEFAULT_LINES);
			const job = table().summary(params.id);
			const output = [
				...(truncated ? ["[Earlier output left out.]"] : []),
				text === "" ? emptyText(mode, missing) : text,
				"",
				formatOutcome(job),
				`Log: ${job.logPath}`,
			].join("\n");
			return { content: [{ type: "text", text: output }], details: { job, truncated } satisfies JobReadDetails };
		},
	});

	pi.registerTool({
		name: "job_stop",
		label: "Stop job",
		description: "Stop a running background job and its child processes. Returns once they are gone.",
		promptSnippet: "Stop a background job",
		parameters: Type.Object({ id }),
		annotations: { destructiveHint: true },
		async execute(_toolCallId, params) {
			await table().stop(params.id, "agent");
			const job = table().summary(params.id);
			return { content: [{ type: "text", text: formatOutcome(job) }], details: { job } satisfies JobStopDetails };
		},
	});
}

function emptyText(mode: "tail" | "new", missing: boolean): string {
	if (missing) return "(the log is gone)";
	return mode === "new" ? "(no new output)" : "(no output yet)";
}
