import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { storesOf, unshippedIn } from "../tools/migrations/migrations.ts";
import { OPEN_REVISION } from "../packages/contract/scripts/open-revision.ts";
import { REVISION as MESSAGES_REVISION } from "../packages/messages/src/contract/schema.ts";
import { OPEN_REVISION as MESSAGES_OPEN_REVISION } from "../packages/messages/scripts/open-revision.ts";
import { PackRefusal } from "../packages/server/src/release/index.ts";
import { BARE_ANSWERS_LAST } from "../packages/server/src/log/legacy.ts";
import { RPC_FLOOR } from "../packages/server/src/log/service.ts";
import { LEGACY_FILE, legacyRefusal, packLine, pastLine, serverLine } from "./server-line.ts";

describe("the server line, as pnpm pack:release packs it", () => {
	const line = serverLine("/workspace");

	it("releases the contract, the server, Messages and the client, in the order they depend on each other", () => {
		expect(Object.entries(line.folders)).toEqual([
			["@loopbacktools/contract", "packages/contract"],
			["@loopbacktools/server", "packages/server"],
			["@loopbacktools/messages", "packages/messages"],
			["@loopbacktools/client", "packages/client"],
		]);
	});

	it("is carried by the server, into release/", () => {
		expect(line.carrier).toBe("@loopbacktools/server");
		expect(line.root).toBe("/workspace");
		expect(line.out).toBe("/workspace/release");
	});

	it("names the revision being built of each contract it ships, Loopback's and Messages', which packing refuses while any is open", () => {
		expect(line.openRevisions).toEqual({
			"@loopbacktools/contract": OPEN_REVISION,
			"@loopbacktools/messages": MESSAGES_OPEN_REVISION,
		});
	});

	it("ships Messages' contract with its revision frozen: Messages is released at its first revision, so none of it is open", () => {
		expect(MESSAGES_OPEN_REVISION).toBeUndefined();
		expect(
			existsSync(
				join(
					import.meta.dirname,
					"..",
					"packages/messages/revisions",
					`r${MESSAGES_REVISION}.json`,
				),
			),
		).toBe(true);
	});

	it("packs packages that are not private and publish in public, so a release's tarballs can be published", () => {
		// Only an unreleased pack marks them private, in the manifests it writes for packing.
		const root = join(import.meta.dirname, "..");

		for (const folder of Object.values(line.folders)) {
			const manifest: { readonly private?: unknown } = JSON.parse(
				readFileSync(join(root, folder, "package.json"), "utf8"),
			);

			expect(manifest, folder).not.toHaveProperty("private");
			// A scoped package is published restricted unless its manifest says otherwise.
			expect(manifest, folder).toHaveProperty(["publishConfig", "access"], "public");
		}
	});

	it("supersedes protocol, core and sdk", () => {
		expect(line.superseded).toEqual([
			"@loopbacktools/protocol",
			"@loopbacktools/core",
			"@loopbacktools/sdk",
		]);
	});

	it("ships the code generated from each contract and each package's version, and each entry point the server and Messages export", () => {
		expect(line.mustShip).toEqual({
			"@loopbacktools/contract": ["dist/src/generated/", "openapi/"],
			"@loopbacktools/server": [
				"dist/src/edge/generated/",
				"dist/src/log/generated/",
				"dist/src/core/index.d.ts",
				"dist/src/core/index.js",
				"dist/src/edge/index.d.ts",
				"dist/src/edge/index.js",
				"dist/src/log/index.d.ts",
				"dist/src/log/index.js",
				"dist/src/names.d.ts",
				"dist/src/names.js",
				"dist/src/release/index.d.ts",
				"dist/src/release/index.js",
				"dist/src/restart.d.ts",
				"dist/src/restart.js",
				"dist/src/rpc/index.d.ts",
				"dist/src/rpc/index.js",
				"dist/src/rpc/wire.d.ts",
				"dist/src/rpc/wire.js",
			],
			"@loopbacktools/messages": [
				"dist/openapi/",
				"dist/src/contract/generated/",
				"dist/src/edge/generated/",
				"dist/src/log/generated/",
				"dist/src/client/index.d.ts",
				"dist/src/client/index.js",
				"dist/src/contract/generated/document.gen.d.ts",
				"dist/src/contract/generated/document.gen.js",
				"dist/src/contract/index.d.ts",
				"dist/src/contract/index.js",
				"dist/src/contract/schema.d.ts",
				"dist/src/contract/schema.js",
				"dist/src/core/index.d.ts",
				"dist/src/core/index.js",
				"dist/src/edge/index.d.ts",
				"dist/src/edge/index.js",
				"dist/src/rpc/index.d.ts",
				"dist/src/rpc/index.js",
				"dist/src/rpc/wire.d.ts",
				"dist/src/rpc/wire.js",
			],
			"@loopbacktools/client": ["dist/src/"],
		});
	});

	it.each([
		["@loopbacktools/server", "packages/server"],
		["@loopbacktools/messages", "packages/messages"],
	])("ships every file %s's published exports name, and no other entry point", (name, folder) => {
		const root = join(import.meta.dirname, "..");

		const manifest: {
			readonly publishConfig: { readonly exports: Record<string, Record<string, string>> };
		} = JSON.parse(readFileSync(join(root, folder, "package.json"), "utf8"));

		const named = Object.values(manifest.publishConfig.exports).flatMap((conditions) =>
			Object.values(conditions).map((target) => target.replace(/^\.\//, "")),
		);

		const entries = (line.mustShip[name] ?? []).filter((path) => !path.endsWith("/"));

		expect(named.length).toBeGreaterThan(0);
		expect(entries.toSorted()).toEqual(named.toSorted());
	});
});

/** The workspace, which the line's folders are named from. */
const ROOT = join(import.meta.dirname, "..");

/** The line's packages, each by its folder in the workspace. */
const FOLDERS = Object.fromEntries(
	Object.entries(serverLine(ROOT).folders).map(([name, folder]) => [name, join(ROOT, folder)]),
);

describe("the line's stores' migrations, which packing a release holds to their records", () => {
	it("are each package's stores its freeze:migrations records: the server's and Messages' two", async () => {
		const stores = await Promise.all(
			Object.entries(FOLDERS).map(async ([name, folder]) => [
				name,
				(await storesOf(folder)).map(({ migrations, shipped }) => [
					relative(ROOT, migrations),
					relative(ROOT, shipped),
				]),
			]),
		);

		expect(stores).toEqual([
			["@loopbacktools/contract", []],
			[
				"@loopbacktools/server",
				[
					[
						"packages/server/src/core/space/migrations.ts",
						"packages/server/test/arch/migrations.shipped.json",
					],
				],
			],
			[
				"@loopbacktools/messages",
				[
					[
						"packages/messages/src/core/board/migrations.ts",
						"packages/messages/test/arch/migrations.board.shipped.json",
					],
					[
						"packages/messages/src/core/directory.ts",
						"packages/messages/test/arch/migrations.directory.shipped.json",
					],
				],
			],
			["@loopbacktools/client", []],
		]);
	});

	it("are each recorded as shipped, as the line ships them", async () => {
		expect(await unshippedIn(FOLDERS)).toEqual([]);
	});

	it("are refused where one isn't recorded, or is recorded otherwise, naming the package and the migration", async () => {
		const scratch = mkdtempSync(join(tmpdir(), "unshipped-"));
		const store = storeIn(scratch);

		try {
			const unrecorded = store("unrecorded", MIGRATIONS, {});
			const changed = store("changed", MIGRATIONS, { "0001_first": "0".repeat(64) });
			// A package whose stores have no migrations records none.
			const plain = join(scratch, "plain");
			mkdirSync(plain);
			writeFileSync(join(plain, "package.json"), JSON.stringify({ name: "plain" }));

			expect(await unshippedIn({ unrecorded, changed, plain })).toEqual([
				"unrecorded: src/migrations.ts, 0001_first: not recorded as shipped",
				"unrecorded: src/migrations.ts, 0002_second: not recorded as shipped",
				"changed: src/migrations.ts, 0001_first: changed since it shipped",
				"changed: src/migrations.ts, 0002_second: not recorded as shipped",
			]);
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	it("refuse the line's packing, as pnpm pack:release packs it, before anything is built or packed", async () => {
		const scratch = mkdtempSync(join(tmpdir(), "unshipped-"));
		const store = storeIn(scratch);

		try {
			store("unrecorded", MIGRATIONS, {});
			const line = { ...serverLine(scratch), folders: { unrecorded: "unrecorded" } };

			await expect(packLine(line)).rejects.toThrow(
				new PackRefusal(
					"the migrations a release ships are each recorded as shipped, and these aren't: unrecorded: src/migrations.ts, 0001_first: not recorded as shipped; unrecorded: src/migrations.ts, 0002_second: not recorded as shipped. Record them with pnpm freeze:migrations in the package, and commit the record, before releasing",
				),
			);

			// Nothing was packed, nor anything of a release written.
			expect(existsSync(line.out)).toBe(false);
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});
});

/**
 * Makes a package of one store in `scratch`, named `name`: its migrations as `migrations` writes
 * them, recorded as shipped as `record` says, read by its `freeze:migrations` script, as the line's
 * own packages are.
 */
const storeIn =
	(scratch: string) =>
	(name: string, migrations: string, record: Readonly<Record<string, string>>) => {
		const folder = join(scratch, name);
		mkdirSync(join(folder, "src"), { recursive: true });
		writeFileSync(
			join(folder, "package.json"),
			JSON.stringify({
				name,
				scripts: {
					"freeze:migrations":
						"node ../../tools/migrations/freeze.ts src/migrations.ts src/shipped.json",
				},
			}),
		);
		writeFileSync(join(folder, "src", "migrations.ts"), migrations);
		writeFileSync(join(folder, "src", "shipped.json"), `${JSON.stringify(record, null, "\t")}\n`);

		return folder;
	};

/** A store's two migrations, as a store's migrations file writes them. */
const MIGRATIONS = [
	"export const MIGRATIONS = {",
	'\t"0001_first": run("first"),',
	'\t"0002_second": run("second"),',
	"};",
	"",
].join("\n");

/**
 * A workspace of the server line's carrier alone in `scratch`, at `version`, with the server's legacy
 * halves there when `legacy` names the last release that answers bare, as `log/legacy.ts` declares it.
 */
const carrierIn = (scratch: string, version: string, legacy: string | undefined) => {
	const folder = join(scratch, "packages/server");
	mkdirSync(join(folder, "src/log"), { recursive: true });
	writeFileSync(
		join(folder, "package.json"),
		JSON.stringify({ name: "@loopbacktools/server", version }),
	);

	if (legacy !== undefined) {
		writeFileSync(join(folder, LEGACY_FILE), `export const BARE_ANSWERS_LAST = "${legacy}";\n`);
	}

	return { ...serverLine(scratch), folders: { "@loopbacktools/server": "packages/server" } };
};

describe("the server's legacy halves, which packing a release holds to the last release line that answers bare", () => {
	it("end with the 0.11 line, which answers a caller naming no rpc as it was, for one line", () => {
		expect(BARE_ANSWERS_LAST).toBe("0.11");
		expect(existsSync(join(ROOT, "packages/server", LEGACY_FILE))).toBe(true);
	});

	it("hold the oldest answer form the callers read to the bare one exactly while they are there, and to the envelope once they are gone", () => {
		const legacy = existsSync(join(ROOT, "packages/server", LEGACY_FILE));

		expect(RPC_FLOOR).toBe(legacy ? 1 : 2);
	});

	it("let every release of the 0.11 line pack with them, patches included, and every release before it", () => {
		const scratch = mkdtempSync(join(tmpdir(), "legacy-"));

		try {
			for (const version of ["0.11.0", "0.11.1", "0.11.12", "0.10.0", "0.11.0-r2.gabc1234"]) {
				expect(legacyRefusal(carrierIn(scratch, version, "0.11")), version).toBeUndefined();
			}
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	it("refuse any release past the line while they are there, and let it pack once they are gone", () => {
		const scratch = mkdtempSync(join(tmpdir(), "legacy-"));

		try {
			for (const version of ["0.12.0", "0.12.3", "1.0.0", "0.12.0-r1.gabc1234"]) {
				expect(legacyRefusal(carrierIn(scratch, version, "0.11")), version).toBe(
					`${version} is past the 0.11 line, the last whose callees answer a caller naming no rpc bare, and packages/server/src/log/legacy.ts is still there: delete it, and every legacy piece with it, before releasing`,
				);
			}

			rmSync(join(scratch, "packages/server", LEGACY_FILE));
			expect(legacyRefusal(carrierIn(scratch, "0.12.0", undefined))).toBeUndefined();
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	it("refuse pnpm pack:release's packing of the next line, before anything is built or packed", async () => {
		const scratch = mkdtempSync(join(tmpdir(), "legacy-"));

		try {
			const line = carrierIn(scratch, "0.12.0", "0.11");

			await expect(packLine(line)).rejects.toThrow(PackRefusal);
			await expect(packLine(line)).rejects.toThrow(/0\.12\.0 is past the 0\.11 line/);
			expect(existsSync(line.out)).toBe(false);
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	it("tell a release line by its major and minor alone, and a prerelease of a later line as past it", () => {
		expect(pastLine("0.11.1", "0.11")).toBe(false);
		expect(pastLine("0.11.0", "0.11")).toBe(false);
		expect(pastLine("0.10.9", "0.11")).toBe(false);
		expect(pastLine("0.12.0", "0.11")).toBe(true);
		expect(pastLine("1.0.0", "0.11")).toBe(true);
		expect(pastLine("0.12.0-r1.gabc1234", "0.11")).toBe(true);
	});
});
