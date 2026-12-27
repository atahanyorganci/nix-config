import { visibleWidth } from "@earendil-works/pi-tui";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerJobs } from "../src/jobs.ts";
import { parseDescription } from "../src/lib/jobs/describe.ts";
import { cleanOutput, formatDuration, formatOutcome, shortCommand } from "../src/lib/jobs/job.ts";
import { readLog } from "../src/lib/jobs/log.ts";
import { parseJobCommand, renderJobs, visibleJobs } from "../src/tui/jobs.ts";
import type { JobOptions } from "../src/jobs.ts";
import type { JobSummary } from "../src/lib/jobs/job.ts";

type Handler = (event: any, ctx: any) => unknown;
type Result = { content: { text: string }[]; details: any; structuredContent?: any; isError?: boolean };

const WAIT_MS = 300;

let directory: string;
let sessions: Session[];

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "pi-jobs-test-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", join(directory, "agent"));
	// For the logs, so that they go with it.
	vi.stubEnv("TMPDIR", directory);
	sessions = [];
});

afterEach(async () => {
	for (const session of sessions) await session.shutdown("quit");
	vi.unstubAllEnvs();
	await rm(directory, { recursive: true, force: true });
});

/** The extension's job feature in a stand-in for Pi. */
class Session {
	readonly tools = new Map<string, { execute: (...args: any[]) => Promise<Result> }>();
	readonly messages: { message: any; options: any }[] = [];
	readonly notices: { text: string; type: string }[] = [];
	readonly complete = vi.fn(async () => ({ stopReason: "stop", content: [{ type: "text", text: "Wait a moment." }] }));
	readonly setWidget = vi.fn();
	readonly #handlers = new Map<string, Handler[]>();
	#command: ((args: string, ctx: any) => Promise<void>) | undefined;
	readonly ctx: any;
	/** What `ctx.isIdle()` answers. */
	idle = true;
	#calls = 0;

	/** The conversation; `name` stands for its session. */
	readonly entries: any[] = [];

	constructor(mode = "tui", name = `session-${sessions.length}`, options: JobOptions = {}) {
		this.ctx = {
			cwd: directory,
			mode,
			isIdle: () => this.idle,
			hasUI: mode === "tui",
			isProjectTrusted: () => false,
			model: undefined,
			modelRegistry: { find: () => ({}), streamSimple: () => ({ result: this.complete }) },
			sessionManager: {
				getEntries: () => this.entries,
				getBranch: () => this.entries,
				getSessionId: () => name,
				getSessionFile: () => undefined,
			},
			ui: {
				setWidget: this.setWidget,
				notify: (text: string, type: string) => this.notices.push({ text, type }),
			},
		};
		registerJobs(
			{
				registerTool: (tool: any) => this.tools.set(tool.name, tool),
				registerMessageRenderer: vi.fn(),
				registerCommand: (_name: string, command: any) => (this.#command = command.handler),
				on: (name: string, handler: Handler) =>
					this.#handlers.set(name, [...(this.#handlers.get(name) ?? []), handler]),
				sendMessage: (message: any, options: any) => {
					this.messages.push({ message, options });
					this.entries.push({ type: "custom_message", ...message });
				},
			} as never,
			{ waitMs: WAIT_MS, ...options },
		);
		sessions.push(this);
	}

	async emit(name: string, event: object = {}): Promise<any> {
		let result: unknown;
		for (const handler of this.#handlers.get(name) ?? []) result = await handler(event, this.ctx);
		this.entries.push(...((result as { entries?: unknown[] } | undefined)?.entries ?? []));
		return result;
	}

	static async start(mode?: string, name?: string, options?: JobOptions): Promise<Session> {
		const session = new Session(mode, name, options);
		await session.emit("session_start", { reason: "startup" });
		return session;
	}

	/** The same conversation, opened again. */
	async reopen(reason: string): Promise<Session> {
		const session = new Session(this.ctx.mode, this.ctx.sessionManager.getSessionId());
		session.entries.push(...this.entries);
		await session.emit("session_start", { reason });
		return session;
	}

	async shutdown(reason: string): Promise<void> {
		await this.emit("session_shutdown", { reason });
	}

	bash(command: string, timeout = 30, options: { signal?: AbortSignal; parent?: string } = {}): Promise<Result> {
		return this.call("bash", { command, timeout }, options);
	}

	async call(name: string, params: object, { signal, parent }: { signal?: AbortSignal; parent?: string } = {}) {
		const toolCallId = `call-${++this.#calls}`;
		await this.emit("tool_call", { toolName: name, toolCallId, ...(parent ? { parentToolCallId: parent } : {}) });
		const result = await this.tools.get(name)!.execute(toolCallId, params, signal, undefined, this.ctx);
		const message = { role: "toolResult", toolName: name, details: result.details };
		// Nested calls are not recorded.
		if (!parent) this.entries.push({ type: "message", message });
		return result;
	}

	async job(args: string): Promise<string> {
		await this.#command!(args, this.ctx);
		return this.notices.at(-1)!.text;
	}
}

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

const until = async (condition: () => boolean, withinMs = 5_000) => {
	const deadline = Date.now() + withinMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error("timed out waiting");
		await sleep(20);
	}
};

/** A dead process stays visible until its new parent has reaped it. */
const gone = async (pid: number) => await until(() => !alive(pid), 500);

const text = (result: Result) => result.content[0]!.text;
const idOf = (result: Result): string => result.details.job.id;
const jobsDirectory = () => join(directory, "agent", "jobs");

describe("bash", () => {
	it("returns a command that ends in time as Pi does", async () => {
		const session = await Session.start();
		const result = await session.bash("echo out; echo err >&2; exit 0");
		expect(text(result)).toBe("out\nerr\n");
		expect(result.details).toEqual({ kind: "finished" });
		expect(result.structuredContent).toMatchObject({ exit_code: 0, output: "out\nerr\n" });
		expect(session.complete).not.toHaveBeenCalled();
	});

	it("reports a failing command", async () => {
		const session = await Session.start();
		const result = await session.bash("echo no; exit 3");
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("Command exited with code 3");
	});

	it("does not take what ends along with the shell for left running", async () => {
		const session = await Session.start();
		const result = await session.bash("(sleep 0.03; echo late) & echo early");
		expect(result.content.map(part => part.text)).toEqual(["early\nlate\n"]);
		expect((await session.call("job_list", {})).details.jobs).toEqual([]);
	});

	it("kills a command at its timeout while waiting", async () => {
		const session = await Session.start();
		await expect(session.bash("echo begun; sleep 9", 0.1)).rejects.toThrow(/begun[^]*timed out after 0.1 seconds/);
	});

	it("kills a command and its children when aborted", async () => {
		const session = await Session.start();
		const controller = new AbortController();
		const call = session.bash("sleep 9 & echo $! > pid; wait", 30, { signal: controller.signal });
		await sleep(150);
		controller.abort();
		await expect(call).rejects.toThrow("Command aborted");
		const pid = Number(await readFile(join(directory, "pid"), "utf8"));
		await until(() => !alive(pid));
	});

	it("leaves nothing behind for a command that ended in time", async () => {
		const session = await Session.start();
		await session.bash("echo short; exit 1");
		expect(await readdir(jobsDirectory())).toEqual([]);
	});

	it("shows the output while the command runs", async () => {
		const session = await Session.start();
		const updates: string[] = [];
		await session.tools
			.get("bash")!
			.execute(
				"call",
				{ command: "echo first; sleep 0.25; echo second" },
				undefined,
				(partial: Result) => updates.push(partial.content.map(part => part.text).join("")),
				session.ctx,
			);
		expect(updates).toContain("first");
	});

	it("waits for the result when a codemode script calls it", async () => {
		const session = await Session.start();
		const result = await session.bash(`sleep ${(WAIT_MS * 2) / 1000}; echo done`, 30, { parent: "script" });
		expect(result.structuredContent).toMatchObject({ exit_code: 0, output: "done\n" });
		expect((await session.call("job_list", {})).details.jobs).toEqual([]);
	});
});

describe("bash, when something goes wrong", () => {
	it("goes on after the jobs' directory was removed", async () => {
		const session = await Session.start();
		await session.bash("sleep 5");
		await rm(jobsDirectory(), { recursive: true });
		expect(text(await session.bash("echo still here"))).toBe("still here\n");
	});

	it("names a working directory that does not exist", async () => {
		const session = await Session.start();
		session.ctx.cwd = join(directory, "nowhere");
		await expect(session.bash("true")).rejects.toThrow(`Working directory does not exist: ${session.ctx.cwd}`);
		expect(existsSync(jobsDirectory())).toBe(false);
	});

	it("kills a command that writes too much, showing the end of it", async () => {
		const session = await Session.start("tui", "session", { maxLogBytes: 1_000_000, waitMs: 5_000 });
		await expect(session.bash("yes flood")).rejects.toThrow(/flood\n\nCommand killed: it wrote more than 1 MB/);
		expect(await readdir(jobsDirectory())).toEqual([]);
	});

	it("kills what the shell left running when aborted before it returned", async () => {
		const session = await Session.start();
		const controller = new AbortController();
		const aborted = expect(session.bash("sleep 9 & echo $! > pid", 30, { signal: controller.signal })).rejects.toThrow(
			"Command aborted",
		);
		// Within the time that what a shell started has to end with it.
		await until(() => existsSync(join(directory, "pid")));
		await sleep(20);
		controller.abort();
		await aborted;
		await gone(Number(await readFile(join(directory, "pid"), "utf8")));
	});

	it("leaves no second copy of a job's output", async () => {
		const session = await Session.start();
		const { job } = (await session.bash("seq 50000; sleep 9")).details;
		expect((await stat(job.logPath)).size).toBeGreaterThan(200_000);
		expect((await readdir(directory)).filter(name => name.startsWith("pi-bash-"))).toEqual([]);
	});
});

describe("background jobs", () => {
	it("hands a slow command over without restarting it, and reports how it ended", async () => {
		const session = await Session.start();
		const result = await session.bash("echo start >> runs; echo early; sleep 0.6; echo late; exit 4");
		expect(text(result)).toMatch(
			/^early\n\n\[It continues in the background[^]*Job \w{3} "[^"]+" is running[^]*do not poll or sleep/,
		);
		expect(result.details).toMatchObject({ kind: "backgrounded", job: { state: { status: "running" } } });
		expect(result.isError).toBeUndefined();

		await until(() => session.messages.length > 0);
		const { message, options } = session.messages[0]!;
		expect(message.content).toMatch(
			/^Job \w{3} "Wait a moment" failed: exit code 4 after \d+s\.\nearly\nlate\nLog: \//,
		);
		expect(options).toEqual({ triggerTurn: true });
		expect(await readFile(join(directory, "runs"), "utf8")).toBe("start\n");
	});

	it("keeps the shortened command when no description comes", async () => {
		const session = await Session.start();
		session.complete.mockRejectedValue(new Error("offline"));
		await session.bash("sleep  5");
		await sleep(20);
		expect((await session.call("job_list", {})).details.jobs[0].description).toBe("sleep 5");
	});

	it("reports jobs that end together in one message", async () => {
		const session = await Session.start();
		await Promise.all([session.bash("sleep 0.5; echo one"), session.bash("sleep 0.6; echo two")]);
		await until(() => session.messages.length > 0);
		await sleep(1_200);
		expect(session.messages).toHaveLength(1);
		expect(session.messages[0]!.message.details.jobs).toHaveLength(2);
	});

	it("enforces the timeout in the background, for children too", async () => {
		const session = await Session.start();
		await session.bash("sleep 9 & echo $! > pid; wait", 0.7);
		await until(() => session.messages.length > 0);
		expect(session.messages[0]!.message.content).toContain("killed when its 0.7-second timeout ran out");
		expect(alive(Number(await readFile(join(directory, "pid"), "utf8")))).toBe(false);
	});

	it("are killed for writing too much", async () => {
		const session = await Session.start("tui", "session", { maxLogBytes: 1_000_000 });
		await session.bash("sleep 0.5; yes flood");
		await until(() => session.messages.length > 0);
		expect(session.messages[0]!.message.content).toMatch(/was killed after \d+s: it wrote more than 1 MB\.\nflood\n/);
	});

	it("are reported although their log is gone", async () => {
		const rejected = vi.fn();
		process.on("unhandledRejection", rejected);
		try {
			const session = await Session.start();
			const { job } = (await session.bash("sleep 0.6")).details;
			await rm(job.logPath);
			expect(text(await session.call("job_read", { id: job.id }))).toMatch(/^\(the log is gone\)/);
			await until(() => session.messages.length > 0);
			expect(session.messages[0]!.message.content).toMatch(/^Job \w{3} .* succeeded.*\n\(the log is gone\)/);
			await sleep(20);
			expect(rejected).not.toHaveBeenCalled();
		} finally {
			process.off("unhandledRejection", rejected);
		}
	});

	it("keep their command from the model when asked to", async () => {
		vi.stubEnv("PI_JOB_DESCRIPTIONS", "0");
		const session = await Session.start();
		await session.bash("sleep 5");
		expect(session.complete).not.toHaveBeenCalled();
	});

	it("is not stopped by aborting a later turn", async () => {
		const session = await Session.start();
		const controller = new AbortController();
		await session.bash("sleep 5", 30, { signal: controller.signal });
		controller.abort();
		await sleep(100);
		expect((await session.call("job_list", {})).details.jobs[0].state.status).toBe("running");
	});
});

describe("what a command leaves running", () => {
	const server = "(echo up; sleep 9; echo unreachable) & echo $! > pid; echo started";
	const pid = async () => Number(await readFile(join(directory, "pid"), "utf8"));

	it("goes on as a job, while bash returns at once with its result", async () => {
		const session = await Session.start();
		const started = Date.now();
		const result = await session.bash(server);
		expect(Date.now() - started).toBeLessThan(WAIT_MS);
		expect(result.structuredContent).toMatchObject({ exit_code: 0 });
		expect(text(result)).toMatch(/started/);
		expect(result.content[1]!.text).toMatch(
			/^\[Processes it started are still running, as job \w{3}\. Log: .*\/log\]$/,
		);
		expect(result.details).toMatchObject({ kind: "finished", job: { state: { status: "left running", exitCode: 0 } } });
		const id = idOf(result);
		expect(text(await session.call("job_read", { id }))).toMatch(/up[^]*exited with code 0, but processes it started/);

		expect(text(await session.call("job_stop", { id }))).toContain("was stopped by the agent");
		await gone(await pid());
	});

	it("keeps the command's failure", async () => {
		const session = await Session.start();
		const result = await session.bash("sleep 9 & exit 2");
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("Command exited with code 2");
		expect(result.details.job.state).toEqual({ status: "left running", exitCode: 2 });
	});

	it("dies with Pi", async () => {
		const session = await Session.start();
		await session.bash(server);
		expect(alive(await pid())).toBe(true);
		await session.shutdown("quit");
		await gone(await pid());
	});

	it("is held to the command's timeout", async () => {
		const session = await Session.start();
		await session.bash(server, 0.8);
		await until(() => session.messages.length > 0);
		expect(session.messages[0]!.message.content).toContain("killed when its 0.8-second timeout ran out");
		await gone(await pid());
	});

	it("is reported when it ends, without an exit code", async () => {
		const session = await Session.start();
		await session.bash("(sleep 0.4; echo crashed; exit 1) & echo started");
		await until(() => session.messages.length > 0);
		const { message, options } = session.messages[0]!;
		expect(message.content).toMatch(/has ended after \d+s; its exit code is unknown\.\nstarted\ncrashed\n/);
		expect(options.triggerTurn).toBe(true);
	});

	it("stays the same job when the shell exits in the background, which is reported", async () => {
		const session = await Session.start();
		const id = idOf(await session.bash("sleep 9 & echo $! > pid; sleep 0.5; echo ready"));
		await until(() => session.messages.length > 0);
		const { content } = session.messages[0]!.message;
		expect(content).toMatch(
			/^The shell of job \w{3} "Wait a moment" exited with code 0, but processes it started[^]*ready\n/,
		);
		const { jobs } = (await session.call("job_list", {})).details;
		expect(jobs.map((job: JobSummary) => [job.id, job.state.status])).toEqual([[id, "left running"]]);

		await session.job(`stop ${id}`);
		await gone(await pid());
		await until(() => session.messages.length > 1);
		expect(session.messages[1]!.message.content).toContain("was stopped by the user");
	});

	it("can be detached although its shell is gone", async () => {
		const before = await Session.start();
		const id = idOf(await before.bash(server));
		await before.job(`detach ${id}`);
		await before.shutdown("quit");
		expect(alive(await pid())).toBe(true);

		const after = await Session.start();
		expect(await after.job("")).toMatch(new RegExp(`^Job ${id} .*: left running, .*, detached\\.`));
		await after.job(`stop ${id}`);
		await gone(await pid());
	});

	it("outlives the timeout of a detached job", async () => {
		const session = await Session.start();
		const id = idOf(await session.bash("sleep 9 & echo $! > pid; sleep 1.2", 0.8));
		await session.job(`detach ${id}`);
		await until(() => session.messages.length > 0);
		expect(session.messages[0]!.message.content).toContain("are still running");
		await sleep(700);
		expect(alive(await pid())).toBe(true);
		await session.job(`stop ${id}`);
		await gone(await pid());
	});

	it("is found by a later session when it started after the job was detached", async () => {
		const before = await Session.start();
		const id = idOf(await before.bash("sleep 0.6; sleep 9 & echo $! > pid"));
		await before.job(`detach ${id}`);
		await before.shutdown("quit");
		// By now nobody is left who was there when it was detached.
		await until(() => existsSync(join(directory, "pid")));
		await sleep(200);

		const after = await Session.start();
		expect(await after.job("")).toMatch(/^Job .*running, .*, detached\./);
		await after.job(`stop ${id}`);
		await gone(await pid());
	});

	it("does not keep print mode waiting, where a server would never end", async () => {
		const session = await Session.start("print");
		await session.bash(server);
		expect(await session.emit("agent_before_settle", { entries: [] })).toBeUndefined();
	});

	it("is reported for a codemode script's command, whose result does not say it", async () => {
		const session = await Session.start();
		const result = await session.bash(server, 30, { parent: "script" });
		expect(result.structuredContent).toMatchObject({ exit_code: 0 });
		const reported = await session.emit("turn_end", { entries: [], continue: false, outcome: "completed" });
		expect(reported.entries[0].content).toContain("processes it started are still running");
	});
});

describe("telling the agent", () => {
	const event = (outcome = "completed") => ({ entries: [], continue: false, outcome });

	it("waits while Pi is busy without running a turn, as when it compacts", async () => {
		const session = await Session.start();
		await session.bash("sleep 0.4");
		session.idle = false;
		await sleep(2_000);
		expect(session.messages).toEqual([]);
		session.idle = true;
		await until(() => session.messages.length > 0);
	});

	it("happens at the end of a turn while the agent runs, and once", async () => {
		const session = await Session.start();
		session.idle = false;
		await session.bash("sleep 0.4; echo built");
		await sleep(300);
		expect(await session.emit("turn_end", event("error"))).toBeUndefined();
		const result = await session.emit("turn_end", event());
		expect(result.continue).toBe(true);
		expect(result.entries[0].content).toContain("built");
		expect(await session.emit("agent_before_settle", event())).toBeUndefined();
		session.idle = true;
		await sleep(1_200);
		expect(session.messages).toEqual([]);
	});

	it("happens again when the message got lost", async () => {
		const session = await Session.start();
		session.idle = false;
		await session.bash("sleep 0.4; echo built");
		await sleep(300);
		await session.emit("turn_end", event());
		// Pi drops what a handler returns when another one's entries are invalid.
		session.entries.pop();
		const result = await session.emit("agent_before_settle", event());
		expect(result.entries[0].content).toContain("built");
	});

	it("is not needed for what the agent has read itself", async () => {
		const session = await Session.start();
		const id = idOf(await session.bash("sleep 0.4"));
		await sleep(300);
		await session.call("job_read", { id });
		await sleep(1_200);
		expect(session.messages).toEqual([]);
	});

	it("does not start the agent again after the user stopped it", async () => {
		const session = await Session.start();
		await session.emit("agent_start");
		session.idle = false;
		await session.bash("sleep 0.4");
		await sleep(300);
		session.idle = true;
		await session.emit("agent_settled");
		expect(session.messages.map(({ options }) => options)).toEqual([{ triggerTurn: false }]);
	});
});

describe("job tools", () => {
	it("reads the tail, then only what is new", async () => {
		const session = await Session.start();
		const id = idOf(await session.bash("echo a; echo b; while [ ! -e go ]; do sleep 0.05; done; echo c; sleep 5"));
		expect(text(await session.call("job_read", { id, lines: 1 }))).toMatch(/^\[Earlier output left out\.\]\nb\n/);
		expect(text(await session.call("job_read", { id, mode: "new" }))).toMatch(/^\(no new output\)/);
		await writeFile(join(directory, "go"), "");
		await sleep(200);
		expect(text(await session.call("job_read", { id, mode: "new" }))).toMatch(/^c\n\nJob \w{3} .* is running/);
		expect(text(await session.call("job_read", { id }))).toMatch(/^a\nb\nc\n/);
	});

	it("stops a job with children that ignore SIGTERM, without a message", async () => {
		const session = await Session.start();
		const id = idOf(await session.bash(`sh -c 'trap "" TERM; echo $$ > pid; while :; do sleep 0.1; done' & wait`));
		const pid = Number(await readFile(join(directory, "pid"), "utf8"));
		expect(alive(pid)).toBe(true);
		expect(text(await session.call("job_stop", { id }))).toContain("was stopped by the agent");
		await gone(pid);
		await sleep(1_200);
		expect(session.messages).toEqual([]);
		await expect(session.call("job_stop", { id })).rejects.toThrow(`Job ${id} is not running (stopped).`);
	});

	it("names the jobs there are when asked for another", async () => {
		const session = await Session.start();
		await expect(session.call("job_read", { id: "abc" })).rejects.toThrow("There is no job abc. There are no jobs.");
		const id = idOf(await session.bash("sleep 5"));
		await expect(session.call("job_stop", { id: "a1c" })).rejects.toThrow(`There is no job a1c. Jobs: ${id}.`);
	});
});

describe("/job", () => {
	it("lists, shows and stops jobs", async () => {
		const session = await Session.start();
		expect(await session.job("")).toBe("There are no background jobs.");
		const id = idOf(await session.bash("echo hello; sleep 9"));
		expect(await session.job("")).toMatch(/^Job \w{3} .*: running, \d+s\. Log: /);
		expect(await session.job(id)).toMatch(/^hello\n\nJob /);
		expect(await session.job(`stop ${id}`)).toContain("was stopped by the user");
		expect(await session.job("nonsense")).toMatch(/^Usage/);

		// Told, but no reason to start a turn.
		await until(() => session.messages.length > 0);
		expect(session.messages[0]!.options.triggerTurn).toBe(false);
	});

	it("does not count as the agent reading the output", async () => {
		const session = await Session.start();
		const id = idOf(await session.bash("sleep 0.5; echo later; sleep 9"));
		await sleep(400);
		await session.job(id);
		expect(text(await session.call("job_read", { id, mode: "new" }))).toMatch(/^later\n/);
	});
});

describe("lifetime", () => {
	const startServer = async (session: Session) => {
		await session.bash("echo $$ > pid; echo up; sleep 9; echo unreachable");
		return Number(await readFile(join(directory, "pid"), "utf8"));
	};

	it.each(["quit", "new", "resume", "fork"])("stops jobs on %s", async reason => {
		const session = await Session.start();
		const pid = await startServer(session);
		await session.shutdown(reason);
		await gone(pid);
	});

	it("goes on with the jobs after a reload, with what ended meanwhile", async () => {
		const before = await Session.start();
		const pid = await startServer(before);
		await before.bash("sleep 0.5; echo quick; exit 3");
		await before.shutdown("reload");
		await sleep(400);
		expect(alive(pid)).toBe(true);

		const after = await before.reopen("reload");
		const jobs: JobSummary[] = (await after.call("job_list", {})).details.jobs;
		expect(jobs.map(job => job.state.status)).toEqual(["running", "error"]);
		await until(() => after.messages.length > 0);
		expect(after.messages[0]!.message.content).toMatch(/exit code 3[^]*quick/);
		expect(after.messages[0]!.options.triggerTurn).toBe(true);
		expect(before.messages).toEqual([]);
		// Still this Pi's to stop.
		await after.shutdown("quit");
		await gone(pid);
	});

	it("learns after a reload how a job ended that it did not start", async () => {
		const before = await Session.start();
		await before.bash("sleep 0.9; exit 3");
		await before.shutdown("reload");
		const after = await before.reopen("reload");
		expect(await after.job("")).toContain(": running");
		await until(() => after.messages.length > 0);
		expect(after.messages[0]!.message.content).toContain("failed: exit code 3");
	});

	it("tells a resumed conversation that quitting stopped its jobs, without a turn", async () => {
		const before = await Session.start();
		await startServer(before);
		await before.shutdown("quit");
		const after = await before.reopen("resume");
		await until(() => after.messages.length > 0);
		expect(after.messages[0]!.message.content).toMatch(/was stopped because Pi quit\.\nup\n/);
		expect(after.messages[0]!.options.triggerTurn).toBe(false);
		// It has been told now.
		const again = await after.reopen("resume");
		await sleep(1_200);
		expect(again.messages).toEqual([]);
	});

	it("keeps a detached job after Pi quits, for a later session to stop", async () => {
		const before = await Session.start();
		const pid = await startServer(before);
		const id = idOf(before.entries[0].message);
		expect(await before.job(`detach ${id}`)).toContain("keeps running after Pi quits");
		expect(await before.job(`detach ${id}`)).toBe(`Job ${id} is already detached.`);
		await before.shutdown("quit");
		expect(alive(pid)).toBe(true);

		const after = await Session.start();
		expect(await after.job("")).toMatch(/^Job \w{3} .*: running, .*, detached\./);
		expect(await after.job(id)).toMatch(/^up\n/);
		expect(after.setWidget).not.toHaveBeenCalled();
		expect(await after.job(`stop ${id}`)).toContain("was stopped by the user");
		await gone(pid);
		expect(await (await Session.start()).job("")).toBe("There are no background jobs.");
	});

	it("frees a detached job of its timeout", async () => {
		const session = await Session.start();
		const id = idOf(await session.bash("sleep 1.2; echo survived", 0.8));
		await session.job(`detach ${id}`);
		await until(() => session.messages.length > 0);
		expect(session.messages[0]!.message.content).toMatch(/succeeded[^]*survived/);
		expect(await (await Session.start()).job("")).toBe("There are no background jobs.");
	});

	it("knows how a detached job ended while the same Pi was in another conversation", async () => {
		const before = await Session.start();
		const id = idOf(await before.bash("sleep 0.6; exit 5"));
		await before.job(`detach ${id}`);
		await before.shutdown("new");
		await sleep(600);
		const after = await before.reopen("resume");
		await until(() => after.messages.length > 0);
		expect(after.messages[0]!.message.content).toContain("failed: exit code 5");
		// Which is no news by now.
		expect(after.messages[0]!.options.triggerTurn).toBe(false);
	});

	/** Rewrite a job as if a Pi with this pid had started it. */
	const giveTo = async (id: string, owner: object) => {
		const file = join(jobsDirectory(), id, "job.json");
		await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), owner }));
	};

	/** Have another process start a job and die, returning the job's process group. */
	const startInDyingPi = async (session: string, how: "exit" | "kill") => {
		const pi = spawn(process.execPath, [join(import.meta.dirname, "helpers/dying-pi.ts"), session, how], {
			cwd: directory,
			stdio: ["ignore", "pipe", "inherit"],
		});
		let output = "";
		for await (const chunk of pi.stdout) output += String(chunk);
		return Number(output);
	};

	it("stops jobs when Pi exits without shutting its session down", async () => {
		const group = await startInDyingPi("session", "exit");
		expect(group).toBeGreaterThan(1);
		await gone(-group);
	});

	it("stops what a Pi that was killed left behind", async () => {
		const group = await startInDyingPi("session", "kill");
		expect(alive(-group)).toBe(true);
		// Whichever conversation is opened next.
		await Session.start("tui", "another");
		await gone(-group);
		const session = await Session.start("tui", "session");
		await until(() => session.messages.length > 0);
		expect(session.messages[0]!.message.content).toContain("was stopped because Pi quit");
		expect(session.messages[0]!.options.triggerTurn).toBe(false);
	});

	it("leaves the jobs of another running Pi alone", async () => {
		const other = spawn("sleep", ["9"]);
		const before = await Session.start();
		const pid = await startServer(before);
		await before.shutdown("reload");
		await giveTo(idOf(before.entries[0].message), { pid: other.pid, startedAt: Date.now() });
		const after = await before.reopen("resume");
		expect(await after.job("")).toBe("There are no background jobs.");
		expect(alive(pid)).toBe(true);

		// Nor may the output go of a command that has just ended, which that Pi is about to read.
		const id = idOf(before.entries[0].message);
		const file = join(jobsDirectory(), id, "job.json");
		const job = JSON.parse(await readFile(file, "utf8"));
		await writeFile(file, JSON.stringify({ ...job, background: false, ended: { at: Date.now() } }));
		await Session.start();
		expect(existsSync(file)).toBe(true);
		other.kill();
		process.kill(-pid);
	});

	it("waits for jobs in print mode and continues with their results", async () => {
		const session = await Session.start("print");
		await session.bash("sleep 0.8; echo result");
		const result = await session.emit("agent_before_settle", { entries: [] });
		expect(result.continue).toBe(true);
		expect(result.entries[0].content).toContain("result");
		expect(await session.emit("agent_before_settle", { entries: [] })).toBeUndefined();
		await sleep(1_100);
		expect(session.messages).toEqual([]);
	});
});

describe("logs", () => {
	const write = async (content: string | Buffer) => {
		const path = join(directory, "log");
		await writeFile(path, content);
		return path;
	};

	it("leaves a character that is not complete yet for the next read", async () => {
		const bytes = Buffer.from("ok ı");
		const path = await write(bytes.subarray(0, -1));
		const first = await readLog(path, 10);
		expect(first.text).toBe("ok");
		await write(bytes);
		expect((await readLog(path, 10, first.end)).text).toBe("ı");
	});

	it("bounds what it returns for a huge log", async () => {
		const path = await write("0123456789\n".repeat(200_000));
		const { text, truncated } = await readLog(path, 5_000);
		expect(text.split("\n")).toHaveLength(2_000);
		expect(truncated).toBe(true);
	});

	it("drops escapes and keeps a redrawn line's last form", () => {
		expect(cleanOutput("\u001B[32mok\u001B[0m\r\n10%\r50%\r100%\nbell\u0007")).toBe("ok\n100%\nbell");
	});
});

describe("wording", () => {
	it("formats durations", () => {
		expect([0, 38_900, 252_000, 3_780_000].map(formatDuration)).toEqual(["0s", "38s", "4m 12s", "1h 3m"]);
	});

	it("shortens commands", () => {
		expect(shortCommand("  nix build \\\n\t.#x ")).toBe("nix build \\ .#x");
		expect(shortCommand("x".repeat(100))).toHaveLength(60);
	});

	it("cleans up what the model replies", () => {
		expect(parseDescription('"Build mars configuration."\nIt builds…')).toBe("Build mars configuration");
		expect(parseDescription("  \n")).toBeUndefined();
	});

	it("says when an outcome is unknown", () => {
		const job: JobSummary = {
			id: "k3f",
			startedAt: 0,
			description: "Serve",
			state: { status: "ended" },
			logPath: "/l",
			detached: true,
		};
		expect(formatOutcome(job)).toBe('Job k3f "Serve" has ended; its exit code is unknown.');
	});

	it("parses /job", () => {
		expect(parseJobCommand("")).toEqual({ action: "list" });
		expect(parseJobCommand(" k3f ")).toEqual({ action: "show", id: "k3f" });
		expect(parseJobCommand("Detach K3F")).toEqual({ action: "detach", id: "k3f" });
		for (const args of ["stop", "kill k3f", "k3f a2b", "stop x"]) expect(parseJobCommand(args)).toBeUndefined();
	});
});

describe("job lines", () => {
	const theme = { fg: (_color: string, value: string) => value } as never;
	const job = (id: string, description: string, elapsedMs: number, state: JobSummary["state"]): JobSummary => ({
		id,
		startedAt: 0,
		description,
		state,
		elapsedMs,
		logPath: "/l",
		detached: false,
	});
	const jobs = [
		job("k3f", "Build mars configuration", 62_000, { status: "running" }),
		job("a2b", "Run tests", 38_000, { status: "success", endedAt: 38_000 }),
		job("c4d", "Check flake", 62_000, { status: "error", endedAt: 62_000, reason: { kind: "exit", exitCode: 1 } }),
	];

	it("aligns the columns", () => {
		expect(renderJobs(visibleJobs(jobs.slice(0, 1).concat(jobs[2]!), 62_000), 80, theme)).toEqual([
			"● k3f  Build mars configuration  1m 2s  running",
			"✗ c4d  Check flake               1m 2s  error (1)",
		]);
	});

	it("drops jobs 10 seconds after they end", () => {
		expect(visibleJobs(jobs, 47_999).map(({ id }) => id)).toEqual(["k3f", "a2b", "c4d"]);
		expect(visibleJobs(jobs, 48_000).map(({ id }) => id)).toEqual(["k3f", "c4d"]);
		expect(visibleJobs(jobs, 72_000).map(({ id }) => id)).toEqual(["k3f"]);
	});

	it("never exceeds the terminal's width", () => {
		for (const width of [10, 25, 40]) {
			for (const line of renderJobs(visibleJobs(jobs, 1_000), width, theme))
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});

	it("appear with the first job and go once none is left", async () => {
		const session = await Session.start();
		expect(session.setWidget).not.toHaveBeenCalled();
		await session.bash("sleep 5");
		expect(session.setWidget).toHaveBeenLastCalledWith("jobs", expect.any(Function));
		await session.shutdown("quit");
		expect(session.setWidget).toHaveBeenLastCalledWith("jobs", undefined);
	});
});
