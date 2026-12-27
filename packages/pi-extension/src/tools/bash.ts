/**
 * Pi's `bash`, except that a command still running after `WAIT_SECONDS`, or that
 * leaves something running when its shell exits, goes on as a background job
 * instead of holding up the agent.
 *
 * Every command runs as a job, see `lib/jobs/job.ts`; this waits for it. Pi's
 * tool only gets to see the output of one that is over, to truncate and word it.
 */

import {
	createBashToolDefinition,
	DEFAULT_MAX_LINES,
	defineTool,
	getAgentDir,
	getShellConfig,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { access } from "node:fs/promises";
import { Type } from "typebox";
import {
	DEFAULT_TIMEOUT_SECONDS,
	formatMegabytes,
	formatOutcome,
	MESSAGE_LINES,
	WAIT_SECONDS,
} from "../lib/jobs/job.ts";
import { streamLog } from "../lib/jobs/log.ts";
import { logPathOf, logSize } from "../lib/jobs/store.ts";
import type { Job, JobSummary } from "../lib/jobs/job.ts";
import type { JobTable } from "../lib/jobs/table.ts";
import type { BashOperations, BashToolDetails, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** What Pi's `bash` accepts, being the longest delay `setTimeout` takes. */
const MAX_TIMEOUT_SECONDS = 2_147_483;

const parameters = Type.Object({
	command: Type.String({ description: "Shell command to execute" }),
	timeout: Type.Optional(
		Type.Number({
			description: `Seconds after which the command is killed, counting its time in the background (default ${DEFAULT_TIMEOUT_SECONDS}). Be generous: a command that ends sooner does not wait for it. For servers and watchers, use the longest time they may be needed.`,
			exclusiveMinimum: 0,
			maximum: MAX_TIMEOUT_SECONDS,
		}),
	),
});

export type BashDetails =
	| ({ kind: "finished"; /** Set when it left something running. */ job?: JobSummary } & BashToolDetails)
	| { kind: "backgrounded"; job: JobSummary };

export interface BashToolHost {
	table(): JobTable;
	/** Whether another tool, such as a codemode script, made the call and needs its result. */
	isNested(toolCallId: string): boolean;
	/** A command goes on in the background. */
	backgrounded(job: Job, ctx: ExtensionContext): void;
	/** For tests; `WAIT_SECONDS` otherwise. */
	waitMs?: number;
}

/** Leaves Pi's tool through its error path when a command takes too long to wait for. */
class Backgrounded extends Error {
	readonly job: Job;

	constructor(job: Job) {
		super(`continues in the background as job ${job.id}`);
		this.job = job;
	}
}

export function bashTool(host: BashToolHost) {
	const { constrainedSampling, label, promptGuidelines, promptSnippet, renderCall, renderResult, outputSchema } =
		createBashToolDefinition(process.cwd());

	return defineTool<typeof parameters, BashDetails>({
		name: "bash",
		label,
		description: [
			"Execute a bash command in the current working directory. Returns stdout and stderr, truncated to the last 2000 lines or 50KB (whichever is hit first); if truncated, the full output is saved to a file.",
			`A command still running after ${WAIT_SECONDS} seconds continues as a background job: you get its job id and log file, and a message with its result when it ends. The same goes for processes a command leaves running, such as a server started with &.`,
		].join(" "),
		...(promptSnippet === undefined ? {} : { promptSnippet }),
		promptGuidelines: [
			...(promptGuidelines ?? []),
			"When bash moves a command to the background, carry on with work that does not depend on it, or end your turn. A message arrives when the job ends, so never sleep, poll or rerun the command to wait for it.",
		],
		parameters,
		...(outputSchema === undefined ? {} : { outputSchema }),
		...(constrainedSampling === undefined ? {} : { constrainedSampling }),
		...(renderCall === undefined ? {} : { renderCall: renderCall as never }),
		...(renderResult === undefined ? {} : { renderResult: renderResult as never }),

		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
			const commandPrefix = settings.getShellCommandPrefix();
			const table = host.table();
			let left: Job | undefined;
			const exec = runAsJob(table, {
				text: params.command,
				shellPath: settings.getShellPath(),
				waitMs: host.isNested(toolCallId) ? Number.POSITIVE_INFINITY : (host.waitMs ?? WAIT_SECONDS * 1000),
				// Pi's tool draws a partial result without details.
				onOutput: text => onUpdate?.({ content: [{ type: "text", text }], details: undefined as never }),
				onLeft: job => (left = job),
			});
			const bash = createBashToolDefinition(ctx.cwd, {
				operations: { exec },
				...(commandPrefix === undefined ? {} : { commandPrefix }),
			});
			const timeout = params.timeout ?? DEFAULT_TIMEOUT_SECONDS;
			try {
				const result = await bash.execute(toolCallId, { ...params, timeout }, signal, onUpdate as never, ctx);
				if (left === undefined) return { ...result, details: { kind: "finished", ...result.details } };
				host.backgrounded(left, ctx);
				const job = table.summary(left.id);
				const note = `[Processes it started are still running, as job ${job.id}. Log: ${job.logPath}]`;
				return {
					...result,
					content: [...result.content, { type: "text", text: note }],
					details: { kind: "finished", ...result.details, job },
				};
			} catch (error) {
				if (!(error instanceof Backgrounded)) throw error;
				host.backgrounded(error.job, ctx);
				const { text } = await table.read(error.job.id, "tail", MESSAGE_LINES);
				const job = table.summary(error.job.id);
				return {
					content: [{ type: "text", text: backgroundedText(job, text) }],
					details: { kind: "backgrounded", job },
				};
			}
		},
	});
}

function backgroundedText(job: JobSummary, output: string): string {
	return [
		...(output === "" ? [] : [output, ""]),
		`[It continues in the background. ${formatOutcome(job)}`,
		`Log: ${job.logPath}`,
		"You will get a message when it ends, so do not poll or sleep.]",
	].join("\n");
}

interface RunOptions {
	/** What the agent asked to run. */
	text: string;
	shellPath: string | undefined;
	waitMs: number;
	/** Called with the end of the output while the command runs. */
	onOutput(text: string): void;
	/** Called when the shell has exited and left something running. */
	onLeft(job: Job): void;
}

/** Whether there is nothing left to wait for. */
const isOver = (job: Job) => job.ended !== undefined || job.shell?.leftRunning === true;

/** Run a command for Pi's tool, throwing `Backgrounded` when it takes longer than `waitMs`. */
function runAsJob(table: JobTable, options: RunOptions): BashOperations["exec"] {
	return async (command, cwd, { onData, signal, timeout, env }) => {
		if (signal?.aborted) throw new Error("aborted");
		// Spawning in it would fail as if the shell were missing.
		await access(cwd).catch(() => {
			throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
		});
		const { id, startedAt } = await table.start({
			command,
			text: options.text,
			cwd,
			env: env ?? process.env,
			shell: getShellConfig(options.shellPath),
			timeoutSeconds: timeout!,
		});
		const abort = () => table.kill(id);
		signal?.addEventListener("abort", abort, { once: true });
		if (signal?.aborted) abort();
		try {
			let job = table.get(id);
			let shown = 0;
			while (!isOver(job)) {
				if (!job.stopping && Date.now() - startedAt >= options.waitMs) throw new Backgrounded(table.toBackground(id));
				const size = logSize(id);
				if (size !== shown) {
					shown = size;
					options.onOutput((await table.peek(id, DEFAULT_MAX_LINES)).text);
				}
				// It may have ended while its output was read, and then there is no next tick.
				if (!isOver(table.get(id))) await table.nextTick();
				job = table.get(id);
			}
			return await finish(job);
		} finally {
			signal?.removeEventListener("abort", abort);
			if (!table.get(id).background) {
				table.kill(id);
				table.discard(id);
			}
		}

		/** What Pi's tool expects of a command that is over, down to the messages it recognizes. */
		async function finish(job: Job): Promise<{ exitCode: number | null }> {
			if (job.exceeded?.kind === "output") {
				const { text } = await table.peek(id, MESSAGE_LINES);
				const limit = formatMegabytes(job.exceeded.maxBytes);
				throw new Error(
					`${text}\n\nCommand killed: it wrote more than ${limit}. Filter its output, or send it to a file.`,
				);
			}
			await streamLog(logPathOf(id), onData);
			if (job.stopping) throw new Error("aborted");
			if (job.exceeded) throw new Error(`timeout:${job.exceeded.timeoutSeconds}`);
			if (!job.ended) options.onLeft(table.toBackground(id));
			return { exitCode: job.shell?.exitCode ?? null };
		}
	};
}
