import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import type { TestProject } from "vitest/node";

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

/**
 * Keeps a test's console off the channel its runtime reports to vitest on (`disableConsoleIntercept`),
 * and refuses, as vitest loads the config, a Workers project that puts it back.
 *
 * Intercepted, each line is a call the runtime waits on before it says its file is finished. The pool
 * holds a line logged in a store until the runtime's next message, so one logged after the last, as a
 * store's alarm does when it fires while its file ends, is waited on for good: the file's results are
 * printed and the run never ends. That held three runs on GitHub for hours in December 2026. The pool
 * sends such a line itself from 1.4.11, but vitest then fails the run if the line is still on its way
 * as the file ends. Left to the runtime, a line is printed as it is logged, without its test's name.
 */
const consoleOffTheChannel = {
	name: "console-off-the-channel",
	configureVitest({ project }: { readonly project: TestProject }) {
		if (!project.config.disableConsoleIntercept) {
			throw new Error(
				`The ${project.name} project intercepts its tests' console, so a line a store logs as its file ends can stop the run from ever ending. ` +
					"Set disableConsoleIntercept in vitest.config.ts.",
			);
		}
	},
};

export default defineConfig({
	test: {
		disableConsoleIntercept: true,
		projects: [
			// The edge and the store together in the Workers runtime, as a deployment composes them
			// (test/service/worker.ts): every request crosses the handler and a real Durable Object.
			{
				plugins: [
					cloudflareTest({
						experimental: { newConfig: { configPath: "./test/service/cloudflare.config.ts" } },
					}),
					aSlotForEveryFile,
					consoleOffTheChannel,
				],
				test: {
					name: "service",
					include: ["test/service/**/*.test.ts"],
					setupFiles: ["./test/service/setup.ts"],
					maxWorkers: 26,
					// What a store does by itself comes a moment after the call that asked for it.
					expect: { poll: { timeout: 4000 } },
					testTimeout: 60_000,
					sequence: { groupOrder: 0 },
				},
			},
			// The same Worker, deployed without the flag a signature is checked with.
			{
				plugins: [
					cloudflareTest({
						experimental: { newConfig: { configPath: "./test/flagless/cloudflare.config.ts" } },
					}),
					aSlotForEveryFile,
					consoleOffTheChannel,
				],
				test: {
					name: "flagless",
					include: ["test/flagless/**/*.test.ts"],
					maxWorkers: 2,
					testTimeout: 15_000,
					sequence: { groupOrder: 2 },
				},
			},
			// The bytes, the keys and the contract's documents, on Node.
			{
				test: {
					name: "domain",
					include: ["test/domain/**/*.test.ts"],
					environment: "node",
					sequence: { groupOrder: 1 },
				},
			},
			// Self-hosted Loopback with Connect in it, as Vite's dev server serves it on a free port
			// (test/e2e/setup.ts): every call over a real socket. `pnpm test` runs it after the rest.
			{
				test: {
					name: "e2e",
					include: ["test/e2e/**/*.test.ts"],
					environment: "node",
					globalSetup: ["./test/e2e/setup.ts"],
					// Everything it waits for takes several calls over real sockets.
					expect: { poll: { timeout: 10_000 } },
					testTimeout: 60_000,
					hookTimeout: 90_000,
					sequence: { groupOrder: 3 },
				},
			},
			// The architecture rules read the source with the TypeScript compiler, so on Node.
			{
				test: {
					name: "arch",
					include: ["test/arch/**/*.test.ts"],
					environment: "node",
					testTimeout: 30_000,
					sequence: { groupOrder: 1 },
				},
			},
		],
	},
});
