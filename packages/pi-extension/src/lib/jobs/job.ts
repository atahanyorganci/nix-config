/**
 * What a job is, how it changes, and how it is worded for the agent and the TUI.
 *
 * Every `bash` command is a job, from its start until no process of it is left.
 * Its shell exiting is something that happens to a job, not its end: `server &`
 * is a job whose shell has exited. Most are over before the agent hears of them;
 * one that takes longer than `WAIT_SECONDS`, or leaves something running, goes on
 * in the background.
 *
 * Nothing here touches a process or a file: `step` turns what was observed into
 * the next state.
 */

import { stripVTControlCharacters } from "node:util";

/** How long `bash` waits for a command before it goes on in the background. */
export const WAIT_SECONDS = 30;
/** After which a command is killed when the agent sets no timeout. */
export const DEFAULT_TIMEOUT_SECONDS = 3_600;
/** What a command may write before it is killed: a runaway one fills a disk within minutes. */
export const MAX_LOG_BYTES = 1_000_000_000;
/** How long a job that ended stays in the TUI. */
export const CLEAR_SECONDS = 10;
/** Output lines shown to the agent when a job goes to the background and when it ends. */
export const MESSAGE_LINES = 20;
/** Between asking a job to stop and killing it. */
export const STOP_GRACE_MS = 2_000;
/** For what a shell started to end with it, before it counts as left running. */
export const LEFTOVER_GRACE_MS = 100;

const SHORT_COMMAND_LENGTH = 60;

/** Such as `k3f`; the name of the job's directory, too. */
export type JobId = string;

/** A process, told apart from a later one with the same pid by when it started. */
export interface ProcessIdentity {
	pid: number;
	/** In milliseconds. */
	startedAt: number;
}

export type Exceeded = { kind: "timeout"; timeoutSeconds: number } | { kind: "output"; maxBytes: number };

/** Exactly what is on disk, see `store.ts`. */
export interface Job {
	readonly id: JobId;
	/** What the agent asked to run. */
	readonly command: string;
	readonly cwd: string;
	/** The conversation that started it, and is told about it. */
	readonly session: string;
	/** The computer, as several may share a home directory. */
	readonly host: string;
	/** The process group; its number is not used again before all of the group is gone. */
	readonly group: number;
	/** In milliseconds. */
	readonly startedAt: number;
	/** Whether the agent has been told that it runs. */
	readonly background: boolean;
	/** The Pi it stops with. A detached job has none. */
	readonly owner?: ProcessIdentity;
	/** A detached job has none, as nobody may be there to enforce them. */
	readonly limits?: { readonly timeoutSeconds: number; readonly maxLogBytes: number };
	/** Unset until the small model answers, see `describe.ts`. */
	readonly description?: string;
	/** Set once its shell has exited. `exitCode` is 128 + n when signal n killed it. */
	readonly shell?: { readonly exitCode: number; readonly at: number; readonly leftRunning: boolean };
	/** The limit it is being killed for. */
	readonly exceeded?: Exceeded;
	readonly stopping?: { readonly by: StoppedBy; readonly at: number };
	/** Set once all of its processes are gone. `at` is unset when nobody saw it. */
	readonly ended?: { readonly at?: number };
}

/** `pi` stops its jobs when it quits, or those of one that was killed. */
export type StoppedBy = "agent" | "user" | "pi";

export interface Observation {
	now: number;
	/** Whether any process is left in the group. */
	alive: boolean;
	logBytes: number;
}

/** What `job` is after `seen`, the same object if nothing changed, and whether to kill it. */
export function step(job: Job, seen: Observation): { job: Job; kill: boolean } {
	if (job.ended) return { job, kill: false };
	if (!seen.alive) return { job: { ...job, ended: { at: seen.now } }, kill: false };

	if (job.stopping) return { job, kill: seen.now - job.stopping.at >= STOP_GRACE_MS };
	const exceeded = job.exceeded ?? exceededLimit(job, seen);
	if (exceeded) return { job: job.exceeded ? job : { ...job, exceeded }, kill: true };

	const { shell } = job;
	if (shell && !shell.leftRunning && seen.now - shell.at >= LEFTOVER_GRACE_MS)
		return { job: { ...job, shell: { ...shell, leftRunning: true } }, kill: false };
	return { job, kill: false };
}

function exceededLimit({ limits, startedAt }: Job, seen: Observation): Exceeded | undefined {
	if (!limits) return undefined;
	const { timeoutSeconds, maxLogBytes } = limits;
	if (seen.now - startedAt >= timeoutSeconds * 1000) return { kind: "timeout", timeoutSeconds };
	if (seen.logBytes > maxLogBytes) return { kind: "output", maxBytes: maxLogBytes };
	return undefined;
}

export type JobState =
	| { status: "running" }
	/** Its shell has exited, what that started has not. */
	| { status: "left running"; exitCode: number }
	| { status: "success"; endedAt?: number }
	| { status: "error"; endedAt?: number; reason: { kind: "exit"; exitCode: number } | Exceeded }
	| { status: "stopped"; endedAt?: number; by: StoppedBy }
	/**
	 * How it ended is unknown: only a process's parent learns that, which is gone
	 * for what a shell left running and after Pi has quit.
	 */
	| { status: "ended"; endedAt?: number };

export function stateOf({ ended, exceeded, shell, stopping }: Job): JobState {
	if (!ended) return shell?.leftRunning ? { status: "left running", exitCode: shell.exitCode } : { status: "running" };
	const end = ended.at === undefined ? {} : { endedAt: ended.at };
	if (stopping) return { status: "stopped", ...end, by: stopping.by };
	if (exceeded) return { status: "error", ...end, reason: exceeded };
	if (!shell || shell.leftRunning) return { status: "ended", ...end };
	if (shell.exitCode === 0) return { status: "success", ...end };
	return { status: "error", ...end, reason: { kind: "exit", exitCode: shell.exitCode } };
}

/** A job as tools, messages and the TUI show it. */
export interface JobSummary {
	id: JobId;
	startedAt: number;
	/** The shortened command until there is a description. */
	description: string;
	state: JobState;
	/** Unset when it is unknown when the job ended. */
	elapsedMs?: number;
	logPath: string;
	detached: boolean;
}

export function summarize(job: Job, logPath: string, now = Date.now()): JobSummary {
	const end = job.ended ? job.ended.at : now;
	return {
		id: job.id,
		startedAt: job.startedAt,
		description: job.description ?? shortCommand(job.command),
		state: stateOf(job),
		...(end === undefined ? {} : { elapsedMs: Math.max(0, end - job.startedAt) }),
		logPath,
		detached: job.owner === undefined,
	};
}

export function shortCommand(command: string): string {
	const text = command.replaceAll(/\s+/g, " ").trim();
	return text.length > SHORT_COMMAND_LENGTH ? `${text.slice(0, SHORT_COMMAND_LENGTH - 1)}…` : text;
}

/** `38s`, `4m 12s`, `1h 3m`. */
export function formatDuration(ms: number): string {
	const seconds = Math.floor(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function formatMegabytes(bytes: number): string {
	return `${Math.round(bytes / 1_000_000)} MB`;
}

/** The status column of the TUI and `job_list`. */
export function formatState(state: JobState): string {
	if (state.status !== "error") return state.status;
	switch (state.reason.kind) {
		case "exit":
			return `error (${state.reason.exitCode})`;
		case "timeout":
			return "timed out";
		case "output":
			return "too much output";
	}
}

/** One line per job, as `job_list` and `/job` show them. */
export function formatSummary(job: JobSummary): string {
	const elapsed = job.elapsedMs === undefined ? "" : `, ${formatDuration(job.elapsedMs)}`;
	const detached = job.detached ? ", detached" : "";
	return `Job ${job.id} "${job.description}": ${formatState(job.state)}${elapsed}${detached}. Log: ${job.logPath}`;
}

/** How a job is doing, or how it ended, as a sentence. */
export function formatOutcome(job: JobSummary): string {
	const name = `Job ${job.id} "${job.description}"`;
	const after = job.elapsedMs === undefined ? "" : ` after ${formatDuration(job.elapsedMs)}`;
	const { state } = job;
	switch (state.status) {
		case "running":
			return `${name} is running${job.elapsedMs === undefined ? "" : `, ${formatDuration(job.elapsedMs)} so far`}.`;
		case "left running":
			return `The shell of job ${job.id} "${job.description}" exited with code ${state.exitCode}, but processes it started are still running.`;
		case "success":
			return `${name} succeeded${after}.`;
		case "error":
			switch (state.reason.kind) {
				case "exit":
					return `${name} failed: exit code ${state.reason.exitCode}${after}.`;
				case "timeout":
					return `${name} was killed when its ${state.reason.timeoutSeconds}-second timeout ran out.`;
				case "output":
					return `${name} was killed${after}: it wrote more than ${formatMegabytes(state.reason.maxBytes)}.`;
			}
		case "stopped":
			return state.by === "pi"
				? `${name} was stopped because Pi quit.`
				: `${name} was stopped by the ${state.by}${after}.`;
		case "ended":
			return `${name} has ended${after}; its exit code is unknown.`;
	}
}

/**
 * Command output as text for the agent and the TUI: without terminal escapes
 * and control characters, and with a redrawn line (`\r`) in its last form.
 */
export function cleanOutput(output: string): string {
	return stripVTControlCharacters(output)
		.replaceAll("\r\n", "\n")
		.split("\n")
		.map(line => line.split("\r").findLast(part => part !== "") ?? "")
		.join("\n")
		.replaceAll(/(?![\t\n])\p{Cc}|[\uFFF9-\uFFFB]/gu, "");
}
