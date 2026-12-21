import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import type { TestProject } from "vitest/node";

/**
 * How the Workers projects run, measured under load in the gate task's report (task-gate-report.md):
 *
 * - Every runtime is fed its module graph by this one Node process, and every call a test makes into
 *   a store or the core's entrypoint asks it something too: the pool imports the Worker's main
 *   module again on each call. While a project's runtimes take their graphs, tests running beside
 *   them wait on it for every call, so each project runs in a group of its own, its tests only once
 *   every runtime of the group has its graph.
 * - All of a project's runtimes start at once: `maxWorkers` is above its number of test files. A
 *   runtime started after its project's graph is transformed is sent the whole graph in one message,
 *   which workerd refuses past 32 MiB, closing the pool's connection with 1009, "Message is too
 *   large": the edge's was 39 MB and the core's 27 MB when measured. `aSlotForEveryFile` refuses to
 *   run a project whose test files reach its `maxWorkers`: raise it past them as they grow.
 * - The core's tests are two projects, so that no more than half of them run their calls at once.
 */

/**
 * Refuses, as vitest loads the config, a Workers project with as many test files as `maxWorkers`, or
 * more, counting the files it matches as vitest globs them: one of them would start in a runtime late.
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

const coreProject = (
	name: string,
	groupOrder: number,
	files: { readonly include: Array<string>; readonly exclude: Array<string> },
) => ({
	plugins: [
		cloudflareTest({
			experimental: { newConfig: { configPath: "./test/core/cloudflare.config.ts" } },
			// The people's stores, bound only so a test can count them
			// (`listDurableObjectIds`): the core reaches them through its own exports. The rooms are
			// bound for the room's own tests, which admit a socket as its parent store will.
			miniflare: { durableObjects: { PERSON_STORES: "Person", ROOMS: "Room" } },
		}),
		aSlotForEveryFile,
		consoleOffTheChannel,
	],
	test: {
		name,
		include: files.include,
		exclude: ["test/arch/**", ...files.exclude],
		setupFiles: ["./test/core/setup.ts"],
		maxWorkers: 32,
		sequence: { groupOrder },
	},
});

/**
 * The Worker that takes the tail of the edge's test Worker in the `upload-workers` project: it keeps
 * how each call to a core's entrypoint ended, the core's own and a test's subclasses of it, and each
 * call to a thread's room, a facet of a person's store (`Room`), by its method, `fetch` for a
 * socket's upgrade and the handler's name for a hibernatable socket's event (`webSocketClose`), its
 * outcome and the exceptions the runtime logged for it, and answers them,
 * oldest first, to `GET /` (`?clear` empties them first, after reading). Every other invocation's
 * tail, the pool's own and the stores' included, it lets go.
 */
const CORE_TAIL = `
const ended = [];
const CORES = new Set(["Core", "HookedCore", "MisplacedCore", "DyingSocketsCore", "Room"]);
export default {
	tail(events) {
		for (const event of events) {
			const socketEvent = event.event?.getWebSocketEvent?.webSocketEventType;
			const method =
				event.event?.rpcMethod ??
				(event.event?.request === undefined ? undefined : "fetch") ??
				(socketEvent === undefined
					? undefined
					: "webSocket" + socketEvent[0].toUpperCase() + socketEvent.slice(1));

			if (CORES.has(event.entrypoint) && method !== undefined) {
				ended.push({
					method,
					outcome: event.outcome,
					exceptions: (event.exceptions ?? []).map((exception) => exception.message),
				});
			}
		}
	},
	fetch(request) {
		const answer = Response.json(ended);
		if (new URL(request.url).searchParams.has("clear")) {
			ended.length = 0;
		}
		return answer;
	},
};
`;

/** A project for tests of the joined signature, in a Worker with these flags and nothing bound. */
const compositeProject = (
	name: string,
	compatibilityFlags: Array<string>,
	include: Array<string>,
) => ({
	plugins: [
		cloudflareTest({ miniflare: { compatibilityDate: "2026-10-19", compatibilityFlags } }),
		aSlotForEveryFile,
		consoleOffTheChannel,
	],
	test: {
		name,
		include,
		// With the log's: none asks anything of a store. Vitest runs a group only where its projects all
		// have one `maxWorkers`.
		maxWorkers: 4,
		sequence: { groupOrder: 3 },
	},
});

export default defineConfig({
	test: {
		disableConsoleIntercept: true,
		projects: [
			// The core's test files from a to l, and the token gate's, which compares digests with
			// `crypto.subtle.timingSafeEqual`, which only the Workers runtime has.
			coreProject("workers-a-l", 1, {
				include: ["test/core/[a-l]*.test.ts", "test/edge/gates.test.ts"],
				exclude: [],
			}),
			// Every other test file of the core's.
			coreProject("workers-m-z", 2, {
				include: ["test/core/**/*.test.ts"],
				exclude: ["test/core/[a-l]*.test.ts"],
			}),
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
					aSlotForEveryFile,
					consoleOffTheChannel,
				],
				test: {
					name: "edge-workers",
					include: [
						"test/edge/admit.test.ts",
						"test/edge/claude-code-replies.test.ts",
						"test/edge/codex-box.test.ts",
						"test/edge/audience-people.test.ts",
						"test/edge/bodies.test.ts",
						"test/edge/caching.test.ts",
						"test/edge/core-exports.test.ts",
						"test/edge/cors.test.ts",
						"test/edge/departure.test.ts",
						"test/edge/events.test.ts",
						"test/edge/exports.test.ts",
						"test/edge/feedback.test.ts",
						"test/edge/fresh-sign-in.test.ts",
						"test/edge/http.test.ts",
						"test/edge/jwt-composite.test.ts",
						"test/edge/live-edge.test.ts",
						"test/edge/mcp.test.ts",
						"test/edge/mount.test.ts",
						"test/edge/mount-mcp.test.ts",
						"test/edge/nocore.test.ts",
						"test/edge/notes.test.ts",
						"test/edge/older-revisions.test.ts",
						"test/edge/pause.test.ts",
						"test/edge/people.test.ts",
						"test/edge/permissions.test.ts",
						"test/edge/prompt-ids.test.ts",
						"test/edge/plugin.test.ts",
						"test/edge/refusals.test.ts",
						"test/edge/removal.test.ts",
						"test/edge/room-client.test.ts",
						"test/edge/room.test.ts",
						"test/edge/routing.test.ts",
						"test/edge/run-out.test.ts",
						"test/edge/skills.test.ts",
						"test/edge/sockets.test.ts",
						"test/edge/taken-back.test.ts",
						"test/edge/tasks.test.ts",
						"test/edge/upload-in-time.test.ts",
						"test/edge/website.test.ts",
					],
					setupFiles: ["./test/edge/setup.ts"],
					// A slot for every file, in a group of its own, as the core's projects have.
					maxWorkers: 40,
					sequence: { groupOrder: 0 },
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
						"test/edge/claude-code-replies.test.ts",
						"test/edge/codex-box.test.ts",
						"test/edge/audience-people.test.ts",
						"test/edge/bodies.test.ts",
						"test/edge/caching.test.ts",
						"test/edge/core-exports.test.ts",
						"test/edge/cors.test.ts",
						"test/edge/departure.test.ts",
						"test/edge/events.test.ts",
						"test/edge/exports.test.ts",
						"test/edge/feedback.test.ts",
						"test/edge/fresh-sign-in.test.ts",
						"test/edge/gates.test.ts",
						"test/edge/http.test.ts",
						"test/edge/jwt-composite.test.ts",
						"test/edge/jwt-unsupported.test.ts",
						"test/edge/live-edge.test.ts",
						"test/edge/mcp.test.ts",
						"test/edge/mount.test.ts",
						"test/edge/mount-mcp.test.ts",
						"test/edge/nocore.test.ts",
						"test/edge/notes.test.ts",
						"test/edge/older-revisions.test.ts",
						"test/edge/pause.test.ts",
						"test/edge/people.test.ts",
						"test/edge/permissions.test.ts",
						"test/edge/prompt-ids.test.ts",
						"test/edge/plugin.test.ts",
						"test/edge/refusals.test.ts",
						"test/edge/removal.test.ts",
						"test/edge/room-client.test.ts",
						"test/edge/room.test.ts",
						"test/edge/routing.test.ts",
						"test/edge/run-out.test.ts",
						"test/edge/skills.test.ts",
						"test/edge/sockets.test.ts",
						"test/edge/taken-back.test.ts",
						"test/edge/tasks.test.ts",
						"test/edge/upload-in-time.test.ts",
						"test/edge/upload-hang.test.ts",
						"test/edge/ready-hang.test.ts",
						"test/edge/room-ends.test.ts",
						"test/edge/website.test.ts",
					],
					environment: "node",
					// With the architecture rules' group: both take the default number of workers.
					sequence: { groupOrder: 5 },
				},
			},
			// Where the core and the edge write their lines, and what leaves them when something fails,
			// run in the Workers runtime, against the edge's test Worker: a real store, the core it is in,
			// and the edge reaching that core through a binding.
			{
				plugins: [
					cloudflareTest({
						experimental: { newConfig: { configPath: "./test/edge/cloudflare.config.ts" } },
						miniflare: { durableObjects: { PERSON_STORES: "Person" } },
					}),
					aSlotForEveryFile,
					consoleOffTheChannel,
				],
				test: {
					name: "log-workers",
					include: ["test/log/boundaries.test.ts"],
					setupFiles: ["./test/edge/setup.ts"],
					// A slot for every file, in a group of its own, as the other Workers projects have.
					maxWorkers: 4,
					sequence: { groupOrder: 3 },
				},
			},
			// How the core's calls end, as Workers Logs records them, read from the tail of the edge's
			// test Worker: every invocation's tail is handed to `core-tail`, started beside it, which
			// keeps the outcome and the exceptions of each of the core's calls for a test to read.
			{
				plugins: [
					cloudflareTest({
						experimental: { newConfig: { configPath: "./test/edge/tailed.cloudflare.config.ts" } },
						miniflare: {
							durableObjects: { PERSON_STORES: "Person" },
							serviceBindings: { CORE_TAIL: "core-tail" },
							workers: [
								{
									name: "core-tail",
									modules: true,
									compatibilityDate: "2026-10-19",
									script: CORE_TAIL,
								},
							],
						},
					}),
					aSlotForEveryFile,
					consoleOffTheChannel,
				],
				test: {
					name: "upload-workers",
					include: [
						"test/edge/upload-hang.test.ts",
						"test/edge/ready-hang.test.ts",
						"test/edge/room-ends.test.ts",
					],
					setupFiles: ["./test/edge/setup.ts"],
					// A slot for every file, in a group of its own, as the other Workers projects have.
					maxWorkers: 4,
					sequence: { groupOrder: 4 },
				},
			},
			// The log line's helper uses nothing but `console` and Effect, so its tests run on Node.
			{
				test: {
					name: "log",
					include: ["test/log/**/*.test.ts"],
					// The boundaries' tests run in a Workers project of theirs.
					exclude: ["test/log/boundaries.test.ts"],
					environment: "node",
					// With the edge's Node tests: both take the default number of workers.
					sequence: { groupOrder: 5 },
				},
			},
			// The joined signature's module, in the Workers runtime with the flag it needs, and on Node,
			// where a deployment's own scripts sign. The same file runs in both, so one can't take what the
			// other refuses. Node 22 has no ML-DSA, so there the module is held to saying so instead.
			compositeProject(
				"composite-workers",
				["webcrypto_modern_algorithms"],
				["test/composite/composite.test.ts"],
			),
			// And without that flag: the module, and the gate that checks a token with it.
			compositeProject(
				"composite-unsupported",
				[],
				["test/composite/unsupported.test.ts", "test/edge/jwt-unsupported.test.ts"],
			),
			{
				test: {
					name: "composite",
					include: [
						process.versions.node.startsWith("22.")
							? "test/composite/unsupported.test.ts"
							: "test/composite/composite.test.ts",
					],
					environment: "node",
					// With the edge's Node tests: both take the default number of workers.
					sequence: { groupOrder: 5 },
				},
			},
			// The release check reads an install from the file system, with nothing but Node.
			{
				test: {
					name: "release",
					include: ["test/release/**/*.test.ts"],
					environment: "node",
					// With the edge's Node tests: both take the default number of workers.
					sequence: { groupOrder: 5 },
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
					// After the Workers projects' groups, since it takes the default number of workers and
					// they do not.
					sequence: { groupOrder: 5 },
				},
			},
		],
	},
});
