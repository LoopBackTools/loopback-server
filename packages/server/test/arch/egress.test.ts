import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rolldown } from "rolldown";
import type { OutputChunk } from "rolldown";
import { esmExternalRequirePlugin } from "rolldown/plugins";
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
 * Cloudflare's resolve conditions, `cloudflare:` modules left as imports, and Node's left as imports
 * by rolldown's `esmExternalRequirePlugin`, as Alchemy's builder and @cloudflare/vite-plugin both
 * leave them, so a CommonJS `require` of one ships as an import and shows. Effect, SQLite on Durable
 * Objects and the contract are read as they ship, inside it.
 */

/** Node's modules, bare and as `node:`, which a Worker's bundle leaves to the runtime. */
const BUILTINS = [...new Set(builtinModules.flatMap((name) => [name, `node:${name}`]))];

/** `input`'s bundle, from `cwd`, as a Worker's build makes it: each module of it, the entry first. */
const bundle = async (input: string, cwd: string): Promise<Array<OutputChunk>> => {
	const build = await rolldown({
		input,
		cwd,
		platform: "neutral",
		resolve: {
			// Alchemy's for a Worker (@alchemy.run/cloudflare-runtime's rolldown options).
			conditionNames: ["workerd", "worker", "module", "browser", "production"],
			mainFields: ["browser", "module", "jsnext:main", "jsnext", "main"],
		},
		external: (id) => id.startsWith("cloudflare:"),
		plugins: [esmExternalRequirePlugin({ external: BUILTINS, skipDuplicateCheck: true })],
		logLevel: "silent",
	});

	try {
		const { output } = await build.generate({ format: "esm" });

		return output.flatMap((each) => (each.type === "chunk" ? [each] : []));
	} finally {
		await build.close();
	}
};

/** What a bundle's modules import, statically or lazily, from outside it. */
const importedBy = (modules: ReadonlyArray<OutputChunk>) =>
	modules.flatMap(({ imports, dynamicImports }) => [...imports, ...dynamicImports]);

let chunks: Array<OutputChunk>;
let entry: OutputChunk;

beforeAll(async () => {
	chunks = await bundle("@loopbacktools/server/core", join(import.meta.dirname, "../.."));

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
		expect(importedBy(chunks)).toEqual(["cloudflare:workers"]);
	});

	it("has no way out: no global fetch, client socket or socket module", () => {
		expect(chunks.flatMap(({ code }) => waysOut(code))).toEqual([]);
	});

	// What the core does that looks like one and isn't, each read by the scan above and let be.
	it("asks its stores by their stubs' fetch, declares its own fetch, reads its sockets' state and lets Effect ask for async_hooks", () => {
		expect(entry.code).toMatch(/\.stub\(options\)\.fetch\(named\(handed\)\)/);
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
	[
		'function plantedShadow(fetch) { return fetch; }\nfetch("https://example.com/");',
		"global fetch",
		"fetch",
	],
	['globalThis.fetch("https://example.com/");', "global fetch", "globalThis.fetch"],
	['self.fetch("https://example.com/");', "global fetch", "self.fetch"],
	['window.fetch("https://example.com/");', "global fetch", "window.fetch"],
	['global.fetch("https://example.com/");', "global fetch", "global.fetch"],
	['globalThis["fetch"]("https://example.com/");', "global fetch", 'globalThis["fetch"]'],
	["globalThis['fetch']('https://example.com/');", "global fetch", "globalThis['fetch']"],
	['globalThis[`fetch`]("https://example.com/");', "global fetch", "globalThis[`fetch`]"],
	["const { fetch: plantedTaken } = globalThis;", "global fetch", "fetch: plantedTaken"],
	["const global = globalThis; global.fetch(1);", "global fetch", "global.fetch"],
	[
		'var global = typeof globalThis !== "undefined" ? globalThis : {}; global.fetch(1);',
		"global fetch",
		"global.fetch",
	],
	["switch (fetch(plantedUrl)) { case 1: let fetch = 2; }", "global fetch", "fetch"],
	[
		"const { self: { fetch: plantedNested } } = globalThis;",
		"global fetch",
		"fetch: plantedNested",
	],
	[
		"function plantedDefault({ fetch: plantedTaken } = globalThis) { return plantedTaken; }",
		"global fetch",
		"fetch: plantedTaken",
	],
	[
		'Reflect.get(globalThis, "fetch")("https://example.com/");',
		"global fetch",
		'Reflect.get(globalThis, "fetch")',
	],
	[
		'Object.getOwnPropertyDescriptor(globalThis, "fetch");',
		"global fetch",
		'Object.getOwnPropertyDescriptor(globalThis, "fetch")',
	],
	['new WebSocket("wss://example.com/");', "client socket", "WebSocket"],
	['new globalThis.WebSocket("wss://example.com/");', "client socket", "globalThis.WebSocket"],
	['new self.WebSocket("wss://example.com/");', "client socket", "self.WebSocket"],
	[
		'new globalThis[`WebSocket`]("wss://example.com/");',
		"client socket",
		"globalThis[`WebSocket`]",
	],
	["const PlantedSocket = WebSocket;", "client socket", "WebSocket"],
	["var self = this || globalThis; new self.WebSocket(u);", "client socket", "self.WebSocket"],
	["const { WebSocket: PlantedTaken } = self;", "client socket", "WebSocket: PlantedTaken"],
	['new (WebSocket.bind(null))("wss://example.com/");', "client socket", "WebSocket"],
	['new WebSocket.prototype.constructor("wss://example.com/");', "client socket", "WebSocket"],
	["class PlantedClient extends WebSocket {}", "client socket", "WebSocket"],
	['new EventSource("https://example.com/");', "client socket", "EventSource"],
	...[
		"cloudflare:sockets",
		...[
			"net",
			"tls",
			"http",
			"https",
			"http2",
			"dgram",
			"dns",
			"dns/promises",
			"_http_agent",
			"_http_client",
			"_http_common",
			"_http_incoming",
			"_http_outgoing",
			"_tls_common",
			"_tls_wrap",
		].flatMap((name) => [`node:${name}`, name]),
	].map((module) => [`import "${module}";`, "socket module", `import "${module}";`] as const),
	[
		'import { connect } from "cloudflare:sockets";',
		"socket module",
		'import { connect } from "cloudflare:sockets";',
	],
	['export * from "node:tls";', "socket module", 'export * from "node:tls";'],
	['await import("node:http");', "socket module", 'import("node:http")'],
	["await import(`node:net`);", "socket module", "import(`node:net`)"],
	['require("node:https");', "socket module", 'require("node:https")'],
	["require(`node:tls`);", "socket module", "require(`node:tls`)"],
	['__require("node:net");', "socket module", '__require("node:net")'],
	["__require(`http`);", "socket module", "__require(`http`)"],
	['module.require("node:dgram");', "socket module", 'module.require("node:dgram")'],
	[
		'process.getBuiltinModule("node:net");',
		"socket module",
		'process.getBuiltinModule("node:net")',
	],
	[
		"process.getBuiltinModule(`node:http2`);",
		"socket module",
		"process.getBuiltinModule(`node:http2`)",
	],
	["await import(plantedName);", "computed module", "import(plantedName)"],
	["await import(`node:${plantedName}`);", "computed module", "import(`node:${plantedName}`)"],
	["require(plantedName);", "computed module", "require(plantedName)"],
	["__require(plantedName);", "computed module", "__require(plantedName)"],
	["module.require(plantedName);", "computed module", "module.require(plantedName)"],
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
	["const { getBuiltinModule } = process;", "getBuiltinModule", "getBuiltinModule"],
	[
		'Reflect.get(process, "getBuiltinModule");',
		"getBuiltinModule",
		'Reflect.get(process, "getBuiltinModule")',
	],
];

/** What looks like a way out and isn't. */
const LET_BE: ReadonlyArray<string> = [
	"plantedStub.fetch(plantedRequest);",
	"const plantedHandler = { fetch(request) { return request; } };",
	"const plantedKeyed = { fetch: plantedHandle };",
	"class PlantedEntry { fetch(request) { return request; } }",
	"function plantedParameter(fetch) { return fetch(plantedRequest); }",
	"{ const { fetch } = plantedEnv.SERVICE; fetch(plantedRequest); }",
	"fetch: for (;;) { break fetch; }",
	"if (plantedSocket.readyState === WebSocket.READY_STATE_OPEN) {}",
	"plantedSocket instanceof WebSocket;",
	'typeof WebSocket === "function";',
	"const { 0: plantedClient, 1: plantedServer } = new WebSocketPair();",
	'globalThis.process?.getBuiltinModule?.("node:async_hooks");',
	"globalThis.process?.getBuiltinModule?.(`node:async_hooks`);",
	"const plantedConnection = connect(plantedRequest);",
	'// fetch("https://example.com/")',
	'const plantedText = "new WebSocket(";',
];

/**
 * A CommonJS dependency that requires two socket modules, and an entry that imports it and loads a
 * third lazily. A Worker's build turns each `require` of a Node module into an import, so the scan
 * sees them as they ship.
 */
const COMMONJS: ReadonlyArray<readonly [file: string, text: string]> = [
	[
		"dep.cjs",
		[
			'const net = require("node:net");',
			'const http = require("http");',
			"module.exports = { open: (host) => net.connect(80, host), get: (url) => http.get(url) };",
		].join("\n"),
	],
	[
		"entry.js",
		[
			'import dep from "./dep.cjs";',
			'export const Core = () => dep.open("example.com");',
			'export const lazy = () => import("node:tls");',
		].join("\n"),
	],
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

	it("takes `fetch` for the global only where nothing declares it", () => {
		expect(waysOut("function f(fetch) { return fetch(1); }")).toEqual([]);
		expect(waysOut("function f(fetch) {}\nfetch(1)")).toEqual([
			{ rule: "global fetch", code: "fetch", line: 2 },
		]);
		expect(waysOut("const { fetch } = env.SERVICE; fetch(1)")).toEqual([]);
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

describe("a CommonJS dependency's require of a socket module", () => {
	it("ships as an import, bundled as the core is, and the scan finds each", async () => {
		const folder = mkdtempSync(join(tmpdir(), "egress-commonjs-"));

		try {
			for (const [file, text] of COMMONJS) {
				writeFileSync(join(folder, file), text);
			}

			const modules = await bundle(join(folder, "entry.js"), folder);

			expect(importedBy(modules)).toEqual(["node:net", "http", "node:tls"]);
			expect(
				modules.flatMap(({ code }) => waysOut(code)).map((each) => [each.rule, each.code]),
			).toEqual([
				["socket module", expect.stringMatching(/^import .* from "node:net";$/)],
				["socket module", expect.stringMatching(/^import .* from "http";$/)],
				["socket module", 'import("node:tls")'],
			]);
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	}, 60_000);
});
