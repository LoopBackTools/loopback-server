import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { valid } from "semver";
import { describe, expect, it, vi } from "vitest";
import { PackRefusal, packRelease, PinRefusal, runReleaseScript } from "../../src/release/index.ts";
import { peerRangesOf, stampedWhile, unreleasedVersion } from "../../src/release/pack.ts";
import type { Json } from "../json.ts";
import { settled } from "../settled.ts";

const CLIENT = "@loopbacktools/client";
const INBOX = "@loopbacktools/inbox";
const APP = "@loopbacktools/app";

/** What `run` throws, or `undefined` when it returns. */
// oxlint-disable-next-line anti-slop/no-unknown-returns, quality/no-unknown-returns -- conflict: what a function throws is unknown, as its catch clause holds it, and naming it anything else is an assertion no-unsafe-type-assertion refuses
const thrownBy = (run: () => void): unknown => {
	try {
		run();

		return undefined;
	} catch (error) {
		return error;
	}
};

describe("the peer ranges a release records", () => {
	it("are the ranges its packages declare, apart from the line's own packages", () => {
		expect(
			peerRangesOf([
				{ name: INBOX, peerDependencies: { effect: "^4.1.4", [CLIENT]: "^0.8.0-dev.0" } },
				{
					name: APP,
					peerDependencies: { [CLIENT]: "^0.8.0-dev.0", [INBOX]: "^0.8.0-dev.0", effect: "^4.1.4" },
				},
				{ name: "@loopbacktools/other" },
			]),
		).toEqual({ [CLIENT]: "^0.8.0-dev.0", effect: "^4.1.4" });
	});

	it("refuse a peer two packages declare with different ranges, naming both", () => {
		expect(
			thrownBy(() =>
				peerRangesOf([
					{ name: INBOX, peerDependencies: { effect: "^4.1.4" } },
					{ name: APP, peerDependencies: { effect: "^4.1.3" } },
				]),
			),
		).toStrictEqual(
			new PackRefusal(
				`effect is declared ^4.1.4 by ${INBOX} and ^4.1.3 by ${APP}: declare one range`,
			),
		);
	});
});

describe("the version an unreleased line is packed at", () => {
	const commit = "34fd463b2a51e8f1c07d9e6a5b3c4d2e1f0a9b8c";

	it.each([
		["a version with a prerelease, appended to it", "0.8.0-dev.0", "0.8.0-dev.0.r4.g34fd463"],
		["a version without one, as its prerelease", "0.8.0", "0.8.0-r4.g34fd463"],
		[
			"a version with build metadata, before it",
			"1.2.0-rc.1+build.7",
			"1.2.0-rc.1.r4.g34fd463+build.7",
		],
	])("names the open revision and the commit, for %s", (_, version, stamped) => {
		expect(unreleasedVersion(version, 4, commit)).toBe(stamped);
		// `valid` leaves build metadata out of the version it returns.
		expect(valid(stamped)).toBe(stamped.split("+")[0]);
	});

	it("keeps a short sha that is all digits, with a leading zero, valid semver", () => {
		// A numeric prerelease identifier can't have a leading zero, which `g` keeps it from being.
		expect(valid("0.8.0-dev.0.r4.0123456")).toBeNull();
		const stamped = unreleasedVersion("0.8.0-dev.0", 4, "0123456789012345678901234567890123456789");
		expect(stamped).toBe("0.8.0-dev.0.r4.g0123456");
		expect(valid(stamped)).toBe(stamped);
	});

	it("refuses a version that is not semver", () => {
		expect(thrownBy(() => unreleasedVersion("0.8", 4, commit))).toStrictEqual(
			new PackRefusal("the line's version, 0.8, is not a semver version"),
		);
	});
});

const manifestsIn = (root: string) =>
	Promise.all(
		["inbox", "app"].map((folder) =>
			readFile(join(root, "packages", folder, "package.json"), "utf8"),
		),
	);

describe("the manifests an unreleased line is packed with", () => {
	const STAMPED = "0.8.0-dev.0.r4.g34fd463";

	// Each manifest as committed, the second without a final newline: its own bytes are put back.
	const own = {
		[INBOX]: `{\n\t"name": "${INBOX}",\n\t"version": "0.8.0-dev.0",\n\t"files": ["dist"]\n}\n`,
		[APP]: `{\n  "name": "${APP}",\n  "version": "0.8.0-dev.0",\n  "private": false\n}`,
	};

	/** A workspace holding the two packages, as committed, and what `run` makes of it. */
	const inWorkspace = async (run: (root: string) => Promise<void>) => {
		const root = await mkdtemp(join(tmpdir(), "pack-stamp-"));

		try {
			for (const [name, bytes] of Object.entries(own)) {
				// oxlint-disable-next-line no-await-in-loop -- the fixture's files and links are made one after another, each where the one before it left the folders: made together, they would race on the folders they share
				await mkdir(join(root, "packages", name.split("/")[1]!), { recursive: true });
				// oxlint-disable-next-line no-await-in-loop -- the fixture's files and links are made one after another, each where the one before it left the folders: made together, they would race on the folders they share
				await writeFile(join(root, "packages", name.split("/")[1]!, "package.json"), bytes);
			}

			await run(root);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	};

	const workspaceAt = (root: string) => ({
		options: {
			root,
			out: join(root, "release"),
			carrier: APP,
			folders: { [INBOX]: "packages/inbox", [APP]: "packages/app" },
			mustShip: {},
			superseded: [],
		},
		root,
		names: [INBOX, APP],
		scratch: root,
	});

	it("are at the stamped version and private while it is packed, so no registry takes them", async () => {
		await inWorkspace(async (root) => {
			const packed = await stampedWhile(workspaceAt(root), STAMPED, async () =>
				(await manifestsIn(root)).map((text) => {
					const manifest: Json = JSON.parse(text);

					return manifest;
				}),
			);

			expect(packed).toStrictEqual([
				{ name: INBOX, version: STAMPED, files: ["dist"], private: true },
				{ name: APP, version: STAMPED, private: true },
			]);
		});
	});

	it("are their own bytes again once it is packed", async () => {
		await inWorkspace(async (root) => {
			await stampedWhile(workspaceAt(root), STAMPED, async () => undefined);
			expect(await manifestsIn(root)).toStrictEqual([own[INBOX], own[APP]]);
		});
	});

	it("are their own bytes again when packing fails, and the failure is what it throws", async () => {
		await inWorkspace(async (root) => {
			const failure = new PackRefusal(`${APP}'s tarball holds nothing under dist/`);

			const thrown = await settled(
				stampedWhile(workspaceAt(root), STAMPED, async () => {
					throw failure;
				}),
			);

			expect(thrown).toBe(failure);
			expect(await manifestsIn(root)).toStrictEqual([own[INBOX], own[APP]]);
		});
	});
});

describe("packing a release", () => {
	// Nothing is read or run before the line is refused: the workspace does not exist.
	const options = {
		root: "/nonexistent/workspace",
		out: "/nonexistent/workspace/release",
		carrier: APP,
		folders: { [INBOX]: "packages/inbox", [APP]: "packages/app" },
		mustShip: { [APP]: ["dist/"] },
		superseded: ["@loopbacktools/old-inbox"],
	};

	it.each([
		[
			"a carrier that is not one of its packages",
			{ ...options, carrier: CLIENT },
			`the carrier, ${CLIENT}, is not one of its packages`,
		],
		[
			"a package outside @loopbacktools",
			{ ...options, folders: { ...options.folders, "left-pad": "packages/left-pad" } },
			"left-pad is not a @loopbacktools package",
		],
		[
			"a package it also supersedes",
			{ ...options, superseded: [INBOX] },
			`${INBOX} is both released and superseded`,
		],
		[
			"a line whose contract has a revision still being built",
			{ ...options, openRevisions: { [INBOX]: 4 } },
			`revision 4 of ${INBOX} is open: freeze it (pnpm freeze, after setting OPEN_REVISION to undefined) before releasing, as a published revision can't be taken back`,
		],
		[
			"a line whose other contract has a revision still being built, though its first has none",
			{ ...options, openRevisions: { [INBOX]: undefined, [APP]: 1 } },
			`revision 1 of ${APP} is open: freeze it (pnpm freeze, after setting OPEN_REVISION to undefined) before releasing, as a published revision can't be taken back`,
		],
		[
			"a line whose contracts each have a revision still being built",
			{ ...options, openRevisions: { [INBOX]: 4, [APP]: 1 } },
			`revision 4 of ${INBOX} and revision 1 of ${APP} are open: freeze each (pnpm freeze, after setting OPEN_REVISION to undefined) before releasing, as a published revision can't be taken back`,
		],
		[
			"an unreleased line whose contracts have no revision being built",
			{ ...options, openRevisions: { [INBOX]: undefined }, unreleased: true },
			"no revision of the line's contracts is open: pack a release with pnpm pack:release",
		],
		[
			"something to ship from a package it does not release",
			{ ...options, mustShip: { [CLIENT]: ["dist/"] } },
			`${CLIENT} must ship dist/, but it is not one of the packages`,
		],
		// Packing empties the tarballs' folder first.
		[
			"tarballs written over the workspace",
			{ ...options, out: "/nonexistent/workspace" },
			"the tarballs' folder, /nonexistent/workspace, holds the workspace, which packing would empty",
		],
		[
			"tarballs written over a folder that holds the workspace",
			{ ...options, out: "/nonexistent" },
			"the tarballs' folder, /nonexistent, holds the workspace, which packing would empty",
		],
		[
			"tarballs written over a package",
			{ ...options, out: "/nonexistent/workspace/packages/inbox" },
			`the tarballs' folder, /nonexistent/workspace/packages/inbox, is in ${INBOX}'s folder, which packing would empty`,
		],
		[
			"tarballs written inside a package",
			{ ...options, out: "packages/app/release" },
			`the tarballs' folder, /nonexistent/workspace/packages/app/release, is in ${APP}'s folder, which packing would empty`,
		],
	])("refuses %s before anything is built", async (_, refused, reason) => {
		expect(await settled(packRelease(refused))).toStrictEqual(new PackRefusal(reason));
	});

	it("refuses tarballs written into a package through a link to the workspace", async () => {
		const at = await mkdtemp(join(tmpdir(), "pack-out-"));

		try {
			const workspace = join(at, "workspace");
			await mkdir(join(workspace, "packages", "app"), { recursive: true });
			await symlink(workspace, join(at, "link"), "dir");
			const out = join(at, "link", "packages", "app", "release");
			expect(await settled(packRelease({ ...options, root: workspace, out }))).toStrictEqual(
				new PackRefusal(
					`the tarballs' folder, ${out}, is in ${APP}'s folder, which packing would empty`,
				),
			);
		} finally {
			await rm(at, { recursive: true, force: true });
		}
	});
});

/** What `runReleaseScript` settled with running `work`, what it told stderr, and its exit code. */
const ran = async (work: () => Promise<void>) => {
	const told = vi.spyOn(console, "error").mockImplementation(() => undefined);
	const before = process.exitCode;
	process.exitCode = undefined;

	try {
		const thrown = await settled(runReleaseScript("pack-test", work));

		return { thrown, told: told.mock.calls, exitCode: process.exitCode };
	} finally {
		told.mockRestore();
		process.exitCode = before;
	}
};

describe("a release script", () => {
	it.each([
		["a PackRefusal", new PackRefusal("revision 4 of the contract is open")],
		["a PinRefusal", new PinRefusal("revision 4 of the contract is open")],
	])(
		"tells %s as its refusal, named for the script and without a stack, and exits 1",
		async (_, refusal) => {
			expect(
				await ran(async () => {
					throw refusal;
				}),
			).toStrictEqual({
				thrown: undefined,
				told: [["pack-test: revision 4 of the contract is open"]],
				exitCode: 1,
			});
		},
	);

	it("throws any other failure, as a fault is, telling nothing", async () => {
		const fault = new TypeError("not a refusal");

		expect(
			await ran(async () => {
				throw fault;
			}),
		).toStrictEqual({ thrown: fault, told: [], exitCode: undefined });
	});

	it("tells nothing once its work is done", async () => {
		expect(await ran(async () => undefined)).toStrictEqual({
			thrown: undefined,
			told: [],
			exitCode: undefined,
		});
	});
});
