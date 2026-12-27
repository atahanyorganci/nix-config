/** Small jobs for a small model: cheap, and fast enough to wait for. */

import type { ThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface ModelChoice {
	/** `provider/id`, of which the id may contain slashes, too. */
	model: string;
	/** Left to the model when unset. */
	thinking?: ThinkingLevel;
}

export const SMALL_MODEL: ModelChoice = { model: "llm-gateway/claude-code/claude-haiku-5-5" };

const MAX_ERROR_LENGTH = 160;

export interface SmallModelRequest {
	instructions: string;
	input: string;
	signal: AbortSignal;
	/** `SMALL_MODEL` otherwise. */
	choice?: ModelChoice;
}

/** The model's reply. Throws an error that says why when it gives none, or not all of it. */
export async function askSmallModel(
	registry: ExtensionContext["modelRegistry"],
	{ instructions, input, signal, choice = SMALL_MODEL }: SmallModelRequest,
): Promise<string> {
	const slash = choice.model.indexOf("/");
	const model = registry.find(choice.model.slice(0, slash), choice.model.slice(slash + 1));
	if (!model) throw new Error("the model is not available");
	const { stopReason, errorMessage, content } = await registry
		.streamSimple(
			model,
			{ systemPrompt: instructions, messages: [{ role: "user", content: input, timestamp: Date.now() }] },
			{ signal, ...(choice.thinking === undefined ? {} : { reasoning: choice.thinking }) },
		)
		.result();
	if (signal.aborted) throw new Error("it took too long");
	if (stopReason === "length") throw new Error("the reply was cut off");
	if (stopReason !== "stop") throw new Error(errorMessage === undefined ? "it failed" : readableError(errorMessage));
	return content.map(part => (part.type === "text" ? part.text : "")).join("");
}

/** Providers wrap what they have to say in JSON. */
function readableError(message: string): string {
	const [, inner] = /"message":\s*"((?:[^"\\]|\\.)*)"/.exec(message) ?? [];
	const text = (inner ?? message).replaceAll(/\s+/g, " ");
	return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH - 1)}…` : text;
}
