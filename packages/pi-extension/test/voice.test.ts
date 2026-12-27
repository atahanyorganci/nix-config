import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../src/lib/process.ts";
import { lastExchanges, readContext } from "../src/lib/voice/context.ts";
import { acceptEdit, describeInput, enhance } from "../src/lib/voice/enhance.ts";
import { BYTES_PER_SECOND, LiveTranscription } from "../src/lib/voice/scribe.ts";
import { readModelChoice } from "../src/lib/voice/settings.ts";
import { chooseTerms, selectTerms } from "../src/lib/voice/terms.ts";
import { registerVoice } from "../src/tui/voice.ts";
import type { VoiceContext } from "../src/lib/voice/context.ts";

/** ElevenLabs' side of the connection, which answers each commit with `answer`. */
class FakeSocket extends EventTarget {
	static readonly OPEN = 1;
	static latest: FakeSocket;
	static answer: (socket: FakeSocket) => void;
	readyState = 1;
	readonly url: URL;
	readonly headers: Record<string, string>;
	readonly sent: { audio_base_64: string; commit: boolean }[] = [];

	constructor(url: string, options: { headers: Record<string, string> }) {
		super();
		this.url = new URL(url);
		this.headers = options.headers;
		FakeSocket.latest = this;
	}

	send(message: string): void {
		this.sent.push(JSON.parse(message));
		if (this.sent.at(-1)!.commit) FakeSocket.answer(this);
	}

	receive(message: object): void {
		this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
	}

	start(): void {
		this.receive({ message_type: "session_started" });
	}

	close(): void {
		this.readyState = 3;
		this.dispatchEvent(new Event("close"));
	}

	/** Seconds of audio in each segment, the last one not committed yet. */
	get segments(): number[] {
		const seconds = [0];
		for (const { audio_base_64: audio, commit } of this.sent) {
			seconds[seconds.length - 1]! += Buffer.from(audio, "base64").length / BYTES_PER_SECOND;
			if (commit) seconds.push(0);
		}
		return seconds.map(value => Math.round(value * 10) / 10);
	}
}

const commitWith = (text: string) => (socket: FakeSocket) =>
	socket.receive({ message_type: "committed_transcript", text });

beforeEach(() => {
	vi.stubGlobal("WebSocket", FakeSocket);
	FakeSocket.answer = commitWith("done.");
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.useRealTimers();
});

const tone = (seconds: number, amplitude: number) => {
	const audio = Buffer.alloc(Math.round(seconds * BYTES_PER_SECOND));
	for (let i = 0; i < audio.length; i += 2) audio.writeInt16LE(i % 4 === 0 ? amplitude : -amplitude, i);
	return audio;
};
const speech = (seconds: number) => tone(seconds, 6_000);
/** Not silent, as no room is. */
const pause = (seconds: number) => tone(seconds, 15);

describe("LiveTranscription", () => {
	const open = (terms: string[] = []) => {
		const onText = vi.fn();
		const live = new LiveTranscription({ key: "secret", terms, onText });
		return { live, socket: FakeSocket.latest, onText };
	};

	it("asks for multilingual text with the terms, and keeps the key out of the address", () => {
		const { socket } = open(["pi-extension", "nix flake check"]);
		expect(socket.url.searchParams.get("model_id")).toBe("scribe_v3_live");
		expect(socket.url.searchParams.get("multilang_mode")).toBe("true");
		expect(socket.url.searchParams.getAll("keyterms")).toEqual(["pi-extension", "nix flake check"]);
		expect(socket.headers).toEqual({ "xi-api-key": "secret" });
		expect(socket.url.href).not.toContain("secret");
	});

	it("holds audio back until the session has started, losing none", () => {
		const { live, socket } = open();
		live.send(speech(1));
		expect(socket.sent).toEqual([]);
		socket.start();
		live.send(speech(1));
		expect(socket.segments).toEqual([2]);
	});

	it("sends pieces of a tenth of a second, whatever size they are recorded in", () => {
		const { live, socket } = open();
		socket.start();
		for (let i = 0; i < 10; i++) live.send(speech(0.05));
		expect(socket.sent).toHaveLength(5);
	});

	it("ends a segment at the first pause after ten seconds", () => {
		const { live, socket } = open();
		socket.start();
		for (const audio of [speech(4), pause(1), speech(7), pause(1), speech(2)]) live.send(audio);
		// Three tenths into the second pause.
		expect(socket.segments).toEqual([12.3, 2.7]);
	});

	it("ends a segment after 25 seconds without a pause", () => {
		const { live, socket } = open();
		socket.start();
		live.send(speech(30));
		expect(socket.segments).toEqual([25.1, 4.9]);
	});

	it("shows the draft after what is final, and joins the segments", async () => {
		const { live, socket, onText } = open();
		socket.start();
		live.send(speech(1));
		socket.receive({ message_type: "partial_transcript", text: "Pig exten" });
		socket.receive({ message_type: "partial_transcript", text: "Pi extension" });
		expect(live.text).toBe("Pi extension");
		expect(onText).toHaveBeenCalledTimes(2);
		commitWith("Pi-extension\u001B paketi.")(socket);
		socket.receive({ message_type: "partial_transcript", text: " Sonra" });
		expect(live.text).toBe("Pi-extension paketi. Sonra");
		FakeSocket.answer = commitWith("Sonra test et.");
		await live.finish();
		expect(live.text).toBe("Pi-extension paketi. Sonra test et.");
		expect(await live.closed).toBeUndefined();
	});

	it("never commits less than the server accepts, which would end the session", async () => {
		const { live, socket } = open();
		socket.start();
		live.send(speech(0.05));
		await live.finish();
		expect(socket.segments).toEqual([0.5, 0]);

		const nothing = open();
		nothing.socket.start();
		await nothing.live.finish();
		expect(nothing.socket.sent).toEqual([]);
	});

	it("waits for the last segment, not for the one before it", async () => {
		const { live, socket } = open();
		FakeSocket.answer = () => {};
		socket.start();
		live.send(speech(26));
		const finished = vi.fn();
		const finishing = live.finish().then(finished);
		commitWith("First.")(socket);
		await sleep(10);
		expect(finished).not.toHaveBeenCalled();
		commitWith("Last.")(socket);
		await finishing;
		expect(live.text).toBe("First. Last.");
	});

	it("keeps what there is when the connection is lost or nobody answers", async () => {
		const lost = open();
		lost.socket.start();
		lost.live.send(speech(1));
		lost.socket.receive({ message_type: "partial_transcript", text: "Half a sen" });
		lost.socket.close();
		await lost.live.finish();
		expect(lost.live.text).toBe("Half a sen");
		expect(await lost.live.closed).toMatch(/lost/);

		vi.useFakeTimers();
		FakeSocket.answer = () => {};
		const slow = open();
		slow.socket.start();
		slow.live.send(speech(1));
		const finishing = slow.live.finish();
		await vi.advanceTimersByTimeAsync(8_000);
		await finishing;
		expect(await slow.live.closed).toMatch(/did not answer/);
	});

	it("explains a refused key, which the server only calls unauthenticated", async () => {
		const { live, socket } = open();
		socket.receive({ message_type: "auth_error", error: "You must be authenticated to use this endpoint." });
		expect(await live.closed).toMatch(/Speech to Text permission/);
	});
});

const say = (role: string, text: string) =>
	({ type: "message", message: { role, content: [{ type: "text", text }] } }) as never;
const use = (name: string, args: object, text = "") =>
	({
		type: "message",
		message: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Hm." },
				{ type: "text", text },
				{ type: "toolCall", id: "1", name, arguments: args },
			],
		},
	}) as never;

describe("context", () => {
	it("is the last three exchanges: what the user said, and the agent's answer", () => {
		const branch = [
			say("user", "One"),
			say("assistant", "First answer"),
			say("user", "Two"),
			use("read", { path: "a.ts" }, "Let me look."),
			say("toolResult", "secret"),
			use("bash", { command: "ls" }),
			say("assistant", "Second answer"),
			say("user", "Three"),
			say("user", "And also"),
			use("read", { path: "b.ts" }, "Looking."),
		];
		expect(lastExchanges(branch)).toEqual([
			{ role: "user", text: "Two" },
			{ role: "assistant", text: "Second answer" },
			{ role: "user", text: "Three" },
			{ role: "user", text: "And also" },
			{ role: "assistant", text: "Looking." },
		]);
		expect(lastExchanges([])).toEqual([]);
	});

	it("keeps the start and the end of a long message", () => {
		const [message] = lastExchanges([say("user", `Start ${"middle ".repeat(1_000)}Which one?`)]);
		expect(message!.text).toMatch(/^Start [^]*\[…\][^]*Which one\?$/);
		expect(message!.text.length).toBeLessThan(2_050);
	});

	it("has the project's instructions, as Pi finds them", async () => {
		const parent = await mkdtemp(join(tmpdir(), "pi-voice-test-"));
		vi.stubEnv("PI_CODING_AGENT_DIR", parent);
		const root = join(parent, "my-project");
		await mkdir(root);
		expect(readContext(root, [])).toEqual({ project: "my-project", instructions: "", messages: [] });
		await writeFile(join(root, "AGENTS.md"), "Hosts: mars, saturn.\n");
		expect(readContext(root, []).instructions).toContain("Hosts: mars, saturn.");
		await rm(parent, { recursive: true });
	});
});

describe("terms to listen for", () => {
	it("are what the conversation mentions, then the project", () => {
		const context: VoiceContext = {
			project: "my-project",
			instructions: "Run `pnpm test`.",
			messages: [
				{ role: "user", text: "What does `JobTable` do?" },
				{ role: "assistant", text: "`startGroup` in `src/lib/table.ts`. `x`, `a => b`, `--flag`, `42`." },
			],
		};
		expect(chooseTerms(context).slice(0, 6)).toEqual([
			"startGroup",
			"table.ts",
			"JobTable",
			"my-project",
			"pnpm test",
			"bash",
		]);
	});

	it("stay within what the server accepts", () => {
		expect(selectTerms(["Nix", "nix", "", "x".repeat(51), "fish"])).toEqual(["Nix", "fish"]);
		expect(selectTerms(Array.from({ length: 150 }, (_, i) => `t${i}`))).toHaveLength(100);
		const long = selectTerms(Array.from({ length: 50 }, (_, i) => `${i}`.padStart(45, "x")));
		expect(long.join("").length).toBeLessThanOrEqual(1_000);
	});
});

/** A small model that replies with this; what it was sent is in the mock's calls. */
const modelThat = (reply: (dictated: string, signal: AbortSignal) => string | Promise<string>) => {
	const streamSimple = vi.fn(
		(_model: unknown, context: any, { signal }: { signal: AbortSignal; reasoning?: string }) => {
			const [, dictated] = /<dictated>\n([^]*)\n<\/dictated>/.exec(context.messages[0].content)!;
			// Never rejects, as Pi's.
			const result = async () => {
				try {
					return { stopReason: "stop", content: [{ type: "text", text: await reply(dictated!, signal) }] };
				} catch (error) {
					return { stopReason: "error", errorMessage: (error as Error).message, content: [] };
				}
			};
			return { result };
		},
	);
	const model = (provider: string, id: string, output: number) => ({
		provider,
		id,
		reasoning: true,
		cost: { input: output / 5, output },
		thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high" },
	});
	const models = [
		model("gateway", "claude/sonnet", 10),
		model("gateway", "claude/haiku", 0.5),
		model("other", "luna", 1),
	];
	return {
		find: vi.fn((provider: string, id: string) => ({ provider, id })),
		getAvailable: () => models,
		streamSimple,
	};
};

describe("enhance", () => {
	const options = {
		context: { project: "my-project", instructions: "", messages: [] },
		before: "",
		choice: { model: "gateway/claude/haiku" },
		signal: new AbortController().signal,
	};

	it("gives the model what there is to go by, and the text last", () => {
		const context: VoiceContext = {
			project: "my-project",
			instructions: "Hosts: mars.",
			messages: [
				{ role: "user", text: "Fix the timer." },
				{ role: "assistant", text: "Which one?" },
			],
		};
		expect(describeInput("the second one", "Fix this:", context)).toBe(
			[
				"<project>\nmy-project\n\nHosts: mars.\n</project>",
				"<conversation>\nuser: Fix the timer.\n\nassistant: Which one?\n</conversation>",
				"<before>\nFix this:\n</before>",
				"<dictated>\nthe second one\n</dictated>",
				"Reply with the edited text of <dictated>.",
			].join("\n\n"),
		);
		expect(describeInput("hello", "", options.context)).not.toMatch(/conversation|before/);
	});

	it("asks the chosen model, to think as much as chosen", async () => {
		const model = modelThat(dictated => dictated);
		await enhance(model as never, "test et", options);
		expect(model.find).toHaveBeenCalledWith("gateway", "claude/haiku");
		expect(model.streamSimple.mock.calls[0]![2]).not.toHaveProperty("reasoning");
		await enhance(model as never, "test et", { ...options, choice: { model: "other/luna", thinking: "high" } });
		expect(model.streamSimple.mock.calls[1]![2].reasoning).toBe("high");
	});

	it("says why there is no prompt", async () => {
		const failing = modelThat(() =>
			Promise.reject(new Error('429: {"message":"Usage limit \\"weekly\\" reached","code":1}')),
		);
		await expect(enhance(failing as never, "test et", options)).rejects.toThrow(/^Usage limit .*weekly.* reached$/);
		const cutOff = {
			find: () => ({}),
			streamSimple: () => ({ result: async () => ({ stopReason: "length", content: [] }) }),
		};
		await expect(enhance(cutOff as never, "test et", options)).rejects.toThrow("cut off");
		await expect(enhance({ find: () => undefined } as never, "test et", options)).rejects.toThrow("not available");
		const chatty = modelThat(() => "Sure! ".repeat(50));
		await expect(enhance(chatty as never, "test et", options)).rejects.toThrow("not an edit");
	});

	it("does not take an answer or a remark for an edit", () => {
		const question = "why does the timer run twice in the job table after it has ended";
		expect(acceptEdit(question, "Why does the timer run twice in the job table after it has ended?")).toMatch(/^Why/);
		expect(
			acceptEdit(question, "The timer runs twice because `#schedule` is called again. ".repeat(4)),
		).toBeUndefined();
		expect(acceptEdit(question, "Unclear.")).toBeUndefined();
		expect(acceptEdit(question, "  ")).toBeUndefined();
		// Short text may gain a few characters.
		expect(acceptEdit("nix flakecheck", "`nix flake check`")).toBe("`nix flake check`");
	});

	it("keeps lists, but no control characters or tags", () => {
		expect(acceptEdit("first a then b", "<dictated>\n- a\n- b\u001B\n</dictated>")).toBe("- a\n- b");
	});
});

describe("dictation", () => {
	let directory: string;
	let editor: string;
	let model: ReturnType<typeof modelThat>;
	let shutdown: () => void;

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "pi-voice-test-"));
		editor = "";
		vi.stubEnv("ELEVENLABS_API_KEY", "secret");
		vi.stubEnv("PI_CODING_AGENT_DIR", directory);
		model = modelThat(dictated => dictated);
		await record(speech(1));
	});

	afterEach(async () => {
		shutdown();
		await rm(directory, { recursive: true });
	});

	/** Have ffmpeg "record" this, then go on until it is stopped. */
	const record = async (audio: Buffer, end = "sleep 30 & wait") => {
		const ffmpeg = join(directory, "ffmpeg");
		// Without it, a shell ignores a signal that comes while it waits for `cat`.
		const stop = "trap 'kill $! 2>/dev/null; exit' INT";
		await writeFile(join(directory, "audio"), audio);
		await writeFile(ffmpeg, `#!/bin/sh\n${stop}\necho $$ > ${directory}/pid\ncat ${directory}/audio\n${end}\n`);
		await chmod(ffmpeg, 0o755);
		vi.stubEnv("PI_VOICE_FFMPEG", ffmpeg);
	};

	const start = (mode = "tui") => {
		const notices: string[] = [];
		const setWidget = vi.fn();
		const select = vi.fn<(title: string, options: string[]) => Promise<string | undefined>>(async () => undefined);
		let press: (data: string) => unknown = () => undefined;
		let toggle: () => void = () => {};
		let command: (args: string) => unknown = () => {};
		const ctx = {
			cwd: directory,
			mode,
			modelRegistry: model,
			sessionManager: { getBranch: () => [] },
			ui: {
				notify: (message: string) => notices.push(message),
				setWidget,
				select,
				onTerminalInput: (handler: typeof press) => {
					press = handler;
					return () => (press = () => undefined);
				},
				getEditorText: () => editor,
				// As Pi does.
				pasteToEditor: (text: string) =>
					(editor += text.length > 1_000 || text.split("\n").length > 10 ? "[paste]" : text),
			},
		};
		registerVoice({
			registerShortcut: (_key: string, { handler }: any) => (toggle = () => handler(ctx)),
			registerCommand: (_name: string, { handler }: any) => (command = args => handler(args, ctx)),
			on: (_name: string, handler: () => void) => (shutdown = handler),
		} as never);
		const lines = () =>
			setWidget.mock.calls
				.at(-1)?.[1]?.({ requestRender() {} }, { fg: (_color: string, text: string) => text })
				.render(60) as string[] | undefined;
		return { notices, select, toggle: () => toggle(), command, press: (data: string) => press(data), lines };
	};

	/** Until the microphone has recorded something. */
	const listening = async (lines: () => string[] | undefined) => {
		await vi.waitFor(() => expect(lines()?.[0]).toContain("Listening"), 3_000);
		FakeSocket.latest.start();
	};

	it("shows a draft while listening, and inserts the final text after what is there", async () => {
		const { toggle, lines, notices } = start();
		editor = "Please";
		toggle();
		expect(lines()![0]).toContain("Starting the microphone");
		await listening(lines);
		FakeSocket.latest.receive({ message_type: "partial_transcript", text: "refaktör" });
		expect(lines()).toEqual([expect.stringMatching(/^● Listening 0:0\d {2}ctrl\+space inserts/), "  refaktör"]);
		expect(editor).toBe("Please");

		FakeSocket.answer = commitWith("refactor et.");
		toggle();
		await vi.waitFor(() => expect(editor).toBe("Please refactor et."));
		expect(lines()).toBeUndefined();
		expect(notices).toEqual([]);
	});

	it("inserts long text in parts the editor does not fold up", async () => {
		const { toggle, lines } = start();
		const text = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
		FakeSocket.answer = commitWith(text);
		toggle();
		await listening(lines);
		toggle();
		await vi.waitFor(() => expect(editor).toBe(text));
	});

	it("inserts a prompt made of what was said, and on request that itself", async () => {
		model = modelThat(() => "`bash` tool'unu refactor et.");
		FakeSocket.answer = commitWith("Busf tulumu refactor et.");
		const { toggle, command, lines, notices } = start();
		command("raw");
		expect(notices).toEqual(["Nothing was dictated yet."]);
		command("");
		await listening(lines);
		toggle();
		await vi.waitFor(() => expect(editor).toBe("`bash` tool'unu refactor et."));
		editor = "";
		await vi.waitFor(() => {
			command("raw");
			expect(editor).toBe("Busf tulumu refactor et.");
		});
	});

	it("tells the model what the text continues", async () => {
		const { toggle, lines } = start();
		editor = "Fix the timer.";
		FakeSocket.answer = commitWith("And test it.");
		toggle();
		await listening(lines);
		toggle();
		await vi.waitFor(() => expect(editor).toBe("Fix the timer. And test it."));
		expect(model.streamSimple.mock.calls[0]![1].messages[0].content).toContain("<before>\nFix the timer.\n</before>");
	});

	it("lets the user choose the model and how much it thinks, and remembers", async () => {
		const { command, select, notices, toggle, lines } = start();
		await writeFile(join(directory, "voice.json"), '{"other":1}');
		select.mockImplementationOnce(async (_title, options) => {
			// Cheapest first.
			expect(options).toEqual(["gateway/claude/haiku · $0.1/$0.5", "gateway/claude/sonnet · $2/$10"]);
			return options[1];
		});
		select.mockImplementationOnce(async (_title, options) => {
			expect(options).toEqual(["default", "low", "medium", "high"]);
			return "low";
		});
		await command("model claude");
		expect(notices).toEqual(["Dictated text is improved by gateway/claude/sonnet, thinking: low."]);
		expect(JSON.parse(await readFile(join(directory, "voice.json"), "utf8"))).toEqual({
			other: 1,
			model: "gateway/claude/sonnet",
			thinking: "low",
		});

		toggle();
		await listening(lines);
		toggle();
		await vi.waitFor(() => expect(editor).not.toBe(""));
		expect(model.find).toHaveBeenLastCalledWith("gateway", "claude/sonnet");
		expect(model.streamSimple.mock.lastCall![2].reasoning).toBe("low");

		// The only one with that name needs no choosing, and the level goes back to the model's own.
		select.mockImplementationOnce(async (_title, options) => options[0]);
		await command("model LUNA");
		expect(readModelChoice()).toEqual({ model: "other/luna" });
		await command("model nonsense");
		expect(notices.at(-1)).toContain("No available model");
	});

	it("keeps the model when choosing is cancelled, and has one without a choice", async () => {
		const { command, select } = start();
		const standard = readModelChoice();
		expect(standard).toMatchObject({ model: expect.stringContaining("sonnet"), thinking: "low" });
		await command("model");
		select.mockImplementationOnce(async (_title, options) => options[0]);
		await command("model");
		expect(readModelChoice()).toEqual(standard);
		await writeFile(join(directory, "voice.json"), "nonsense");
		expect(readModelChoice()).toEqual(standard);
	});

	it("does not fold up a long list, either", async () => {
		const list = Array.from({ length: 25 }, (_, i) => `- step ${i}`).join("\n");
		model = modelThat(() => list);
		FakeSocket.answer = commitWith("step ".repeat(60));
		const { toggle, lines } = start();
		toggle();
		await listening(lines);
		toggle();
		await vi.waitFor(() => expect(editor).toBe(list));
	});

	it("inserts what was said when the prompt takes too long for the user, or none comes", async () => {
		FakeSocket.answer = commitWith("As spoken.");
		model = modelThat(
			async (_dictated, signal) =>
				await new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))),
		);
		const impatient = start();
		impatient.toggle();
		await listening(impatient.lines);
		impatient.toggle();
		await vi.waitFor(() => expect(impatient.lines()?.[0]).toMatch(/Improving.*inserts as spoken/));
		expect(editor).toBe("");
		impatient.toggle();
		await vi.waitFor(() => expect(editor).toBe("As spoken."));
		expect(impatient.notices).toEqual([]);

		editor = "";
		model = modelThat(() => Promise.reject(new Error("offline")));
		const offline = start();
		offline.toggle();
		await listening(offline.lines);
		offline.toggle();
		await vi.waitFor(() => expect(editor).toBe("As spoken."));
		expect(offline.notices[0]).toMatch(/^Inserted as spoken, as llm-gateway.*did not help: offline\n\/voice model/);
	});

	it("can still be discarded while the prompt is made", async () => {
		model = modelThat(async () => await new Promise(() => {}));
		const { toggle, press, lines } = start();
		toggle();
		await listening(lines);
		toggle();
		await vi.waitFor(() => expect(lines()?.[0]).toContain("Improving"));
		expect(press("\u001B")).toEqual({ consume: true });
		await sleep(50);
		expect(editor).toBe("");
		expect(lines()).toBeUndefined();
	});

	it("leaves the text alone when told to", async () => {
		vi.stubEnv("PI_VOICE_ENHANCE", "0");
		FakeSocket.answer = commitWith("As spoken.");
		const { toggle, lines } = start();
		toggle();
		await listening(lines);
		toggle();
		await vi.waitFor(() => expect(editor).toBe("As spoken."));
		expect(model.streamSimple).not.toHaveBeenCalled();
	});

	it("discards on Escape, without passing it on, and can start again", async () => {
		const { toggle, press, lines, notices } = start();
		toggle();
		await listening(lines);
		expect(press("x")).toBeUndefined();
		expect(press("\u001B")).toEqual({ consume: true });
		expect(lines()).toBeUndefined();
		expect(press("\u001B")).toBeUndefined();
		await sleep(50);
		expect(editor).toBe("");
		expect(notices).toEqual([]);
		toggle();
		await listening(lines);
	});

	it("stops recording when the session ends", async () => {
		const { toggle, lines } = start();
		toggle();
		await listening(lines);
		const { stdout } = await run("cat", [join(directory, "pid")]);
		shutdown();
		await vi.waitFor(() => expect(() => process.kill(Number(stdout), 0)).toThrow());
	});

	it("inserts what was said until the microphone fails, and says why", async () => {
		await record(speech(1), "sleep 0.3; echo 'Input/output error' >&2; exit 1");
		const { toggle, lines, notices } = start();
		FakeSocket.answer = commitWith("Until here.");
		toggle();
		await listening(lines);
		await vi.waitFor(() => expect(notices).toEqual(["Recording failed: Input/output error."]), 3_000);
		expect(editor).toBe("Until here.");
	});

	it("tells silence from a microphone it may not use", async () => {
		FakeSocket.answer = commitWith("");
		for (const [audio, notice] of [
			[pause(1), /Nothing was said/],
			[Buffer.alloc(BYTES_PER_SECOND), /only silence.*terminal may use it/],
		] as const) {
			await record(audio);
			const { toggle, lines, notices } = start();
			toggle();
			await listening(lines);
			toggle();
			await vi.waitFor(() => expect(notices[0]).toMatch(notice));
		}
	});

	it("says what is missing", async () => {
		const { toggle, notices } = start();
		vi.stubEnv("PI_VOICE_FFMPEG", join(directory, "nowhere"));
		toggle();
		await vi.waitFor(() => expect(notices).toEqual(["Recording needs ffmpeg, which is not installed."]), 3_000);

		vi.stubEnv("ELEVENLABS_API_KEY", "");
		toggle();
		expect(notices[1]).toContain("ELEVENLABS_API_KEY");
		const headless = start("rpc");
		headless.toggle();
		expect(headless.notices[0]).toContain("interactive");
	});
});
