import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ImportReader, within } from "../../../../tools/architecture/imports.ts";

/**
 * Connect's layers. Every module in `src` is in one of them, and each imports only what is named here.
 *
 * - The contract is what the TypeSpec definition generates, and the wire.
 * - The domain is bytes, keys and rules: the runtime's own crypto, Effect, the contract and how a body is read.
 * - The store is the one Durable Object, the only part that reaches the Workers runtime's modules.
 * - The edge is the fetch handler in front of it. It knows the store's calls as types and no more.
 *
 * Nothing here knows the inbox, Messages or a deployment.
 */
const PACKAGE = join(import.meta.dirname, "../..");
const reader = new ImportReader(PACKAGE);

afterAll(() => {
	reader.close();
});

interface Layer {
	readonly reaches: ReadonlyArray<string>;
	readonly packages: ReadonlyArray<string>;
}

interface Layers {
	readonly [folder: string]: Layer;
}

const LAYERS: Layers = {
	"src/contract": { reaches: ["openapi"], packages: ["effect"] },
	"src/domain": { reaches: ["src/contract"], packages: ["effect", "@loopbacktools/server/body"] },
	"src/log": { reaches: [], packages: ["effect", "@loopbacktools/server/log"] },
	"src/store": {
		reaches: ["src/contract", "src/domain", "src/log"],
		packages: [
			"effect",
			"@effect/sql-sqlite-do",
			"cloudflare:workers",
			"@loopbacktools/server/log",
			"@loopbacktools/server/restart",
			"@loopbacktools/server/sockets",
		],
	},
	"src/edge": {
		reaches: ["src/contract", "src/domain", "src/log", "src/store/calls.ts"],
		packages: [
			"effect",
			"@loopbacktools/server/log",
			"hono",
			"@hono/zod-validator",
			"zod",
			"secure-json-parse",
		],
	},
};

const isOneOf = (packages: ReadonlyArray<string>, specifier: string) =>
	packages.some((name) => specifier === name || specifier.startsWith(`${name}/`));

const offenders = async (folder: string, { reaches, packages }: Layer) => {
	const found: Array<string> = [];

	for (const file of await reader.modulesIn(folder)) {
		// oxlint-disable-next-line no-await-in-loop -- read one after another, so what the check finds is in the files' order
		for (const { specifier, target, line } of await reader.importsOf(file)) {
			const allowed =
				target === undefined
					? specifier !== undefined && isOneOf(packages, specifier)
					: [folder, ...reaches].some((part) => within(target, part));

			if (!allowed) {
				found.push(`${file}:${line} imports ${specifier ?? "a module named at run time"}`);
			}
		}
	}

	return found;
};

describe("Connect's layers", () => {
	it.each(Object.entries(LAYERS))("hold %s to its own imports", async (folder, layer) => {
		// A rule over a folder with no code in it would pass anything.
		expect((await reader.modulesIn(folder)).length).toBeGreaterThan(0);
		expect(await offenders(folder, layer)).toEqual([]);
	});

	it("take in every module in src", async () => {
		const files = await reader.modulesIn("src");
		const parts = Object.keys(LAYERS);

		expect(files.filter((file) => !parts.some((part) => within(file, part)))).toEqual([]);
	});
});
