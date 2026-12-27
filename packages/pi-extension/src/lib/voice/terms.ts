/**
 * The words that speech recognition listens for. Without them, it turns
 * `pi-extension` into "pig extension". What was just talked about matters most,
 * then the project, then what is said about any.
 */

import { basename } from "node:path";
import type { VoiceContext } from "./context.ts";

/** What Scribe v3 Live accepts. */
const MAX_TERMS = 100;
const MAX_CHARACTERS = 1_000;
const MAX_TERM_LENGTH = 50;

const COMMON = `
	bash, tool, refactor, commit, push, pull request, branch, merge, rebase, diff, test, build, deploy, lint, debug, bug,
	API, CLI, JSON, YAML, regex, timeout, session, token, TypeScript, JavaScript, Python, Rust, Node, npm, pnpm, vitest,
	GitHub, Docker, README, Nix, NixOS, flake, nix flake check, Home Manager, Claude, GPT, extension, prompt, agent
`
	.split(",")
	.map(term => term.trim());

export function chooseTerms({ project, instructions, messages }: VoiceContext): string[] {
	return selectTerms([
		// The latest first.
		...messages.toReversed().flatMap(({ text }) => namesIn(text)),
		project,
		...namesIn(instructions),
		...COMMON,
	]);
}

/** What is written `like this`. */
function namesIn(text: string): string[] {
	return [...text.matchAll(/`([^`\n]+)`/g)].flatMap(([, code]) => {
		// Nobody says the path to a file.
		const name = /^[\w@.~-]*\/[\w@./-]+$/.test(code!) ? basename(code!) : code!;
		// Names and short commands, not code, options or numbers.
		return /^[a-z][\w.-]{2,}(?: [a-z][\w.-]*){0,2}$/i.test(name) ? [name] : [];
	});
}

/** As many of `terms` as are allowed, the first ones first. */
export function selectTerms(terms: readonly string[]): string[] {
	const selected = new Map<string, string>();
	let characters = 0;
	for (const term of terms) {
		const key = term.toLowerCase();
		if (term === "" || term.length > MAX_TERM_LENGTH || selected.has(key)) continue;
		if (selected.size === MAX_TERMS || characters + term.length > MAX_CHARACTERS) break;
		selected.set(key, term);
		characters += term.length;
	}
	return [...selected.values()];
}
