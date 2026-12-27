/**
 * Dictation: a shortcut or `/voice` starts recording, and again ends it and puts
 * what was said into the editor. Until then a draft shows above it. Audio goes to
 * ElevenLabs, with names from the conversation to listen for, and the text to a
 * small model, which turns it into a prompt; `/voice model` chooses it.
 *
 * Needs `ELEVENLABS_API_KEY`. `PI_VOICE_ENHANCE=0` leaves text as it was spoken, and
 * `PI_VOICE_SHORTCUT` replaces the shortcut.
 */

import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { readContext } from "../lib/voice/context.ts";
import { enhance, enhancesDictation } from "../lib/voice/enhance.ts";
import { Microphone } from "../lib/voice/microphone.ts";
import { LiveTranscription } from "../lib/voice/scribe.ts";
import { readModelChoice, writeModelChoice } from "../lib/voice/settings.ts";
import { chooseTerms } from "../lib/voice/terms.ts";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { KeyId, TUI } from "@earendil-works/pi-tui";

const WIDGET_ID = "voice";
const SHORTCUT = (process.env.PI_VOICE_SHORTCUT ?? "ctrl+space") as KeyId;
/** Of the draft, which changes too much to be read from the start. */
const DRAFT_LINES = 3;
/** For a recording that was forgotten. */
const MAX_MINUTES = 10;
/** The editor folds up longer pastes, and dictated text is there to be checked. */
const PASTE_LENGTH = 900;
const PASTE_LINES = 9;

/** What a model does when it is not told. */
const DEFAULT_THINKING = "default";

type Phase = "starting" | "listening" | "finishing" | "improving";

export function registerVoice(pi: ExtensionAPI): void {
	let dictation: Dictation | undefined;
	/** The text of the last dictation, before it was made a prompt. */
	let spoken = "";

	const toggle = async (ctx: ExtensionContext) => {
		if (dictation) return await dictation.finish();
		if (ctx.mode !== "tui") return ctx.ui.notify("Dictation needs the interactive mode.", "warning");
		const key = process.env.ELEVENLABS_API_KEY?.trim();
		if (!key) return ctx.ui.notify("Dictation needs an ElevenLabs API key in ELEVENLABS_API_KEY.", "warning");
		const started = new Dictation(ctx, key);
		dictation = started;
		await started.ended;
		spoken = started.spoken || spoken;
		if (dictation === started) dictation = undefined;
	};

	pi.registerShortcut(SHORTCUT, {
		description: "Start dictating, or insert what was said",
		// Not awaited: Pi would wait for the whole dictation.
		handler: ctx => void toggle(ctx),
	});
	pi.registerCommand("voice", {
		description: "Dictate; options: raw to insert the last text as it was spoken, model to choose who improves it",
		getArgumentCompletions(prefix) {
			const matches = ["raw", "model"].filter(option => option.startsWith(prefix.trimStart()));
			return matches.length > 0 ? matches.map(value => ({ value, label: value })) : null;
		},
		handler: async (args, ctx) => {
			const [option = "", ...search] = args.trim().toLowerCase().split(/\s+/);
			if (option === "model") return await chooseModel(ctx, search);
			if (option !== "raw") return void toggle(ctx);
			if (spoken === "") ctx.ui.notify("Nothing was dictated yet.", "warning");
			else insert(ctx.ui, spoken);
		},
	});
	pi.on("session_shutdown", () => dictation?.discard());
}

class Dictation {
	/** Settles once it is over, whether or not anything was said. */
	readonly ended: Promise<void>;
	/** What was said, once it has been inserted. */
	spoken = "";
	readonly #ctx: ExtensionContext;
	readonly #end: () => void;
	readonly #release: (() => void)[] = [];
	#phase: Phase = "starting";
	#microphone: Microphone | undefined;
	#transcription: LiveTranscription | undefined;
	readonly #improving = new AbortController();
	#listeningSince: number | undefined;
	#over = false;
	#tui: TUI | undefined;

	constructor(ctx: ExtensionContext, key: string) {
		this.#ctx = ctx;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.ended = promise;
		this.#end = resolve;

		ctx.ui.setWidget(WIDGET_ID, (tui, theme) => {
			this.#tui = tui;
			return { render: width => this.#render(width, theme), invalidate() {} };
		});
		const clock = setInterval(() => this.#tick(), 1_000);
		this.#release.push(
			() => clearInterval(clock),
			() => ctx.ui.setWidget(WIDGET_ID, undefined),
			ctx.ui.onTerminalInput(data => {
				if (!matchesKey(data, "escape")) return undefined;
				this.discard();
				return { consume: true };
			}),
		);
		void this.#start(key).catch(error => this.finish(error instanceof Error ? error.message : String(error)));
	}

	/**
	 * Stop recording and insert what was said, as a prompt; or, while that is being
	 * made, insert it as it was spoken. `problem` is what cut it short, if something did.
	 */
	async finish(problem?: string): Promise<void> {
		if (this.#phase === "improving") return this.#improving.abort();
		if (this.#over || this.#phase === "finishing") return;
		this.#phase = "finishing";
		this.#tui?.requestRender();
		const microphone = this.#microphone;
		await microphone?.stop();
		await this.#transcription?.finish();
		// Discarded meanwhile.
		if (this.#over) return;
		const text = this.#transcription?.text ?? "";
		problem ??= await this.#transcription?.closed;
		const prompt = text === "" || problem !== undefined ? undefined : await this.#improve(text);
		if (this.#over) return;
		this.spoken = text;
		this.discard();

		if (text !== "") insert(this.#ctx.ui, prompt ?? text);
		if (problem !== undefined) this.#ctx.ui.notify(problem, "error");
		else if (text === "") {
			const silent = microphone !== undefined && microphone.peak === 0;
			const hint = "The microphone recorded only silence. Check that your terminal may use it.";
			this.#ctx.ui.notify(silent ? hint : "Nothing was said.", "warning");
		}
	}

	/** Stop without inserting anything. */
	discard(): void {
		if (this.#over) return;
		this.#over = true;
		this.#improving.abort();
		void this.#microphone?.stop();
		this.#transcription?.close();
		for (const release of this.#release) release();
		this.#end();
	}

	async #start(key: string): Promise<void> {
		const terms = chooseTerms(this.#readContext());
		const transcription = new LiveTranscription({ key, terms, onText: () => this.#tui?.requestRender() });
		const microphone = new Microphone(audio => {
			if (this.#phase === "starting") {
				this.#phase = "listening";
				this.#listeningSince = Date.now();
				this.#tui?.requestRender();
			}
			transcription.send(audio);
		});
		this.#transcription = transcription;
		this.#microphone = microphone;
		// Either may fail at any time, and what was said until then is still worth having.
		const problem = await Promise.race([transcription.closed, microphone.ended]);
		if (problem !== undefined) await this.finish(problem);
	}

	#tick(): void {
		if (this.#listeningSince !== undefined && Date.now() - this.#listeningSince >= MAX_MINUTES * 60_000)
			void this.finish(`Dictation ends after ${MAX_MINUTES} minutes.`);
		this.#tui?.requestRender();
	}

	/** Undefined when `text` is to be inserted as it was spoken. */
	async #improve(text: string): Promise<string | undefined> {
		if (!enhancesDictation()) return undefined;
		this.#phase = "improving";
		this.#tui?.requestRender();
		const { signal } = this.#improving;
		const choice = readModelChoice();
		try {
			// Anew, as the agent may have gone on during a long dictation.
			const context = this.#readContext();
			const before = this.#ctx.ui.getEditorText();
			return await enhance(this.#ctx.modelRegistry, text, { context, before, choice, signal });
		} catch (error) {
			if (signal.aborted) return undefined;
			const reason = error instanceof Error ? error.message : String(error);
			const hint = "/voice model chooses another model.";
			this.#ctx.ui.notify(`Inserted as spoken, as ${choice.model} did not help: ${reason}\n${hint}`, "warning");
			return undefined;
		}
	}

	#readContext() {
		return readContext(this.#ctx.cwd, this.#ctx.sessionManager.getBranch());
	}

	#render(width: number, theme: Theme): string[] {
		const draft = wrapTextWithAnsi(this.#transcription?.text ?? "", Math.max(1, width - 2)).slice(-DRAFT_LINES);
		return [
			truncateToWidth(this.#header(theme), width),
			...draft.filter(line => line !== "").map(line => truncateToWidth(`  ${theme.fg("dim", line)}`, width)),
		];
	}

	#header(theme: Theme): string {
		const discard = theme.fg("dim", "esc discards");
		switch (this.#phase) {
			case "starting":
				return `${theme.fg("dim", "○ Starting the microphone…")}  ${discard}`;
			case "listening": {
				const seconds = Math.floor((Date.now() - this.#listeningSince!) / 1000);
				const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
				return `${theme.fg("error", "●")} Listening ${time}  ${theme.fg("dim", `${SHORTCUT} inserts ·`)} ${discard}`;
			}
			case "finishing":
				return `${theme.fg("accent", "●")} Finishing…  ${discard}`;
			case "improving":
				return `${theme.fg("accent", "●")} Improving…  ${theme.fg("dim", `${SHORTCUT} inserts as spoken ·`)} ${discard}`;
		}
	}
}

/** Put `text` where the cursor is, in parts that the editor does not fold up. */
function insert(ui: ExtensionContext["ui"], text: string): void {
	const before = ui.getEditorText();
	let rest = before === "" || /\s$/.test(before) ? text : ` ${text}`;
	while (rest !== "") {
		const [lines] = new RegExp(`^(?:[^\n]*\n){0,${PASTE_LINES}}[^\n]*`).exec(rest)!;
		const space = lines.length > PASTE_LENGTH ? lines.lastIndexOf(" ", PASTE_LENGTH) : -1;
		const end = Math.min(lines.length, space > 0 ? space : PASTE_LENGTH);
		ui.pasteToEditor(rest.slice(0, end));
		rest = rest.slice(end);
	}
}

/** Have the user pick a model whose name has all of `search` in it, and how much it thinks. */
async function chooseModel(ctx: ExtensionContext, search: readonly string[]): Promise<void> {
	const { ui, modelRegistry } = ctx;
	const current = readModelChoice();
	const models = modelRegistry
		.getAvailable()
		.map(model => ({ model, name: `${model.provider}/${model.id}` }))
		.filter(({ name }) => search.every(word => name.toLowerCase().includes(word)))
		// The current one first, then the cheapest.
		.toSorted(
			(a, b) =>
				Number(b.name === current.model) - Number(a.name === current.model) ||
				a.model.cost.output - b.model.cost.output,
		);
	if (models.length === 0) return ui.notify("No available model has that in its name.", "warning");

	const label = ({ model, name }: (typeof models)[number]) =>
		`${name} · $${model.cost.input}/$${model.cost.output}${name === current.model ? " ✓" : ""}`;
	const title = "Model for dictated text, with its price per million tokens";
	const chosen = models.length === 1 ? label(models[0]!) : await ui.select(title, models.map(label));
	const picked = models.find(entry => label(entry) === chosen);
	if (!picked) return;

	const levels = getSupportedThinkingLevels(picked.model).filter(level => level !== "off");
	const thinking = await ui.select(`Thinking of ${picked.name}`, [DEFAULT_THINKING, ...levels]);
	if (thinking === undefined) return;
	const level = levels.find(candidate => candidate === thinking);
	writeModelChoice({ model: picked.name, ...(level === undefined ? {} : { thinking: level }) });
	ui.notify(`Dictated text is improved by ${picked.name}${level === undefined ? "" : `, thinking: ${level}`}.`, "info");
}
