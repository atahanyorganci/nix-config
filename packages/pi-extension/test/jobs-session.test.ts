/** Background jobs in a real Pi session, with a scripted model. */

import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	createAgentSession,
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Type } from "typebox";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerJobs } from "../src/jobs.ts";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import type { AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent";

let directory: string;
let session: AgentSession | undefined;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "pi-jobs-test-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", directory);
	// For the logs, so that they go with it.
	vi.stubEnv("TMPDIR", directory);
});

afterEach(async () => {
	await session?.abort();
	await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	session?.dispose();
	session = undefined;
	vi.unstubAllEnvs();
	await rm(directory, { recursive: true, force: true });
});

const start = async (responses: FauxResponseStep[], extend: (pi: ExtensionAPI) => void = () => {}) => {
	const faux = fauxProvider();
	faux.setResponses(responses);
	const settingsManager = SettingsManager.inMemory({ compaction: { keepRecentTokens: 1 } });
	const resourceLoader = new DefaultResourceLoader({
		cwd: directory,
		agentDir: directory,
		settingsManager,
		noContextFiles: true,
		extensionFactories: [
			{
				name: "jobs",
				factory: pi => {
					pi.registerProvider(faux.provider);
					registerJobs(pi, { waitMs: 200 });
					extend(pi);
				},
			},
		],
	});
	await resourceLoader.reload();
	const created = await createAgentSession({
		cwd: directory,
		agentDir: directory,
		model: faux.getModel(),
		resourceLoader,
		settingsManager,
		sessionManager: SessionManager.inMemory(directory),
	});
	session = created.session;
	await session.bindExtensions({ mode: "tui" });
	return { session, faux };
};

const bash = (command: string) => fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" });

/** The messages about jobs in the conversation. */
const reports = ({ sessionManager }: AgentSession) =>
	sessionManager
		.getEntries()
		.flatMap(entry => (entry.type === "custom_message" && entry.customType === "job-update" ? [entry.content] : []));

const results = ({ sessionManager }: AgentSession) =>
	sessionManager
		.getEntries()
		.flatMap(entry => (entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : []));

const until = async (condition: () => boolean) => {
	const deadline = Date.now() + 5_000;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error("timed out waiting");
		await sleep(20);
	}
};

it("runs a command without a timeout", async () => {
	const { session } = await start([bash("echo hello"), fauxAssistantMessage("Done.")]);
	await session.prompt("Go");
	expect(results(session)[0]).toMatchObject({ isError: false, content: [{ text: "hello\n" }] });
});

it("starts a turn for a job that ends while the agent is idle", async () => {
	const { session, faux } = await start([
		bash("sleep 0.5; echo built"),
		fauxAssistantMessage("Waiting."),
		fauxAssistantMessage("It is built."),
	]);
	await session.prompt("Build");
	expect(reports(session)).toEqual([]);
	await until(() => faux.state.callCount === 3 && session.isIdle);
	expect(reports(session)).toEqual([expect.stringContaining("built")]);
});

it("keeps the message about a job when the user presses Escape", async () => {
	let waiting = false;
	const contexts: string[] = [];
	const { session, faux } = await start([
		bash("sleep 0.4; echo built"),
		async (_context, options) => {
			waiting = true;
			await new Promise(resolve => options!.signal!.addEventListener("abort", resolve, { once: true }));
			return fauxAssistantMessage("", { stopReason: "aborted" });
		},
		context => {
			contexts.push(JSON.stringify(context));
			return fauxAssistantMessage("I see.");
		},
	]);
	const prompt = session.prompt("Build");
	await until(() => waiting);
	// The job ends, and its message has had the time to be sent.
	await sleep(1_500);
	// What Pi does on Escape.
	session.clearQueue();
	await session.abort();
	await prompt;

	await sleep(1_300);
	expect(faux.state.callCount).toBe(2);
	expect(reports(session)).toEqual([expect.stringContaining("built")]);
	await session.prompt("And?");
	expect(contexts[0]).toMatch(/Job \w{3} [^]*succeeded/);
	expect(reports(session)).toHaveLength(1);
});

it("does not start a turn while Pi compacts, but after", async () => {
	let finish: () => void = () => {};
	const { session, faux } = await start(
		[bash("sleep 0.6; echo built"), fauxAssistantMessage("Waiting."), fauxAssistantMessage("It is built.")],
		pi => {
			pi.on("session_before_compact", async ({ preparation }) => {
				await new Promise<void>(resolve => (finish = resolve));
				const { firstKeptEntryId, tokensBefore } = preparation;
				return { compaction: { summary: "Earlier.", firstKeptEntryId, tokensBefore } };
			});
		},
	);
	await session.prompt("Build");
	const compaction = session.compact();
	await sleep(2_000);
	expect(session.isCompacting).toBe(true);
	expect(faux.state.callCount).toBe(2);
	expect(reports(session)).toEqual([]);

	finish();
	await compaction;
	await until(() => faux.state.callCount === 3 && session.isIdle);
	expect(reports(session)).toHaveLength(1);
});

it("gives a script that calls bash its result, however long it takes", async () => {
	let output: unknown;
	const { session } = await start(
		[fauxAssistantMessage(fauxToolCall("script", {}), { stopReason: "toolUse" }), fauxAssistantMessage("Done.")],
		pi => {
			pi.registerTool({
				name: "script",
				label: "Script",
				description: "Runs a script",
				parameters: Type.Object({}),
				async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
					const { result } = await ctx.executeTool("bash", { command: "sleep 0.5; echo done" });
					output = result.structuredContent;
					return { content: [], details: undefined };
				},
			});
		},
	);
	await session.prompt("Go");
	expect(output).toMatchObject({ exit_code: 0, output: "done\n" });
});
