import { expect, it, vi } from "vitest";
import extension from "../src/extension.ts";

it("registers every tool, provider and command with Pi", () => {
	const registerTool = vi.fn();
	const registerProvider = vi.fn();
	const registerCommand = vi.fn();
	extension({
		registerTool,
		registerProvider,
		registerCommand,
		registerShortcut: vi.fn(),
		registerFlag: vi.fn(),
		registerMessageRenderer: vi.fn(),
		on: vi.fn(),
	} as never);

	expect(registerTool.mock.calls.map(([tool]) => tool.name)).toEqual([
		"context7",
		"fetch_content",
		"web_search",
		"bash",
		"job_list",
		"job_read",
		"job_stop",
	]);
	expect(registerProvider.mock.calls.map(([provider]) => provider.id)).toEqual(["llm-gateway"]);
	expect(new Set(registerCommand.mock.calls.map(([name]) => name))).toEqual(
		new Set(["context", "fast", "job", "usage", "voice"]),
	);
});
