/** Reading the log a command writes, while it is still being written. */

import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateTail } from "@earendil-works/pi-coding-agent";
import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { cleanOutput } from "./job.ts";
import type { FileHandle } from "node:fs/promises";

export interface LogExcerpt {
	text: string;
	/** Whether output before `text` was left out. */
	truncated: boolean;
	/** Where the log ended, to read from next time. */
	end: number;
	/** Whether the log is gone. */
	missing: boolean;
}

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/** Hand over all of a log, piece by piece. */
export async function streamLog(path: string, onData: (data: Buffer) => void): Promise<void> {
	try {
		for await (const chunk of createReadStream(path)) onData(chunk as Buffer);
	} catch (error) {
		if (!isMissing(error)) throw error;
	}
}

/**
 * The last `lines` lines of a log, or of what follows byte `from`, within the
 * limits Pi sets for tool output.
 */
export async function readLog(path: string, lines: number, from = 0): Promise<LogExcerpt> {
	let file: FileHandle;
	try {
		file = await open(path, "r");
	} catch (error) {
		if (!isMissing(error)) throw error;
		return { text: "", truncated: false, end: from, missing: true };
	}
	try {
		const { size } = await file.stat();
		// Escapes are stripped later, so read more than may be shown.
		const start = Math.max(from, size - 4 * DEFAULT_MAX_BYTES);
		const buffer = Buffer.alloc(Math.max(0, size - start));
		const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
		const end = start + completeLength(buffer.subarray(0, bytesRead));
		let text = buffer.toString("utf8", 0, end - start);
		// The first line is likely cut in half when reading starts mid-way.
		if (start > from) text = text.slice(text.indexOf("\n") + 1);

		const result = truncateTail(cleanOutput(text).trimEnd(), {
			maxLines: Math.min(Math.max(1, Math.floor(lines)), DEFAULT_MAX_LINES),
			maxBytes: DEFAULT_MAX_BYTES,
		});
		return { text: result.content, truncated: result.truncated || start > from, end, missing: false };
	} finally {
		await file.close();
	}
}

/** The length of `data` without a UTF-8 character cut off at its end. */
function completeLength(data: Buffer): number {
	for (let back = 1; back <= Math.min(3, data.length); back++) {
		const byte = data[data.length - back]!;
		if ((byte & 0b1100_0000) === 0b1000_0000) continue; // inside a character
		const size = byte >= 0b1111_0000 ? 4 : byte >= 0b1110_0000 ? 3 : byte >= 0b1100_0000 ? 2 : 1;
		return size > back ? data.length - back : data.length;
	}
	return data.length;
}
