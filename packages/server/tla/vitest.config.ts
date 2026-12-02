import { defineConfig } from "vitest/config";

/**
 * The core's models (README.md), apart from its tests: `pnpm test:tla`. They run on Node, as the model
 * checker is WebAssembly, and no Worker runtime is needed. Each check runs to its end in one call, so
 * a test's time is its check's: the largest takes some seconds.
 */
export default defineConfig({
	// To run the models on another build of the checker, as a newer release before it is pinned:
	// EVERYSTATE=/path/to/everystate/wasm/everystate.mjs pnpm test:tla
	resolve: {
		alias: process.env["EVERYSTATE"] === undefined ? {} : { everystate: process.env["EVERYSTATE"] },
	},
	test: {
		name: "tla",
		root: import.meta.dirname,
		include: ["*.test.ts"],
		environment: "node",
		testTimeout: 120_000,
	},
});
