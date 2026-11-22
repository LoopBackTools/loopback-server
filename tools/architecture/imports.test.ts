import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ImportReader, MODULE, within } from "./imports.ts";

/**
 * What the reader sees is all an architecture rule can judge: an import it misses is one no rule
 * can refuse. So each way a file can name a module is read here, in each kind of file a module can
 * be, with where it leads and whether the runtime loads it.
 */

describe("the import reader", () => {
	let folder: string;
	let reader: ImportReader;

	beforeAll(async () => {
		folder = await mkdtemp(join(tmpdir(), "import-reader-"));
		reader = new ImportReader(folder);
	});

	afterAll(async () => {
		reader.close();
		await rm(folder, { recursive: true, force: true });
	});

	it("reads every way a file names a module, and whether the runtime loads it", () => {
		const source = [
			'/// <reference path="ambient.d.ts" />',
			'/// <reference types="node" />',
			'import a from "./a.ts";',
			'import type { B } from "./b.ts";',
			'import { type C } from "./c.ts";',
			'import "./side.ts";',
			'export * from "./star.ts";',
			'export type { F } from "./f.ts";',
			'import H = require("./h.ts");',
			'import type I = require("./i.ts");',
			'type X = import("hono").Hono;',
			'type Y = typeof import("../y.ts");',
			'const z = await import("./z.ts");',
			"const w = await import(name);",
			'const r = require("./r.cjs");',
			'declare module "./augmented.ts" {}',
			'// import("./comment.ts")',
			"const s = \"import('./string.ts')\";",
		].join("\n");

		expect(reader.importsIn("src/deep/file.ts", source)).toEqual([
			{ specifier: "ambient.d.ts", target: "src/deep/ambient.d.ts", loading: "type", line: 1 },
			{ specifier: "node", target: undefined, loading: "type", line: 2 },
			{ specifier: "./a.ts", target: "src/deep/a.ts", loading: "static", line: 3 },
			{ specifier: "./b.ts", target: "src/deep/b.ts", loading: "type", line: 4 },
			// The runtime loads a module whose every binding is a type, kept as `import {}`.
			{ specifier: "./c.ts", target: "src/deep/c.ts", loading: "static", line: 5 },
			{ specifier: "./side.ts", target: "src/deep/side.ts", loading: "static", line: 6 },
			{ specifier: "./star.ts", target: "src/deep/star.ts", loading: "static", line: 7 },
			{ specifier: "./f.ts", target: "src/deep/f.ts", loading: "type", line: 8 },
			{ specifier: "./h.ts", target: "src/deep/h.ts", loading: "static", line: 9 },
			{ specifier: "./i.ts", target: "src/deep/i.ts", loading: "type", line: 10 },
			{ specifier: "hono", target: undefined, loading: "type", line: 11 },
			{ specifier: "../y.ts", target: "src/y.ts", loading: "type", line: 12 },
			{ specifier: "./z.ts", target: "src/deep/z.ts", loading: "dynamic", line: 13 },
			{ specifier: undefined, target: undefined, loading: "dynamic", line: 14 },
			{ specifier: "./r.cjs", target: "src/deep/r.cjs", loading: "dynamic", line: 15 },
			{ specifier: "./augmented.ts", target: "src/deep/augmented.ts", loading: "type", line: 16 },
		]);
	});

	it("resolves where a path leads before a rule judges it, however it is spelled", () => {
		const source = [
			'import "./../inbox.ts";',
			'import "../domain/../inbox.ts";',
			'import "../../log/../edge/ports.ts";',
			'import ".";',
			'import "hono/jsx";',
		].join("\n");

		expect(reader.importsIn("src/core/space/zz.ts", source).map(({ target }) => target)).toEqual([
			"src/core/inbox.ts",
			"src/core/inbox.ts",
			"src/edge/ports.ts",
			"src/core/space",
			undefined,
		]);
	});

	it("reads a JSX file to its end, and a type that names a module inside it", () => {
		const source = [
			'import { a } from "./a.ts";',
			"export const App = () => (",
			"	<div onClick={() => import(`./later.ts`)}>",
			'		{(undefined as unknown as import("./types.ts").T) && "text"}',
			"	</div>",
			");",
		].join("\n");

		expect(
			reader.importsIn("app.tsx", source).map(({ specifier, loading }) => [specifier, loading]),
		).toEqual([
			["./a.ts", "static"],
			["./later.ts", "dynamic"],
			["./types.ts", "type"],
		]);
	});

	it.each([
		"x.ts",
		"x.tsx",
		"x.mts",
		"x.cts",
		"x.d.ts",
		"x.d.mts",
		"x.js",
		"x.jsx",
		"x.mjs",
		"x.cjs",
	])("reads %s as a module", (file) => {
		expect(MODULE.test(file)).toBe(true);
		expect(reader.importsIn(file, 'import "hono";').map(({ specifier }) => specifier)).toEqual([
			"hono",
		]);
	});

	it.each(["x.json", "x.md", "x.css", "x.ts.snap"])("reads %s as no module", (file) => {
		expect(MODULE.test(file)).toBe(false);
	});

	it("lists every module in a folder, in order, and none of what is installed in it", async () => {
		await mkdir(join(folder, "part/inner"), { recursive: true });
		await mkdir(join(folder, "part/node_modules/pkg"), { recursive: true });
		await writeFile(join(folder, "part/b.mts"), 'import "./inner/a.ts";\n');
		await writeFile(join(folder, "part/inner/a.ts"), 'import type { T } from "hono";\n');
		await writeFile(join(folder, "part/inner/c.d.ts"), "export {};\n");
		await writeFile(join(folder, "part/notes.md"), "Not a module.\n");
		await writeFile(join(folder, "part/node_modules/pkg/index.js"), 'import "fs";\n');

		expect(await reader.modulesIn("part")).toEqual([
			"part/b.mts",
			"part/inner/a.ts",
			"part/inner/c.d.ts",
		]);
		expect(await reader.modulesIn("part/b.mts")).toEqual(["part/b.mts"]);
		expect(await reader.importsOf("part/b.mts")).toEqual([
			{ specifier: "./inner/a.ts", target: "part/inner/a.ts", loading: "static", line: 1 },
		]);
	});

	it("refuses a folder or a file that is not there, so a rule over it can't pass by reading nothing", async () => {
		await expect(reader.modulesIn("gone")).rejects.toThrow(/ENOENT/);
		await expect(reader.modulesIn("gone.ts")).rejects.toThrow(/ENOENT/);
		await expect(reader.importsOf("gone.ts")).rejects.toThrow(/ENOENT/);
	});

	it("tells whether a path is a part, or inside it", () => {
		expect(within("src/edge/ports.ts", "src/edge")).toBe(true);
		expect(within("src/edge", "src/edge")).toBe(true);
		expect(within("src/rpc.ts", "src/rpc.ts")).toBe(true);
		expect(within("src/edge.ts", "src/edge")).toBe(false);
		expect(within("src/edges/x.ts", "src/edge")).toBe(false);
	});
});
