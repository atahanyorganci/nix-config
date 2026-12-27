/**
 * Background jobs: `bash` hands commands that take long over to the
 * background, the agent gets a message when they end, and `job_*` tools,
 * `/job` and lines above the editor show them. `lib/jobs/job.ts` says what a job is.
 */

import { describeCommand } from "./lib/jobs/describe.ts";
import { formatOutcome, MESSAGE_LINES, stateOf } from "./lib/jobs/job.ts";
import { JobTable } from "./lib/jobs/table.ts";
import { MESSAGE_TYPE, untold } from "./lib/jobs/told.ts";
import { bashTool } from "./tools/bash.ts";
import { registerJobTools } from "./tools/jobs.ts";
import { JobWidget, registerJobCommand, registerJobMessage } from "./tui/jobs.ts";
import type { Job, JobId, JobSummary } from "./lib/jobs/job.ts";
import type { BoundaryResult, BoundaryState, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * How long a message to an idle agent waits: jobs that end within this time of
 * each other share one. Also how often to look whether the agent is idle again.
 */
const COALESCE_MS = 1_000;

export interface JobOptions {
	/** For tests: how long `bash` waits, instead of `WAIT_SECONDS`. */
	waitMs?: number;
	/** For tests: what a command may write, instead of `MAX_LOG_BYTES`. */
	maxLogBytes?: number;
}

export function registerJobs(pi: ExtensionAPI, options: JobOptions = {}): void {
	// Windows has neither process groups nor sessions, so Pi's own `bash` stays.
	if (process.platform === "win32") return;

	let table = new JobTable(options.maxLogBytes);
	const nested = new Set<string>();
	const widget = new JobWidget(() => table.own().map(job => table.summary(job.id)));
	/** Unset outside a session. */
	let session: ExtensionContext | undefined;
	let announceTimer: NodeJS.Timeout | undefined;
	/** Jobs that ended before the session was opened, which is no news. */
	let old = new Set<JobId>();
	/** Whether the agent's run has yet to finish. Still set once it has settled, it was aborted. */
	let unfinished = false;

	const describe = async (job: Job, ctx: ExtensionContext) => {
		const from = table;
		const description = await describeCommand(ctx.modelRegistry, job.command);
		if (description !== undefined) from.describe(job.id, description);
	};

	const due = ({ sessionManager }: ExtensionContext) =>
		untold(table.own(), sessionManager.getBranch(), () => sessionManager.getEntries());

	/** What to tell the agent, and whether that is worth a turn if it has none. */
	const report = async (ctx: ExtensionContext) => {
		const jobs = due(ctx);
		if (jobs.length === 0) return undefined;
		const message = await jobMessage(jobs, table);
		// A job the user stopped is no reason to start a turn, only good to know in the next one.
		return { message, worthTurn: jobs.some(job => stateOf(job).status !== "stopped" && !old.has(job.id)) };
	};

	/**
	 * Tell the agent while it is idle. While it runs, the `turn_end` and
	 * `agent_before_settle` handlers do, not Pi's queue, which Escape empties. And
	 * while Pi compacts, a turn must not start.
	 */
	const announce = async (mayStartTurn: boolean) => {
		if (!session || due(session).length === 0) return;
		const reported = session.isIdle() ? await report(session) : undefined;
		if (!session) return;
		if (!reported || !session.isIdle()) return scheduleAnnouncement();
		// Another message may have told it while this one was being made.
		if (due(session).length > 0) pi.sendMessage(reported.message, { triggerTurn: mayStartTurn && reported.worthTurn });
	};
	const scheduleAnnouncement = () => {
		if (!session) return;
		announceTimer ??= setTimeout(() => {
			announceTimer = undefined;
			// Fails when Pi replaces the session right now, whose next instance starts over.
			void announce(true).catch(() => {});
		}, COALESCE_MS);
	};

	pi.registerTool(
		bashTool({
			table: () => table,
			isNested: toolCallId => nested.has(toolCallId),
			backgrounded: (job, ctx) => void describe(job, ctx),
			...(options.waitMs === undefined ? {} : { waitMs: options.waitMs }),
		}),
	);
	registerJobTools(pi, () => table);
	registerJobMessage(pi, MESSAGE_TYPE);
	registerJobCommand(pi, () => table);

	pi.on("tool_call", event => {
		if (event.toolName === "bash" && event.parentToolCallId !== undefined) nested.add(event.toolCallId);
	});
	pi.on("tool_execution_end", event => {
		nested.delete(event.toolCallId);
	});

	pi.on("session_start", async (event, ctx) => {
		await table.open(ctx.sessionManager.getSessionId(), ctx.cwd);
		// After a reload, jobs may have ended just now.
		if (event.reason !== "reload") old = new Set(table.own().flatMap(job => (job.ended ? [job.id] : [])));
		session = ctx;
		table.onChange = () => {
			widget.update();
			scheduleAnnouncement();
		};
		widget.start(ctx);
		scheduleAnnouncement();
	});

	pi.on("agent_start", () => {
		unfinished = true;
	});

	const atBoundary = async (event: BoundaryState, ctx: ExtensionContext, mayContinue: boolean) => {
		const reported = await report(ctx);
		if (!reported) return undefined;
		return {
			entries: [...event.entries, { type: "custom_message", ...reported.message }],
			continue: event.continue || (reported.worthTurn && mayContinue),
		} satisfies BoundaryResult;
	};

	pi.on("turn_end", async (event, ctx) => {
		// Nothing may come between a failed response and its retry.
		if (event.outcome === "error") return undefined;
		return await atBoundary(event, ctx, event.outcome === "completed");
	});

	// `pi -p` and `--mode json` exit once the agent settles, which would stop the
	// jobs: wait for them, and give the agent their results to finish with.
	pi.on("agent_before_settle", async (event, ctx) => {
		const exits = ctx.mode === "print" || ctx.mode === "json";
		if (exits) await table.idle();
		unfinished = false;
		return await atBoundary(event, ctx, exits || event.outcome === "completed");
	});

	pi.on("agent_settled", async () => {
		if (!unfinished) return;
		unfinished = false;
		// The user stopped the agent: it should know, but not start again over it.
		await announce(false);
	});

	pi.on("session_shutdown", async event => {
		session = undefined;
		clearTimeout(announceTimer);
		announceTimer = undefined;
		widget.stop();
		await table.close(event.reason === "reload");
		table = new JobTable(options.maxLogBytes);
	});
}

async function jobMessage(jobs: readonly Job[], table: JobTable) {
	const summaries = jobs.map(job => table.summary(job.id));
	const parts = await Promise.all(
		summaries.map(async job => {
			const output = await table.peek(job.id, MESSAGE_LINES).then(
				({ text, missing }) => (missing ? "(the log is gone)" : text),
				// The outcome is worth telling without it, too.
				error => `(the log cannot be read: ${error instanceof Error ? error.message : String(error)})`,
			);
			return [formatOutcome(job), ...(output === "" ? [] : [output]), `Log: ${job.logPath}`].join("\n");
		}),
	);
	return {
		customType: MESSAGE_TYPE,
		content: parts.join("\n\n"),
		display: true,
		details: { jobs: summaries } satisfies { jobs: JobSummary[] },
	};
}
