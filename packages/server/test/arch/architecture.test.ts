import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { projectFiles } from "archunit";
import { API } from "typescript/sync";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ImportReader, within } from "../../../../tools/architecture/imports.ts";
import { safeMessagesIn } from "../../../../tools/safe-messages/safe-messages.ts";
import { storageMappingsIn } from "../../../../tools/storage/storage.ts";
import type { Import } from "../../../../tools/architecture/imports.ts";
import { SafeMessage } from "../../src/log/safe.ts";

/**
 * The core is the one build every deployment shares, so what it may import is held here. It knows
 * the contract and Effect, and nothing of any edge: no HTTP framework, MCP, gate, or code generated
 * from the contract. Inside it, the domain knows nothing else but the RPC's types, and the space (the
 * Durable Object and its operations) knows only the domain, the RPC's types, the line it writes,
 * how a store meets newer code (`src/restart.ts`) and is emptied (`src/runtime.ts`), which Messages'
 * stores share, and how a socket's
 * Close is answered (`src/sockets.ts`), which Messages' and Connect's stores share.
 * `src/rpc` is what edges import, so it brings nothing of the core with it: its own files, the line's
 * leaf it carries its answers in, and Effect. `src/log` is the line the core writes, so it knows only
 * Effect. Where the core may reach in the workspace is held at the root, in
 * scripts/architecture.test.ts.
 *
 * Imports are read through the reader every repository shares (tools/architecture), so a type that
 * names a module, a dynamic import and every module extension are read, and each path is judged by
 * where it leads, not how it is spelled: `./../inbox.ts` from the space is the core's inbox.
 */
const FOLDERS = ["src/core", "src/core/domain", "src/core/space"] as const;

/** What the core may import from outside itself. */
const PACKAGES =
	/^(effect(\/|$)|@effect\/sql-sqlite-do$|@loopbacktools\/contract(\/|$)|cloudflare:workers$)/;

/**
 * The only files in the server that reach the Workers runtime: the Durable Objects, and the
 * entrypoint. The edge, the RPC, the log line, the release check and the name rule reach none, so
 * each runs on any runtime (the edge's tests run on Node), and a deployment's edge reaches the
 * platform only through the ports it is handed. Each file here does reach it, so the list holds no
 * more than it must.
 */
const RUNTIME = new Set(["src/core/space/object.ts", "src/core/space/room.ts", "src/core/core.ts"]);

/** The RPC's folder, which the core answers, and of which the domain and the space name types alone. */
const RPC = "src/rpc";

// The package's own files, from where its tests run, read with TypeScript's own parser, which runs
// in a process of its own: the reader's for imports, and this one for the rest of the source.
const reader = new ImportReader(join(import.meta.dirname, "../.."));
let parser: API;

beforeAll(() => {
	parser = new API({ cwd: process.cwd() });
});

afterAll(() => {
	reader.close();
	parser.close();
});

/** How a file names a module, for a rule's finding: the module, or that only the running code names it. */
const named = ({ specifier }: Import) => specifier ?? "a module named at run time";

/**
 * `"src/core/domain/ask.ts:3 imports hono"` for every module a file in `folder` names that `allowed`
 * refuses.
 */
const offenders = async (folder: string, allowed: (each: Import, file: string) => boolean) => {
	const found: Array<string> = [];

	for (const file of await reader.modulesIn(folder)) {
		// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
		for (const each of await reader.importsOf(file)) {
			if (!allowed(each, file)) {
				found.push(`${file}:${each.line} imports ${named(each)}`);
			}
		}
	}

	return found;
};

/** Whether a module is named by its package, and that package is one `allowed` lets in. */
const fromPackage = ({ specifier, target }: Import, allowed: (specifier: string) => boolean) =>
	target === undefined && specifier !== undefined && allowed(specifier);

/** Whether a module is a path that leads inside one of `parts`. */
const reaches = ({ target }: Import, ...parts: ReadonlyArray<string>) =>
	target !== undefined && parts.some((part) => within(target, part));

/** What the runtime loads with a file: each module it names other than by a type. */
const loaded = async (file: string) =>
	(await reader.importsOf(file)).flatMap((each) =>
		each.loading === "type" ? [] : [each.target ?? named(each)],
	);

/** Whether a module is the RPC's, named for its types alone, which the runtime never loads. */
const rpcTypes = ({ target, loading }: Import) =>
	target !== undefined && within(target, RPC) && loading === "type";

describe("the core's dependencies", () => {
	// A rule over a folder that does not exist passes by matching nothing: a renamed folder would
	// disarm every rule below without a word. So each must exist, and hold code.
	it.each(FOLDERS)("include %s, with code in it", async (folder) => {
		expect((await reader.modulesIn(folder)).length).toBeGreaterThan(0);
	});

	it("import only the contract, Effect, SQLite on Durable Objects and the Workers runtime", async () => {
		// Where a path may lead is the root's rule, which lets the core reach only itself, the RPC and
		// the line it writes.
		expect(
			await offenders(
				"src/core",
				(each) => each.target !== undefined || fromPackage(each, (name) => PACKAGES.test(name)),
			),
		).toEqual([]);
	});

	it("reach the Workers runtime, anywhere in the server, only from the Durable Objects and the entrypoint", async () => {
		expect(
			await offenders(
				"src",
				(each, file) => !(each.specifier?.startsWith("cloudflare:") ?? false) || RUNTIME.has(file),
			),
		).toEqual([]);
	});

	it.each([...RUNTIME])("let %s reach the Workers runtime, as it does", async (file) => {
		expect(
			(await reader.importsOf(file)).some((each) => each.specifier?.startsWith("cloudflare:")),
		).toBe(true);
	});

	it("let the domain import only Effect and the contract", async () => {
		expect(
			await offenders(
				"src/core/domain",
				(each) =>
					each.target !== undefined ||
					fromPackage(
						each,
						(name) => name === "effect" || name.startsWith("@loopbacktools/contract"),
					),
			),
		).toEqual([]);
	});

	it("keep the domain to itself, and the RPC's types", async () => {
		const violations = await projectFiles()
			.inFolder("src/core/domain/**")
			.shouldNot()
			.dependOnFiles()
			.inFolder("src/core/space/**")
			.check();

		expect(violations).toEqual([]);
		expect(
			await offenders(
				"src/core/domain",
				(each) => each.target === undefined || reaches(each, "src/core/domain") || rpcTypes(each),
			),
		).toEqual([]);
	});

	it("keep the space to itself, the domain, the RPC's types, the line it writes, how a store meets newer code and how a socket's Close is answered", async () => {
		expect(
			await offenders(
				"src/core/space",
				(each) =>
					each.target === undefined ||
					reaches(
						each,
						"src/core/space",
						"src/core/domain",
						"src/log",
						"src/restart.ts",
						"src/runtime.ts",
						"src/sockets.ts",
					) ||
					rpcTypes(each),
			),
		).toEqual([]);
	});

	it("give edges an RPC that brings nothing of the core with it", async () => {
		// `rpc/` sits beside `core/`, not in it, and names nothing of it. All it loads is its own
		// files, the line's leaf its answers are carried in, which loads only Effect, and Effect.
		const files = await reader.modulesIn(RPC);
		const strays: Array<string> = [];

		for (const file of files) {
			// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
			for (const module of await loaded(file)) {
				if (!within(module, RPC) && !within(module, "src/log") && !/^effect(\/|$)/.test(module)) {
					strays.push(`${file} loads ${module}`);
				}
			}
		}

		expect(files).toEqual(
			expect.arrayContaining(["src/rpc/calls.ts", "src/rpc/index.ts", "src/rpc/types.ts"]),
		);
		expect(strays).toEqual([]);
		expect(await loaded("src/log/safe.ts")).toEqual([]);
	});

	it("have no import cycles", async () => {
		expect(await projectFiles().inFolder("src/core/**").should().haveNoCycles().check()).toEqual(
			[],
		);
	});
});

describe("the inbox's tools", () => {
	// The edge tells the inbox's tools from a mount's by one set of their names (`INBOX_TOOLS` in
	// src/edge/mount.ts), as it serves a tool and as it refuses a mount's tool of the same name: a
	// second set made from the generated names could drift from it unseen.
	it("are told from a mount's by one set, made where nothing else reads the generated names", async () => {
		const readers: Array<string> = [];

		for (const file of await reader.modulesIn("src")) {
			// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
			const text = await readFile(file, "utf8");

			if (!within(file, "src/edge/generated") && /\bTOOL_NAMES\b/u.test(text)) {
				readers.push(file);
			}
		}

		expect(readers).toEqual(["src/edge/mount.ts"]);
	});
});

describe("the log line's helper", () => {
	// The core writes its lines through it, so what it imports is the core's too.
	it("exists, with code in it", async () => {
		expect((await reader.modulesIn("src/log")).length).toBeGreaterThan(0);
	});

	it("imports only Effect", async () => {
		expect(
			await offenders(
				"src/log",
				(each) =>
					reaches(each, "src/log") || fromPackage(each, (name) => /^effect(\/|$)/.test(name)),
			),
		).toEqual([]);
	});
});

/*
 * The rule below is the one every package shares, from tools/safe-messages (`safeMessagesIn`): the
 * server makes the mark, in src/log/safe.ts, the one file that may name it as no other may.
 */

/** The server's mark, and the file that makes it and reads it. */
const SERVER_MARK = { mark: SafeMessage, maker: "src/log/safe.ts" };

describe("the safe messages", () => {
	it("are each declared as a static readonly string literal, and nothing else writes one", async () => {
		const found: Array<string> = [];
		const declared: Array<string> = [];

		for (const file of await reader.modulesIn("src")) {
			// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
			const read = safeMessagesIn(parser, SERVER_MARK, file, await readFile(file, "utf8"));
			found.push(...read.misuses);
			declared.push(...read.declared);
		}

		expect(found).toEqual([]);
		// A rule that finds no declaration passes by matching nothing: the server's own are there.
		expect(declared.map((each) => each.replace(/:\d+ /, " "))).toEqual(
			expect.arrayContaining([
				"src/core/space/object.ts declares AlarmFailed's",
				"src/core/space/services.ts declares SpaceUnreachable's",
				"src/core/space/store.ts declares ThreadUnreadable's",
				"src/edge/run.ts declares Unhandled's",
				"src/log/service.ts declares CallFailed's",
			]),
		);
	});
});

/** The one file under `src/core/space` that maps a store's SQL failures (`stored`). */
const STORAGE_FILE = "src/core/space/storage.ts";

describe("the store's storage", () => {
	// A store's SQL dies of a `SqlError` only as `StorageFailed`, which keeps the platform's marks
	// where `platformRetryable` reads them: one `orDie`, or one `SqlError` caught by its tag, would
	// drop them again, and a reset that surfaced through SQL would page.
	it("maps a SqlError only in storage.ts, and nothing in the space dies as it came", async () => {
		const files = await reader.modulesIn("src/core/space");
		const found: Array<string> = [];

		for (const file of files.filter((each) => each !== STORAGE_FILE)) {
			// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
			found.push(...storageMappingsIn(parser, file, await readFile(file, "utf8")));
		}

		expect(found).toEqual([]);
		// A rule over a file that does not exist passes by matching nothing: the mapping is there.
		expect(files).toContain(STORAGE_FILE);
	});
});
