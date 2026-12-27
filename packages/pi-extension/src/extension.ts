import { registerJobs } from "./jobs.ts";
import { llmGatewayProvider } from "./providers/llm-gateway.ts";
import { context7 } from "./tools/context7.ts";
import { fetchContent } from "./tools/fetch-content.ts";
import { webSearch } from "./tools/web-search.ts";
import { registerModelProfile } from "./tui/model-profile.ts";
import { registerUsage } from "./tui/usage.ts";
import { registerVoice } from "./tui/voice.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * The extension Pi loads: every tool, provider and TUI feature is registered here.
 */
export default function extension(pi: ExtensionAPI): void {
	pi.registerTool(context7);
	pi.registerTool(fetchContent);
	pi.registerTool(webSearch);
	pi.registerProvider(llmGatewayProvider);
	registerJobs(pi);
	registerModelProfile(pi);
	registerUsage(pi);
	registerVoice(pi);
}
