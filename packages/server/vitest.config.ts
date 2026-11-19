import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		projects: [
			{
				plugins: [
					cloudflareTest({
						experimental: { newConfig: { configPath: "./test/core/cloudflare.config.ts" } },
						// The people's stores, bound only so a test can count them
						// (`listDurableObjectIds`): the core reaches them through its own exports.
						miniflare: { durableObjects: { PERSON_STORES: "Person" } },
					}),
				],
				test: {
					name: "workers",
					// The token gate compares digests with `crypto.subtle.timingSafeEqual`, which only the
					// Workers runtime has, so its test runs here with the core's.
					include: ["test/core/**/*.test.ts", "test/edge/gates.test.ts"],
					exclude: ["test/arch/**"],
					setupFiles: ["./test/core/setup.ts"],
					// A runtime that has run one test file can crash starting the next (the pool's
					// connection to workerd closes with 1009, "Message is too large") once their module
					// graphs are large enough. With a slot for every file, no file starts in a runtime
					// another has used. Raise this past the number of test files as they grow.
					maxWorkers: 32,
				},
			},
			// The edge's HTTP surface runs in the Workers runtime, against the edge and the core in one
			// Worker (test/edge/worker.ts), as a deployment composes them.
			{
				plugins: [
					cloudflareTest({
						experimental: { newConfig: { configPath: "./test/edge/cloudflare.config.ts" } },
						// The people's stores, bound only so a test can count them
						// (`listDurableObjectIds`): the core reaches them through its own exports.
						miniflare: { durableObjects: { PERSON_STORES: "Person" } },
					}),
				],
				test: {
					name: "edge-workers",
					include: [
						"test/edge/admit.test.ts",
						"test/edge/caching.test.ts",
						"test/edge/cors.test.ts",
						"test/edge/departure.test.ts",
						"test/edge/events.test.ts",
						"test/edge/http.test.ts",
						"test/edge/mcp.test.ts",
						"test/edge/nocore.test.ts",
						"test/edge/people.test.ts",
						"test/edge/removal.test.ts",
						"test/edge/routing.test.ts",
						"test/edge/sockets.test.ts",
						"test/edge/tasks.test.ts",
					],
					setupFiles: ["./test/edge/setup.ts"],
					// A slot for every file, as the core's project has, and the same number, so the two
					// share a group.
					maxWorkers: 32,
				},
			},
			// The edge's modules use no Workers API (jose runs on Node too), so their tests run on Node.
			{
				test: {
					name: "edge",
					include: ["test/edge/**/*.test.ts"],
					// The ones that need the Workers runtime run in a project of theirs.
					exclude: [
						"test/edge/admit.test.ts",
						"test/edge/caching.test.ts",
						"test/edge/cors.test.ts",
						"test/edge/departure.test.ts",
						"test/edge/events.test.ts",
						"test/edge/gates.test.ts",
						"test/edge/http.test.ts",
						"test/edge/mcp.test.ts",
						"test/edge/nocore.test.ts",
						"test/edge/people.test.ts",
						"test/edge/removal.test.ts",
						"test/edge/routing.test.ts",
						"test/edge/sockets.test.ts",
						"test/edge/tasks.test.ts",
					],
					environment: "node",
					// With the architecture rules' group: both take the default number of workers.
					sequence: { groupOrder: 1 },
				},
			},
			// The release check reads an install from the file system, with nothing but Node.
			{
				test: {
					name: "release",
					include: ["test/release/**/*.test.ts"],
					environment: "node",
					// With the edge's Node tests: both take the default number of workers.
					sequence: { groupOrder: 1 },
				},
			},
			// The architecture rules read the source with the TypeScript compiler and the file system,
			// which workerd has neither of, so they run on Node. ArchUnitTS registers its matchers on
			// the global `expect`, so this project has globals.
			{
				test: {
					name: "arch",
					include: ["test/arch/**/*.test.ts"],
					environment: "node",
					globals: true,
					testTimeout: 30_000,
					// Its own group, since it takes the default number of workers and the workers project
					// does not.
					sequence: { groupOrder: 1 },
				},
			},
		],
	},
});
