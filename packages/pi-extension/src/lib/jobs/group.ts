/** Process groups: starting one, signalling it, and recognizing one that Pi did not see start. */

import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import { constants, uptime } from "node:os";
import { run } from "../process.ts";
import type { ProcessIdentity } from "./job.ts";
import type { getShellConfig } from "@earendil-works/pi-coding-agent";

/**
 * How much later than recorded a process may seem to have started. Clocks get
 * adjusted, and pids do not come round again this fast.
 */
const START_TOLERANCE_MS = 60_000;

export interface GroupOptions {
	command: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
	shell: ReturnType<typeof getShellConfig>;
	logPath: string;
}

/**
 * Run a command in a group of its own, writing straight to a file. That is what
 * lets it go on without Pi. Returns the group's number.
 */
export async function startGroup(options: GroupOptions, onShellExit: (exitCode: number) => void): Promise<number> {
	const log = openSync(options.logPath, "a", 0o600);
	try {
		const child = spawn(options.shell.shell, [...options.shell.args, options.command], {
			cwd: options.cwd,
			env: options.env,
			// A session and process group of its own: signals reach its children, and
			// closing the terminal does not reach it.
			detached: true,
			stdio: ["ignore", log, log],
		});
		child.once("exit", (code, signal) => onShellExit(code ?? (signal ? 128 + constants.signals[signal] : 1)));
		child.unref();
		if (child.pid === undefined) {
			const [error] = (await once(child, "error")) as [Error];
			throw error;
		}
		return child.pid;
	} finally {
		closeSync(log);
	}
}

/** Send `signal` to a process group. Returns whether there was one. */
export function signalGroup(group: number, signal: NodeJS.Signals | 0): boolean {
	try {
		process.kill(-group, signal);
		return true;
	} catch (error) {
		// macOS answers EPERM for a group whose processes are dead but not yet reaped.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** This Pi. */
export const SELF: ProcessIdentity = { pid: process.pid, startedAt: Math.round(performance.timeOrigin) };

export interface ListedProcess extends ProcessIdentity {
	group: number;
}

/** The processes on this computer. */
export async function listProcesses(): Promise<ListedProcess[]> {
	// `lstart` is local time in the locale's words: fix both.
	const env = { ...process.env, LC_ALL: "C", TZ: "UTC" };
	const { stdout } = await run("ps", ["-A", "-o", "pid=", "-o", "pgid=", "-o", "lstart="], { env });
	return stdout.split("\n").flatMap(line => {
		const [, pid, group, start] = /^\s*(\d+)\s+(\d+)\s+(.*\S)/.exec(line) ?? [];
		return start === undefined
			? []
			: [{ pid: Number(pid), group: Number(group), startedAt: Date.parse(`${start} UTC`) }];
	});
}

/** Whether `identity` is among `processes`, and not just a later one with its pid. */
export function isProcessRunning({ pid, startedAt }: ProcessIdentity, processes: readonly ListedProcess[]): boolean {
	return processes.some(other => other.pid === pid && other.startedAt <= startedAt + START_TOLERANCE_MS);
}

/**
 * Whether `group`, whose leader started at `startedAt`, is among `processes`. The
 * kernel gives no process a pid that is the number of an existing group. So if
 * there is one with that pid, either it is the leader or the group is gone; and
 * if there is none, what is in the group is what the leader started.
 */
export function isGroupRunning(
	group: number,
	startedAt: number,
	processes: readonly ListedProcess[],
	bootedAt = Date.now() - uptime() * 1000,
): boolean {
	if (!processes.some(other => other.group === group)) return false;
	if (processes.some(({ pid }) => pid === group)) return isProcessRunning({ pid: group, startedAt }, processes);
	return startedAt > bootedAt;
}
