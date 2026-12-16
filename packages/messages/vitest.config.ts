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
					maxWorkers: 16,
					sequence: { groupOrder: 0 },
				},
			},
			// The core's heavy runs, on the core's own Worker, apart, as the server isolates its heavy
			// files: the property test of what a name is owed (invariant.test.ts) and the catch-up of a
			// board of 100,000 entries (large-board.test.ts). Measured locally on 2026-12-10, the property
			// took 29 s and the large board 5 s; CI runs 10 to 15 times slower (ci-timeouts), so each test
			// has 15 minutes, about twice the slowest CI should take.
			{
				plugins: [
					cloudflareTest({
						experimental: { newConfig: { configPath: "./test/core/cloudflare.config.ts" } },
					}),
					aSlotForEveryFile,
				],
				test: {
					name: "core-heavy",
					include: ["test/core-heavy/**/*.test.ts"],
					setupFiles: ["./test/core/setup.ts"],
					maxWorkers: 3,
					testTimeout: 900_000,
					sequence: { groupOrder: 1 },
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
					maxWorkers: 13,
					sequence: { groupOrder: 3 },
				},
			},
			// The core beside the published 0.9.1 (test/core-091/worker.ts): a board's tables moved
			// between the two codes, and 0.9.1's core calling this code's stores. A project of its own,
			// so 0.9.1 isn't in the core's main module, which every core test would pay for. Its slowest
			// test, the invariant property's pinned seeds played on both codes, took 19 s locally.
			{
				plugins: [
					cloudflareTest({
						experimental: { newConfig: { configPath: "./test/core-091/cloudflare.config.ts" } },
					}),
					aSlotForEveryFile,
				],
				test: {
					name: "core-091",
					include: ["test/core-091/**/*.test.ts"],
					setupFiles: ["./test/core-091/setup.ts"],
					maxWorkers: 4,
					testTimeout: 600_000,
					sequence: { groupOrder: 2 },
				},
			},
			// The published 0.9.1 edge in front of this code's core (test/edge-091/worker.ts), as a
			// deployment whose cores moved first runs until its edge deploys. A project of its own, so
			// 0.9.1 isn't in the edge's main module.
			{
				plugins: [
					cloudflareTest({
						experimental: { newConfig: { configPath: "./test/edge-091/cloudflare.config.ts" } },
					}),
					aSlotForEveryFile,
				],
				test: {
					name: "edge-091",
					include: ["test/edge-091/**/*.test.ts"],
					setupFiles: ["./test/edge-091/setup.ts"],
					maxWorkers: 3,
					sequence: { groupOrder: 4 },
				},
			},
			// This code's edge, with this code's Messages mount, in front of the published 0.10.0 cores
			// (test/edge-0100/worker.ts), as production runs from the edge's deploy until each workspace's
			// cores are moved. A project of its own, so 0.10.0 isn't in the edge's main module.
			{
				plugins: [
					cloudflareTest({
						experimental: { newConfig: { configPath: "./test/edge-0100/cloudflare.config.ts" } },
					}),
					aSlotForEveryFile,
				],
				test: {
					name: "edge-0100",
					include: ["test/edge-0100/**/*.test.ts"],
					setupFiles: ["./test/edge-0100/setup.ts"],
					maxWorkers: 3,
					sequence: { groupOrder: 4 },
				},
			},
			// The core beside the published 0.11.4 (test/core-0114/worker.ts), which production runs before
			// this code: a board moved to it and back, as a rollback leaves it.
			{
				plugins: [
					cloudflareTest({
						experimental: { newConfig: { configPath: "./test/core-0114/cloudflare.config.ts" } },
					}),
					aSlotForEveryFile,
				],
				test: {
					name: "core-0114",
					include: ["test/core-0114/**/*.test.ts"],
					setupFiles: ["./test/core-0114/setup.ts"],
					maxWorkers: 3,
					sequence: { groupOrder: 4 },
				},
			},
			// The published 0.11.4 edge in front of this code's core (test/edge-0114/worker.ts), as
			// production runs while its cores have moved and its edge hasn't.
			{
				plugins: [
					cloudflareTest({
						experimental: { newConfig: { configPath: "./test/edge-0114/cloudflare.config.ts" } },
					}),
					aSlotForEveryFile,
				],
				test: {
					name: "edge-0114",
					include: ["test/edge-0114/**/*.test.ts"],
					setupFiles: ["./test/edge-0114/setup.ts"],
					maxWorkers: 3,
					sequence: { groupOrder: 4 },
				},
			},
			// The domain is Effect and the contract's types, with no Workers API, so its tests run on
			// Node.
			{
				test: {
					name: "domain",
					include: ["test/domain/**/*.test.ts"],
					environment: "node",
					sequence: { groupOrder: 5 },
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
					sequence: { groupOrder: 5 },
				},
			},
			// The throwaway deploy's helpers (dev/throwaway.ts) run on Node, as the deploy and its teardown
			// do; nothing here reaches an account.
			{
				test: {
					name: "dev",
					include: ["test/dev/**/*.test.ts"],
					environment: "node",
					sequence: { groupOrder: 5 },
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
					sequence: { groupOrder: 6 },
				},
			},
		],
	},
});
