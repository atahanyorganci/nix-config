/**
 * What the agent has not been told yet, going by the conversation itself. As
 * nothing else remembers it, a message that got lost is simply due again.
 */

import { stateOf } from "./job.ts";
import type { Job, JobState, JobSummary } from "./job.ts";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

/** The type of the messages about jobs. */
export const MESSAGE_TYPE = "job-update";

/** The tools whose result says how a job is doing. `job_list` does not count, being about all of them. */
const TELLING_TOOLS = new Set(["bash", "job_read", "job_stop"]);

/** How far a job has come; the agent is told about each stage after the first. */
const stageOf = ({ status }: JobState) => (status === "running" ? 0 : status === "left running" ? 1 : 2);

/** An id may be used again once its job's directory has been removed. */
const keyOf = ({ id, startedAt }: Pick<Job, "id" | "startedAt">) => `${id} ${startedAt}`;

/** The jobs whose latest stage `branch` does not mention. `entries` is all of the conversation. */
export function untold(
	jobs: readonly Job[],
	branch: readonly SessionEntry[],
	entries: () => readonly SessionEntry[],
): Job[] {
	const due = jobs.filter(job => {
		const state = stateOf(job);
		return job.background && stageOf(state) > 0 && !(state.status === "stopped" && state.by === "agent");
	});
	if (due.length === 0) return [];
	const told = stagesIn(branch);
	let elsewhere: Map<string, number> | undefined;
	return due.filter(job => {
		const stage = told.get(keyOf(job));
		if (stage !== undefined) return stageOf(stateOf(job)) > stage;
		// Started on a branch the user has left, it means nothing on this one. Started
		// by a codemode script, whose calls are not recorded, it is on none.
		elsewhere ??= stagesIn(entries());
		return !elsewhere.has(keyOf(job));
	});
}

function stagesIn(entries: readonly SessionEntry[]): Map<string, number> {
	const stages = new Map<string, number>();
	for (const job of entries.flatMap(summariesIn)) {
		stages.set(keyOf(job), Math.max(stages.get(keyOf(job)) ?? 0, stageOf(job.state)));
	}
	return stages;
}

function summariesIn(entry: SessionEntry): JobSummary[] {
	if (entry.type === "custom_message" && entry.customType === MESSAGE_TYPE)
		return (entry.details as { jobs: JobSummary[] }).jobs;
	if (entry.type !== "message" || entry.message.role !== "toolResult") return [];
	if (!TELLING_TOOLS.has(entry.message.toolName)) return [];
	// Unset for a command that ended in time, and in Pi's own details.
	const job = (entry.message.details as { job?: JobSummary } | undefined)?.job;
	return job ? [job] : [];
}
