import { builtinModules } from "node:module";
import { join } from "node:path";
import { rolldown } from "rolldown";
import type { OutputChunk } from "rolldown";
import { beforeAll, describe, expect, it } from "vitest";
import { waysOut } from "./egress.ts";
import type { Rule } from "./egress.ts";

/**
 * The core's bundle has no way out (./egress.ts): no global fetch, no client socket, no socket
 * module. Every deployment's core is this one, hosted's template and self-host's Worker both, so it
 * is held here at the source, and each of them holds what it ships again.
 *
 * The core is bundled as `@loopbacktools/server/core`, its entry as package.json exports it, by
 * rolldown, the builder hosted's deploy bundles a core with (through Alchemy) and Vite's own: with
 * Cloudflare's resolve conditions, and `cloudflare:` and Node's modules left as imports, as a Worker
 * is uploaded, so one named shows. Effect, SQLite on Durable Objects and the contract are read as
 * they ship, inside it.
 */

/** Node's modules, bare and as `node:`, which a Worker's bundle leaves to the runtime. */
const BUILTINS = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));

/** The core's bundle: each module of it, the entry first. */
const bundleCore = async (): Promise<Array<OutputChunk>> => {
	const build = await rolldown({
		input: "@loopbacktools/server/core",
		cwd: join(import.meta.dirname, "../.."),
		platform: "neutral",
		resolve: {
			// Alchemy's for a Worker (@alchemy.run/cloudflare-runtime's rolldown options).
			conditionNames: ["workerd", "worker", "module", "browser", "production"],
			mainFields: ["browser", "module", "jsnext:main", "jsnext", "main"],
		},
		external: (id) => id.startsWith("cloudflare:") || BUILTINS.has(id),
		logLevel: "silent",
	});

	try {
		const { output } = await build.generate({ format: "esm" });

		return output.flatMap((each) => (each.type === "chunk" ? [each] : []));
	} finally {
		await build.close();
	}
};

let chunks: Array<OutputChunk>;
let entry: OutputChunk;

beforeAll(async () => {
	chunks = await bundleCore();

	const [first] = chunks;

	if (first === undefined) {
		throw new Error("rolldown bundled the core into nothing.");
	}

	entry = first;
}, 60_000);

describe("the core's bundle", () => {
	// A scan of the wrong bundle, or of an empty one, passes by finding nothing.
	it("is the core, with all it depends on inside it but the Workers runtime", () => {
		expect(entry.exports).toEqual(expect.arrayContaining(["Core", "Space", "Person"]));
		expect(chunks.flatMap(({ imports }) => imports)).toEqual(["cloudflare:workers"]);
	});

	it("has no way out: no global fetch, client socket or socket module", () => {
		expect(chunks.flatMap(({ code }) => waysOut(code))).toEqual([]);
	});

	// What the core does that looks like one and isn't, each read by the scan above and let be.
	it("asks its stores by their stubs' fetch, declares its own fetch, reads its sockets' state and lets Effect ask for async_hooks", () => {
		expect(entry.code).toMatch(/\.stub\(\)\.fetch\(named\(handed\)\)/);
		expect(entry.code).toMatch(/^\tasync fetch\(request\) \{$/m);
		expect(entry.code).toContain("WebSocket.READY_STATE_OPEN");
		expect(entry.code).toContain('getBuiltinModule?.("node:async_hooks")');
	});
});

/** One sample of each way out, the rule that finds it, and the code it finds. */
const PLANTED: ReadonlyArray<readonly [sample: string, rule: Rule, found: string]> = [
	['fetch("https://example.com/");', "global fetch", "fetch"],
	["const plantedAlias = fetch;", "global fetch", "fetch"],
	["plantedHand(fetch);", "global fetch", "fetch"],
	["const plantedShorthand = { fetch };", "global fetch", "fetch"],
	['globalThis.fetch("https://example.com/");', "global fetch", "globalThis.fetch"],
	['self.fetch("https://example.com/");', "global fetch", "self.fetch"],
	['window.fetch("https://example.com/");', "global fetch", "window.fetch"],
	['globalThis["fetch"]("https://example.com/");', "global fetch", 'globalThis["fetch"]'],
	["globalThis['fetch']('https://example.com/');", "global fetch", "globalThis['fetch']"],
	["const { fetch: plantedTaken } = globalThis;", "global fetch", "fetch: plantedTaken"],
	['new WebSocket("wss://example.com/");', "client socket", "WebSocket"],
	['new globalThis.WebSocket("wss://example.com/");', "client socket", "globalThis.WebSocket"],
	['new self.WebSocket("wss://example.com/");', "client socket", "self.WebSocket"],
	["const PlantedSocket = WebSocket;", "client socket", "WebSocket"],
	['new EventSource("https://example.com/");', "client socket", "EventSource"],
	...[
		"cloudflare:sockets",
		...["net", "tls", "http", "https", "http2", "dgram", "dns"].flatMap((name) => [
			`node:${name}`,
			name,
		]),
	].map((module) => [`import "${module}";`, "socket module", `import "${module}";`] as const),
	[
		'import { connect } from "cloudflare:sockets";',
		"socket module",
		'import { connect } from "cloudflare:sockets";',
	],
	['export * from "node:tls";', "socket module", 'export * from "node:tls";'],
	['await import("node:http");', "socket module", 'import("node:http")'],
	['require("node:https");', "socket module", 'require("node:https")'],
	[
		'process.getBuiltinModule("node:net");',
		"socket module",
		'process.getBuiltinModule("node:net")',
	],
	["await import(plantedName);", "computed module", "import(plantedName)"],
	["require(plantedName);", "computed module", "require(plantedName)"],
	[
		"process.getBuiltinModule(plantedName);",
		"computed module",
		"process.getBuiltinModule(plantedName)",
	],
	[
		"const plantedGetter = process.getBuiltinModule;",
		"getBuiltinModule",
		"process.getBuiltinModule",
	],
];

/** What looks like a way out and isn't. */
const LET_BE: ReadonlyArray<string> = [
	"plantedStub.fetch(plantedRequest);",
	"const plantedHandler = { fetch(request) { return request; } };",
	"const plantedKeyed = { fetch: plantedHandle };",
	"class PlantedEntry { fetch(request) { return request; } }",
	"if (plantedSocket.readyState === WebSocket.READY_STATE_OPEN) {}",
	"plantedSocket instanceof WebSocket;",
	"const { 0: plantedClient, 1: plantedServer } = new WebSocketPair();",
	'globalThis.process?.getBuiltinModule?.("node:async_hooks");',
	"const plantedConnection = connect(plantedRequest);",
	'// fetch("https://example.com/")',
	'const plantedText = "new WebSocket(";',
];

describe("the scan", () => {
	it.each(PLANTED)("finds %s planted in the core's bundle", (sample, rule, found) => {
		expect(waysOut(`${entry.code}\n${sample}\n`).map((each) => [each.rule, each.code])).toEqual([
			[rule, found],
		]);
	});

	it.each(LET_BE)("lets %s be, planted in the core's bundle", (sample) => {
		expect(waysOut(`${entry.code}\n${sample}\n`)).toEqual([]);
	});

	it("says the line a way out is on", () => {
		expect(waysOut("const one = 1;\n\nfetch(one);\n")).toEqual([
			{ rule: "global fetch", code: "fetch", line: 3 },
		]);
	});

	it("refuses code it can't parse", () => {
		expect(() => waysOut("fetch(")).toThrow(/doesn't parse/);
	});
});
