import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import type { TestProject } from "vitest/node";

/**
 * How the Workers projects run, as the server's do (packages/server/vitest.config.ts, which says why):
 * every runtime of a Workers project starts at once, so `maxWorkers` is above its number of test
 * files, which `aSlotForEveryFile` holds it to, and each runs in a group of its own, before the
 * projects that run on Node.
 */

/**
 * Refuses, as vitest loads the config, a Workers project with as many test files as `maxWorkers`, or
 * more, counting the files it matches as vitest globs them: one of them would start in a runtime late.
 * The server's own guard, copied, since a config can't import another package's.
 */
const aSlotForEveryFile = {
	name: "a-slot-for-every-file",
	async configureVitest({ project }: { readonly project: TestProject }) {
		const { testFiles } = await project.globTestFiles();
		const { maxWorkers } = project.config;

		if (testFiles.length >= maxWorkers) {
			throw new Error(
				`The ${project.name} project has ${testFiles.length} test files and maxWorkers ${maxWorkers}. ` +
					`Raise its maxWorkers in vitest.config.ts past ${testFiles.length}, so every one of its runtimes starts at once.`,
			);
		}
	},
};

export default defineConfig({
	test: {
		projects: [
			// The stores run in the Workers runtime, as real Durable Objects with their own SQLite, called
			// through a binding (test/core/worker.ts).
			{
				plugins: [
					cloudflareTest({
						experimental: { newConfig: { configPath: "./test/core/cloudflare.config.ts" } },
					}),
					aSlotForEveryFile,
				],
				test: {
					name: "core",
					include: ["test/core/**/*.test.ts"],
					setupFiles: ["./test/core/setup.ts"],
					maxWorkers: 13,
					sequence: { groupOrder: 0 },
				},
			},
			// The edge runs in the Workers runtime too, as the development edge deploys it (dev/worker.ts):
			// every request a test sends crosses the server's edge and its gate, Messages' mount, its
			// binding to the core, and the stores.
			{
				plugins: [
					cloudflareTest({
						experimental: { newConfig: { configPath: "./test/edge/cloudflare.config.ts" } },
					}),
					aSlotForEveryFile,
				],
				test: {
					name: "edge",
					include: ["test/edge/**/*.test.ts"],
					setupFiles: ["./test/edge/setup.ts"],
					maxWorkers: 11,
					sequence: { groupOrder: 1 },
				},
			},
			// The domain is Effect and the contract's types, with no Workers API, so its tests run on
			// Node.
			{
				test: {
					name: "domain",
					include: ["test/domain/**/*.test.ts"],
					environment: "node",
					sequence: { groupOrder: 2 },
				},
			},
			// The architecture rules read the source with the TypeScript compiler and the file system,
			// which workerd has neither of, so they run on Node.
			{
				test: {
					name: "arch",
					include: ["test/arch/**/*.test.ts"],
					environment: "node",
					testTimeout: 30_000,
					sequence: { groupOrder: 2 },
				},
			},
			// The throwaway deploy's helpers (dev/throwaway.ts) run on Node, as the deploy and its teardown
			// do; nothing here reaches an account.
			{
				test: {
					name: "dev",
					include: ["test/dev/**/*.test.ts"],
					environment: "node",
					sequence: { groupOrder: 2 },
				},
			},
			// The development edge end to end, as Vite's dev server serves it locally, which the
			// project's global setup starts and stops (test/e2e/setup.ts), on a free port: agents' MCP
			// clients on Node, every call over a real socket. `pnpm test` runs it on its own, after the
			// other projects have passed; `pnpm test:e2e` runs it alone.
			{
				test: {
					name: "e2e",
					include: ["test/e2e/**/*.test.ts"],
					environment: "node",
					globalSetup: ["./test/e2e/setup.ts"],
					testTimeout: 60_000,
					hookTimeout: 90_000,
					sequence: { groupOrder: 3 },
				},
			},
		],
	},
});
