/** Which model makes prompts of dictated text, as chosen with `/voice model`. */

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../json.ts";
import type { ModelChoice } from "../small-model.ts";
import type { ThinkingLevel } from "@earendil-works/pi-ai";

/** The smaller Haiku does not get names right that are only mentioned in the conversation. */
const DEFAULT_CHOICE: ModelChoice = { model: "llm-gateway/claude-code/claude-sonnet-5-6", thinking: "low" };

const LEVELS: readonly string[] = ["minimal", "low", "medium", "high", "xhigh", "max"] satisfies ThinkingLevel[];

const path = () => join(getAgentDir(), "voice.json");

/** What was chosen, or else the default. */
export function readModelChoice(): ModelChoice {
	try {
		const { model, thinking } = JSON.parse(readFileSync(path(), "utf8")) as Record<string, unknown>;
		if (typeof model !== "string") return DEFAULT_CHOICE;
		return {
			model,
			...(typeof thinking === "string" && LEVELS.includes(thinking) ? { thinking: thinking as ThinkingLevel } : {}),
		};
	} catch {
		return DEFAULT_CHOICE;
	}
}

/** Keeps what else is in the file. */
export function writeModelChoice({ model, thinking }: ModelChoice): void {
	let settings: Record<string, unknown> = {};
	try {
		const current: unknown = JSON.parse(readFileSync(path(), "utf8"));
		if (isRecord(current)) settings = current;
	} catch {
		// There is none yet.
	}
	writeFileSync(path(), `${JSON.stringify({ ...settings, model, thinking }, undefined, "\t")}\n`);
}
