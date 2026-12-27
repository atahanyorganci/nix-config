/** What there is to go by in understanding dictated text: the project's instructions and the last few exchanges. */

import { getAgentDir, loadProjectContextFiles } from "@earendil-works/pi-coding-agent";
import { basename } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

/** What the user said and what the agent answered in the end. */
const EXCHANGES = 3;
/** Longer messages lose their middle. */
const MAX_MESSAGE_LENGTH = 2_000;
const MAX_INSTRUCTIONS_LENGTH = 8_000;

export interface Message {
	role: "user" | "assistant";
	text: string;
}

export interface VoiceContext {
	project: string;
	/** `AGENTS.md` and the like, as Pi finds them. */
	instructions: string;
	messages: Message[];
}

export function readContext(cwd: string, branch: readonly SessionEntry[]): VoiceContext {
	const files = loadProjectContextFiles({ cwd, agentDir: getAgentDir() });
	return {
		project: basename(cwd),
		instructions: files
			.map(({ content }) => content.trim())
			.join("\n\n")
			.slice(0, MAX_INSTRUCTIONS_LENGTH),
		messages: lastExchanges(branch),
	};
}

export function lastExchanges(branch: readonly SessionEntry[]): Message[] {
	const messages: Message[] = [];
	for (const entry of branch) {
		if (entry.type !== "message" || (entry.message.role !== "user" && entry.message.role !== "assistant")) continue;
		const { role, content } = entry.message;
		// Neither thinking nor tool calls.
		const parts =
			typeof content === "string" ? [content] : content.map(part => (part.type === "text" ? part.text : ""));
		const text = parts.join("\n").trim();
		if (text === "") continue;
		// What the agent says between its tool calls gives way to its answer.
		if (role === "assistant" && messages.at(-1)?.role === "assistant") messages.pop();
		messages.push({ role, text: withoutMiddle(text) });
	}
	const starts = messages.flatMap(({ role }, i) => (role === "user" ? [i] : []));
	return messages.slice(starts.at(-EXCHANGES) ?? 0);
}

/** A message starts with what it is about, and ends with what it concludes or asks. */
function withoutMiddle(text: string): string {
	if (text.length <= MAX_MESSAGE_LENGTH) return text;
	const half = MAX_MESSAGE_LENGTH / 2;
	return `${text.slice(0, half).trimEnd()} […] ${text.slice(-half).trimStart()}`;
}
