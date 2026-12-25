import { defineConfig } from "rolldown";

/**
 * Bundle the single Pi extension into one self-contained file under `dist`.
 *
 * Pi loads extensions straight from disk and resolves no dependencies of its
 * own beyond the packages it injects, so anything else has to be inlined.
 * Bundling also keeps the shipped artifact a handful of files rather than a
 * `node_modules` tree, whose symlinks break once copied into the Nix store.
 */

// Pi injects these at load time. Inlining them would ship a second copy of
// the SDK, whose classes fail instanceof checks against the objects pi hands
// to the extension. Everything else is inlined, which is rolldown's default.
const EXTERNAL = [/^@earendil-works\//, "typebox"];

export default defineConfig({
	input: { index: "src/extension.ts" },
	platform: "node" as const,
	external: EXTERNAL,
	output: {
		dir: "dist",
		format: "esm" as const,
		entryFileNames: "index.js",

		// Everything the entry reaches, static or dynamic, ends up in its own
		// file. With one entry this cannot merge unrelated extensions together.
		inlineDynamicImports: true,

		// A stack trace pointing into a bundle is unreadable without this, and pi
		// parses the source rather than serving it, so size costs nothing.
		sourcemap: true,
		minify: false,
	},
});
