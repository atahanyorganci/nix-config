/**
 * The jobs of a session. While any runs, a single tick looks at each: is anyone
 * left in its group, how much has it written, has its time run out? `step`
 * decides what follows from that.
 */

import { hostname } from "node:os";
import { isGroupRunning, isProcessRunning, listProcesses, SELF, signalGroup, startGroup } from "./group.ts";
import { LEFTOVER_GRACE_MS, MAX_LOG_BYTES, stateOf, step, STOP_GRACE_MS, summarize } from "./job.ts";
import { readLog } from "./log.ts";
import { createJobDirectory, logPathOf, logSize, readJob, readJobs, removeJob, writeJob } from "./store.ts";
import type { GroupOptions, ListedProcess } from "./group.ts";
import type { Job, JobId, JobSummary, StoppedBy } from "./job.ts";
import type { LogExcerpt } from "./log.ts";

const TICK_MS = 250;
/** While `bash` waits for a command, and shows its output. */
const WAITING_TICK_MS = 100;
/** While something is about to happen: a shell has exited, or a job was told to stop. */
const URGENT_TICK_MS = LEFTOVER_GRACE_MS / 4;
/** For the kernel to clear away killed processes. */
const KILL_GRACE_MS = 1_000;

/**
 * The groups to kill when this process exits without shutting its session down,
 * for example on SIGHUP. Plain data on the process itself, as `/reload` replaces
 * this module while jobs run.
 */
const OWNED = Symbol.for("@yorganci/pi-extension/job-groups");
const shared = globalThis as { [OWNED]?: Map<JobId, number> };

function ownedGroups(): Map<JobId, number> {
	if (shared[OWNED]) return shared[OWNED];
	const groups = (shared[OWNED] = new Map());
	process.on("exit", () => {
		for (const group of groups.values()) signalGroup(group, "SIGKILL");
	});
	return groups;
}

export interface StartOptions extends Omit<GroupOptions, "logPath"> {
	/** What the agent asked to run, of which `command` may be more. */
	text: string;
	timeoutSeconds: number;
}

export class JobTable {
	/** Called when a job in the background has changed. */
	onChange: (() => void) | undefined;
	readonly #maxLogBytes: number;
	readonly #jobs = new Map<JobId, Job>();
	/** Those that could not be written, of which the disk has an old state or none. */
	readonly #unsaved = new Set<JobId>();
	/** Where `job_read` continues with mode `new`. */
	readonly #readTo = new Map<JobId, number>();
	#session = "";
	#timer: NodeJS.Timeout | undefined;
	#waiting: (() => void)[] = [];
	#closed = false;

	constructor(maxLogBytes = MAX_LOG_BYTES) {
		this.#maxLogBytes = maxLogBytes;
	}

	/**
	 * Take up the jobs of `session`, including the ones it ran before a reload, and
	 * those detached in `cwd`. Also stops what a Pi that was killed left behind.
	 */
	async open(session: string, cwd: string): Promise<void> {
		this.#session = session;
		const isSettled = (job: Job) => job.ended !== undefined && job.background;
		const jobs = readJobs();
		// Only after the jobs, or the Pi of one that has just been started would seem to be gone.
		// Without `ps`, assume that everything is as it was, and stop nothing.
		const processes = jobs.every(isSettled) ? [] : await listProcesses().catch(() => undefined);
		for (const { id } of jobs) {
			// Its Pi may have quit meanwhile, and written how the job ended.
			const job = readJob(id);
			const found = job && (isSettled(job) ? job : revisit(job, processes));
			if (!found) continue;
			if (!found.background && found.ended) removeJob(id);
			else if (found.session === session || (!job.ended && found.owner === undefined && found.cwd === cwd))
				this.#jobs.set(id, found);
		}
		this.#schedule();
	}

	/** Start a command. The agent is not told about it before `toBackground`. */
	async start({ text, timeoutSeconds, ...options }: StartOptions): Promise<Job> {
		const id = createJobDirectory();
		const startedAt = Date.now();
		try {
			const group = await startGroup({ ...options, logPath: logPathOf(id) }, exitCode =>
				this.#shellExited(id, exitCode),
			);
			const job: Job = {
				id,
				command: text,
				cwd: options.cwd,
				session: this.#session,
				host: hostname(),
				group,
				startedAt,
				background: false,
				owner: SELF,
				limits: { timeoutSeconds, maxLogBytes: this.#maxLogBytes },
			};
			ownedGroups().set(id, group);
			this.#put(job);
			this.#schedule();
			return job;
		} catch (error) {
			removeJob(id);
			throw error;
		}
	}

	/** From here on the job is the agent's to follow. */
	toBackground(id: JobId): Job {
		const job = { ...this.get(id), background: true };
		this.#put(job);
		return job;
	}

	/** Forget a job that ended before the agent was told about it. */
	discard(id: JobId): void {
		this.#jobs.delete(id);
		this.#unsaved.delete(id);
		ownedGroups().delete(id);
		removeJob(id);
	}

	/** The jobs in the background, oldest first. */
	list(): Job[] {
		return [...this.#jobs.values()].filter(job => job.background).toSorted((a, b) => a.startedAt - b.startedAt);
	}

	/** The ones this conversation started. */
	own(): Job[] {
		return this.list().filter(job => job.session === this.#session);
	}

	get(id: JobId): Job {
		const job = this.#jobs.get(id);
		if (job) return job;
		const ids = this.list().map(other => other.id);
		throw new Error(`There is no job ${id}. ${ids.length > 0 ? `Jobs: ${ids.join(", ")}.` : "There are no jobs."}`);
	}

	summary(id: JobId, now?: number): JobSummary {
		return summarize(this.get(id), logPathOf(id), now);
	}

	/** The end of a job's output, or of what was written since the agent last read it. */
	async read(id: JobId, mode: "tail" | "new", lines: number): Promise<LogExcerpt> {
		this.get(id);
		const excerpt = await this.peek(id, lines, mode === "new" ? this.#readTo.get(id) : 0);
		this.#readTo.set(id, excerpt.end);
		return excerpt;
	}

	/** The end of a job's output, without counting as read by the agent. */
	async peek(id: JobId, lines: number, from?: number): Promise<LogExcerpt> {
		this.get(id);
		return await readLog(logPathOf(id), lines, from);
	}

	describe(id: JobId, description: string): void {
		const job = this.#jobs.get(id);
		if (job) this.#put({ ...this.#latest(job), description });
	}

	/** Stop a job, resolving once all of its processes are gone. */
	async stop(id: JobId, by: StoppedBy): Promise<void> {
		const job = this.#running(id);
		const at = Date.now();
		this.#put({ ...job, stopping: { by: job.stopping?.by ?? by, at } });
		signalGroup(job.group, "SIGTERM");
		this.#tick();
		while (!this.get(id).ended) {
			if (Date.now() - at > STOP_GRACE_MS + KILL_GRACE_MS)
				throw new Error(
					`Job ${id} was told to stop, but some of its processes are still running (group ${job.group}).`,
				);
			await this.nextTick();
		}
	}

	/** Kill a job at once. */
	kill(id: JobId): void {
		const job = this.#jobs.get(id);
		if (!job || job.ended) return;
		this.#put({ ...this.#latest(job), stopping: { by: "user", at: 0 } });
		signalGroup(job.group, "SIGKILL");
		this.#tick();
	}

	/** Let a job outlive Pi, without its limits. */
	detach(id: JobId): void {
		const { owner, limits: _, ...job } = this.#running(id);
		if (!owner) throw new Error(`Job ${id} is already detached.`);
		ownedGroups().delete(id);
		this.#put(job);
	}

	/** Resolves after the jobs have been looked at again. */
	async nextTick(): Promise<void> {
		await new Promise<void>(resolve => this.#waiting.push(resolve));
	}

	/**
	 * Resolves once every command that ends with Pi has. What a shell left running
	 * does not count: a server started with `&` may never end.
	 */
	async idle(): Promise<void> {
		while (this.list().some(job => job.owner !== undefined && stateOf(job).status === "running")) await this.nextTick();
	}

	/** Stop looking at the jobs. Unless they are `kept` for a later table, stop those that are not detached, too. */
	async close(kept: boolean): Promise<void> {
		if (!kept) {
			const owned = [...this.#jobs.values()].filter(job => !job.ended && job.owner !== undefined);
			await Promise.all(owned.map(async job => await this.stop(job.id, "pi").catch(() => {})));
		}
		this.#closed = true;
		clearTimeout(this.#timer);
		this.onChange = undefined;
	}

	#running(id: JobId): Job {
		const job = this.#latest(this.get(id));
		if (job.ended) throw new Error(`Job ${id} is not running (${stateOf(job).status}).`);
		return job;
	}

	/** What the disk says, where another Pi, or this one before a reload, may have written since. */
	#latest(job: Job): Job {
		return this.#unsaved.has(job.id) ? job : (readJob(job.id) ?? job);
	}

	#put(job: Job): void {
		this.#jobs.set(job.id, job);
		if (writeJob(job)) this.#unsaved.delete(job.id);
		else this.#unsaved.add(job.id);
		if (job.ended) ownedGroups().delete(job.id);
		if (job.background) this.onChange?.();
	}

	/** Also called after a reload, by the module that started the job: the next one reads it from disk. */
	#shellExited(id: JobId, exitCode: number): void {
		const job = this.#jobs.get(id);
		if (!job) return;
		this.#put({ ...this.#latest(job), shell: { exitCode, at: Date.now(), leftRunning: false } });
		this.#tick();
	}

	#tick(): void {
		for (const known of this.#jobs.values()) {
			if (known.ended) continue;
			const before = this.#latest(known);
			const { job, kill } = step(before, {
				now: Date.now(),
				alive: signalGroup(before.group, 0),
				logBytes: logSize(before.id),
			});
			if (kill) signalGroup(job.group, "SIGKILL");
			if (job !== before) this.#put(job);
			else this.#jobs.set(job.id, job);
		}
		const waiting = this.#waiting;
		this.#waiting = [];
		for (const resolve of waiting) resolve();
		this.#schedule();
	}

	#schedule(): void {
		clearTimeout(this.#timer);
		const running = [...this.#jobs.values()].filter(job => !job.ended);
		if (this.#closed || running.length === 0) return;
		const urgent = running.some(({ shell, stopping }) => stopping || (shell && !shell.leftRunning));
		const delay = urgent ? URGENT_TICK_MS : running.some(job => !job.background) ? WAITING_TICK_MS : TICK_MS;
		this.#timer = setTimeout(() => this.#tick(), delay);
	}
}

/**
 * What became of a job that may have run on since its state was written. Returns
 * undefined for one that another Pi, or another computer, is looking after.
 */
function revisit(job: Job, processes: readonly ListedProcess[] | undefined): Job | undefined {
	const mine = job.owner?.pid === SELF.pid && job.owner.startedAt === SELF.startedAt;
	if (mine) return job;
	if (job.host !== hostname()) return undefined;
	if (!processes) return job.owner === undefined ? job : undefined;
	if (job.owner && isProcessRunning(job.owner, processes)) return undefined;
	if (job.ended) return job;

	const running = isGroupRunning(job.group, job.startedAt, processes);
	if (running && !job.owner) return job;
	// Its Pi was killed before it could stop it, or it ended with nobody there to see it.
	if (running) signalGroup(job.group, "SIGKILL");
	const found: Job = { ...job, ended: {}, ...(running ? { stopping: { by: "pi", at: Date.now() } } : {}) };
	writeJob(found);
	return found;
}
