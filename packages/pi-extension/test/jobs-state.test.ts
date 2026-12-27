/** How a job changes and what the agent is told, without any process. */

import { describe, expect, it } from "vitest";
import { isGroupRunning, isProcessRunning } from "../src/lib/jobs/group.ts";
import { stateOf, step, summarize } from "../src/lib/jobs/job.ts";
import { untold } from "../src/lib/jobs/told.ts";
import type { Job, Observation } from "../src/lib/jobs/job.ts";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

const job = (overrides: Partial<Job> = {}): Job => ({
	id: "k3f",
	command: "make",
	cwd: "/",
	session: "s",
	host: "h",
	group: 100,
	startedAt: 0,
	background: true,
	owner: { pid: 1, startedAt: 0 },
	limits: { timeoutSeconds: 60, maxLogBytes: 1_000 },
	...overrides,
});
const seen = (now: number, overrides: Partial<Observation> = {}) => ({ now, alive: true, logBytes: 0, ...overrides });

describe("step", () => {
	it("changes nothing while a job just runs, or once it has ended", () => {
		const running = job();
		expect(step(running, seen(59_999))).toEqual({ job: running, kill: false });
		const ended = job({ ended: { at: 5 } });
		expect(step(ended, seen(99_999)).job).toBe(ended);
	});

	it("goes by the shell's exit code when nothing is left", () => {
		const outcome = (exitCode: number) =>
			stateOf(step(job({ shell: { exitCode, at: 10, leftRunning: false } }), seen(20, { alive: false })).job);
		expect(outcome(0)).toEqual({ status: "success", endedAt: 20 });
		expect(outcome(3)).toEqual({ status: "error", endedAt: 20, reason: { kind: "exit", exitCode: 3 } });
	});

	it("gives what a shell started a moment to end with it", () => {
		const exited = job({ shell: { exitCode: 0, at: 1_000, leftRunning: false } });
		expect(stateOf(step(exited, seen(1_050)).job)).toEqual({ status: "running" });
		const left = step(exited, seen(1_100)).job;
		expect(stateOf(left)).toEqual({ status: "left running", exitCode: 0 });
		// The exit code was the shell's, not that of what ended now.
		expect(stateOf(step(left, seen(2_000, { alive: false })).job)).toEqual({ status: "ended", endedAt: 2_000 });
	});

	it("kills for a limit until nothing is left, and remembers which it was", () => {
		const late = step(job(), seen(60_000));
		expect(late.kill).toBe(true);
		expect(step(late.job, seen(60_250)).kill).toBe(true);
		const ended = step(late.job, seen(60_500, { alive: false })).job;
		expect(stateOf(ended)).toMatchObject({ status: "error", reason: { kind: "timeout", timeoutSeconds: 60 } });
		expect(step(job(), seen(1, { logBytes: 1_001 })).job.exceeded).toEqual({ kind: "output", maxBytes: 1_000 });
	});

	it("holds what a shell left running to the limits, too, but no detached job", () => {
		const shell = { exitCode: 0, at: 1, leftRunning: true };
		expect(step(job({ shell }), seen(60_000)).kill).toBe(true);
		const { owner: _, limits: __, ...detached } = job({ shell });
		expect(step(detached, seen(999_999_999, { logBytes: 1e12 }))).toEqual({ job: detached, kill: false });
	});

	it("kills a job that does not stop when asked to", () => {
		const stopping = job({ stopping: { by: "user", at: 1_000 } });
		expect(step(stopping, seen(2_999)).kill).toBe(false);
		expect(step(stopping, seen(3_000)).kill).toBe(true);
		const ended = step(stopping, seen(3_100, { alive: false })).job;
		expect(stateOf(ended)).toEqual({ status: "stopped", endedAt: 3_100, by: "user" });
	});
});

describe("untold", () => {
	const running = job();
	const left = job({ shell: { exitCode: 0, at: 1, leftRunning: true } });
	const ended = job({ shell: { exitCode: 0, at: 1, leftRunning: false }, ended: { at: 2 } });
	const result = (toolName: string, shown: Job) =>
		({ type: "message", message: { role: "toolResult", toolName, details: { job: summarize(shown, "/l") } } }) as never;
	const message = (shown: Job) =>
		({ type: "custom_message", customType: "job-update", details: { jobs: [summarize(shown, "/l")] } }) as never;
	const due = (current: Job, branch: SessionEntry[], entries = branch) =>
		untold([current], branch, () => entries).length > 0;

	it("goes by the latest stage the conversation mentions", () => {
		expect(due(running, [])).toBe(false);
		expect(due(left, [result("bash", running)])).toBe(true);
		expect(due(left, [result("bash", left)])).toBe(false);
		expect(due(ended, [result("bash", left)])).toBe(true);
		expect(due(ended, [result("bash", running), message(ended)])).toBe(false);
		expect(due(ended, [result("bash", running), result("job_read", ended)])).toBe(false);
	});

	it("concerns a job that is on no branch, but not one of another branch", () => {
		expect(due(ended, [])).toBe(true);
		expect(due(ended, [], [result("bash", running)])).toBe(false);
	});

	it("leaves out what the agent stopped itself or has never heard of", () => {
		expect(due({ ...ended, stopping: { by: "agent", at: 1 } }, [])).toBe(false);
		expect(due({ ...ended, stopping: { by: "pi", at: 1 } }, [])).toBe(true);
		expect(due({ ...ended, background: false }, [])).toBe(false);
	});

	it("does not take a job for an earlier one with its id", () => {
		expect(due({ ...ended, startedAt: 9 }, [message(ended)])).toBe(true);
	});

	it("copes with the details of Pi's own bash", () => {
		const own = { type: "message", message: { role: "toolResult", toolName: "bash", details: undefined } } as never;
		expect(due(ended, [own])).toBe(true);
	});
});

describe("recognizing processes", () => {
	const started = 1_000_000;
	const listed = (pid: number, group: number, startedAt: number) => ({ pid, group, startedAt });
	const running = (processes: ReturnType<typeof listed>[], bootedAt = 0) =>
		isGroupRunning(100, started, processes, bootedAt);

	it("knows a group by its leader", () => {
		expect(running([listed(100, 100, started)])).toBe(true);
		expect(running([listed(7, 7, started)])).toBe(false);
		// The number is only given out again once the group is gone.
		expect(running([listed(100, 100, started + 3_600_000)])).toBe(false);
		expect(running([listed(100, 100, started + 3_600_000), listed(101, 100, started + 3_600_000)])).toBe(false);
	});

	it("knows a group whose leader has exited, whoever is in it", () => {
		expect(running([listed(205, 100, started + 3_600_000)])).toBe(true);
	});

	it("knows that no group survives a reboot", () => {
		expect(running([listed(205, 100, started + 3_600_000)], started + 1)).toBe(false);
	});

	it("does not take a later process for one with its pid", () => {
		const pi = { pid: 7, startedAt: started };
		expect(isProcessRunning(pi, [listed(7, 7, started + 900)])).toBe(true);
		expect(isProcessRunning(pi, [listed(7, 7, started + 3_600_000)])).toBe(false);
		expect(isProcessRunning(pi, [])).toBe(false);
	});
});
