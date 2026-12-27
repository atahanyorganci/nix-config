/** Recording the default microphone with ffmpeg, as 16 kHz 16-bit mono. */

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";

const ffmpeg = () => process.env.PI_VOICE_FFMPEG ?? "ffmpeg";
/** For the last audio to come through once recording was told to stop. */
const STOP_TIMEOUT_MS = 2_000;

const INPUT =
	process.platform === "darwin" ? ["-f", "avfoundation", "-i", ":default"] : ["-f", "pulse", "-i", "default"];

export class Microphone {
	/** Settles once recording has ended, with what went wrong if it was not stopped here. */
	readonly ended: Promise<string | undefined>;
	/** The highest sample so far. A microphone that Pi may not use records zeros. */
	peak = 0;
	readonly #process: ChildProcess;
	#stopped = false;

	constructor(onAudio: (audio: Buffer) => void) {
		const output = ["-f", "s16le", "-ar", "16000", "-ac", "1", "-flush_packets", "1", "pipe:1"];
		const child = spawn(ffmpeg(), ["-hide_banner", "-loglevel", "error", ...INPUT, ...output], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		this.#process = child;
		child.stdout.on("data", (audio: Buffer) => {
			for (let i = 0; i + 1 < audio.length; i += 2) this.peak = Math.max(this.peak, Math.abs(audio.readInt16LE(i)));
			onAudio(audio);
		});
		let errors = "";
		child.stderr.on("data", (data: Buffer) => (errors += String(data)));
		this.ended = new Promise(resolve => {
			child.once("error", error => {
				const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
				resolve(missing ? "Recording needs ffmpeg, which is not installed." : error.message);
			});
			child.once("close", () => {
				const reason = errors.trim().split("\n").at(-1);
				resolve(this.#stopped ? undefined : `Recording failed${reason ? `: ${reason}` : ""}.`);
			});
		});
	}

	/** Resolves once all that was recorded has been handed over. */
	async stop(): Promise<void> {
		this.#stopped = true;
		this.#process.kill("SIGINT");
		const timeout = setTimeout(() => this.#process.kill("SIGKILL"), STOP_TIMEOUT_MS);
		await this.ended;
		clearTimeout(timeout);
	}
}
