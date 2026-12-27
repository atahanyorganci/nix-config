/**
 * Live transcription by ElevenLabs' Scribe v3 Live, straight over its WebSocket:
 * audio goes up as it is recorded, and drafts and final text come back.
 *
 * The text arrives in segments, each made final by a commit. Left to itself the
 * server commits every 36 seconds, wherever that falls, and has been seen to drop
 * most of such a segment. So commits are made here, when the speaker pauses.
 */

const ENDPOINT = "wss://api.elevenlabs.io/v1/speech-to-text/realtime";
const SAMPLE_RATE = 16_000;
/** 16-bit mono. */
export const BYTES_PER_SECOND = SAMPLE_RATE * 2;

/** How much audio a message holds; ElevenLabs advises 0.1 to 1 second. */
const CHUNK_BYTES = BYTES_PER_SECOND / 10;
/** A segment ends with the first pause after this long. */
const PAUSE_AFTER_CHUNKS = 100;
/** A segment ends after this long without one. */
const COMMIT_AFTER_CHUNKS = 250;
/** How long a pause is. */
const PAUSE_CHUNKS = 3;
/** What counts as quiet, relative to the loudest part of the segment. */
const QUIET = 0.08;
/** The server ends the session over a commit of less than 0.3 seconds. */
const LEAST_COMMIT_CHUNKS = 5;
/** For the last text, or for a connection that is only just being made. */
const FINISH_TIMEOUT_MS = 8_000;

export interface LiveTranscriptionOptions {
	key: string;
	/** Words to recognize, at most 100 and 1,000 characters. */
	terms: readonly string[];
	/** Called when `text` has changed. */
	onText: () => void;
}

interface ServerMessage {
	message_type: string;
	text?: string;
	error?: string;
}

export class LiveTranscription {
	/** Settles once the connection is gone, with what went wrong if it was not closed here. */
	readonly closed: Promise<string | undefined>;
	readonly #closing = Promise.withResolvers<string | undefined>();
	readonly #socket: WebSocket;
	readonly #onText: () => void;
	/** Messages from before the session has started. Unset from then on. */
	#waiting: string[] | undefined = [];
	/** Less than a chunk. */
	#rest = Buffer.alloc(0);
	#segments: string[] = [];
	#draft = "";
	/** Commits that have not been answered with their text. */
	#pending = 0;
	#onAnswered: (() => void) | undefined;
	/** The segment being recorded. */
	#chunks = 0;
	#quietChunks = 0;
	#loudest = 0;

	constructor({ key, terms, onText }: LiveTranscriptionOptions) {
		this.#onText = onText;
		this.closed = this.#closing.promise;

		const query = new URLSearchParams({
			model_id: "scribe_v3_live",
			audio_format: `pcm_${SAMPLE_RATE}`,
			// Follows a speaker who changes language within a sentence.
			multilang_mode: "true",
			// Leaves out filler words and false starts.
			no_verbatim: "true",
		});
		for (const term of terms) query.append("keyterms", term);
		this.#socket = new WebSocket(`${ENDPOINT}?${query.toString()}`, { headers: { "xi-api-key": key } });
		this.#socket.addEventListener("message", ({ data }) => this.#receive(JSON.parse(String(data)) as ServerMessage));
		// Says nothing about why; `close` follows.
		this.#socket.addEventListener("error", () => {});
		this.#socket.addEventListener("close", () => {
			this.#closing.resolve("The connection to ElevenLabs was lost.");
			this.#onAnswered?.();
		});
	}

	/** Everything recognized so far, of which the end may still change. */
	get text(): string {
		return [...this.#segments, this.#draft]
			.map(text => text.replaceAll(/[\p{Cc}\s]+/gu, " ").trim())
			.filter(text => text !== "")
			.join(" ");
	}

	/** Add audio, in pieces of any size. */
	send(audio: Buffer): void {
		let rest = Buffer.concat([this.#rest, audio]);
		while (rest.length >= CHUNK_BYTES) {
			this.#sendChunk(rest.subarray(0, CHUNK_BYTES));
			rest = rest.subarray(CHUNK_BYTES);
		}
		this.#rest = rest;
	}

	/** End the recording, resolving once `text` is final or no more of it is to be expected. */
	async finish(): Promise<void> {
		if (this.#rest.length > 0) this.send(Buffer.alloc(CHUNK_BYTES - this.#rest.length));
		if (this.#chunks > 0) {
			while (this.#chunks < LEAST_COMMIT_CHUNKS) this.#sendChunk(Buffer.alloc(CHUNK_BYTES), false);
			this.#commit(Buffer.alloc(0));
		}
		if (this.#pending > 0) {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#onAnswered = resolve;
			const timeout = setTimeout(() => {
				this.#closing.resolve("ElevenLabs did not answer in time.");
				resolve();
			}, FINISH_TIMEOUT_MS);
			await Promise.race([promise, this.closed]);
			clearTimeout(timeout);
		}
		this.close();
	}

	close(): void {
		this.#closing.resolve(undefined);
		this.#socket.close();
	}

	#sendChunk(chunk: Buffer, mayCommit = true): void {
		const volume = volumeOf(chunk);
		this.#loudest = Math.max(this.#loudest, volume);
		this.#quietChunks = volume < this.#loudest * QUIET ? this.#quietChunks + 1 : 0;
		const paused = this.#quietChunks >= PAUSE_CHUNKS && this.#chunks >= PAUSE_AFTER_CHUNKS;
		if (mayCommit && (paused || this.#chunks >= COMMIT_AFTER_CHUNKS)) return this.#commit(chunk);
		this.#chunks++;
		this.#transmit(chunk, false);
	}

	#commit(chunk: Buffer): void {
		this.#pending++;
		this.#chunks = 0;
		this.#quietChunks = 0;
		this.#loudest = 0;
		this.#transmit(chunk, true);
	}

	#transmit(audio: Buffer, commit: boolean): void {
		const message = JSON.stringify({
			message_type: "input_audio_chunk",
			audio_base_64: audio.toString("base64"),
			sample_rate: SAMPLE_RATE,
			commit,
		});
		if (this.#waiting) this.#waiting.push(message);
		else if (this.#socket.readyState === WebSocket.OPEN) this.#socket.send(message);
	}

	#receive({ message_type: type, text = "", error }: ServerMessage): void {
		if (type === "session_started") {
			const waiting = this.#waiting ?? [];
			this.#waiting = undefined;
			for (const message of waiting) this.#socket.send(message);
		} else if (type === "partial_transcript") {
			this.#draft = text;
			this.#onText();
		} else if (type === "committed_transcript") {
			// Each commit is answered with one, which is empty if nothing was said.
			this.#segments.push(text);
			this.#draft = "";
			this.#pending = Math.max(0, this.#pending - 1);
			this.#onText();
			if (this.#pending === 0) this.#onAnswered?.();
		} else if (error !== undefined) this.#closing.resolve(describeError(type, error));
	}
}

function volumeOf(chunk: Buffer): number {
	let sum = 0;
	for (let i = 0; i + 1 < chunk.length; i += 2) sum += chunk.readInt16LE(i) ** 2;
	return Math.sqrt(sum / (chunk.length / 2));
}

function describeError(type: string, error: string): string {
	switch (type) {
		case "auth_error":
			// The server says the same for a wrong key and one that may not do this.
			return "ElevenLabs does not accept ELEVENLABS_API_KEY. The key needs the Speech to Text permission.";
		case "quota_exceeded":
			return "The ElevenLabs quota is used up.";
		default:
			return `ElevenLabs: ${error}`;
	}
}
