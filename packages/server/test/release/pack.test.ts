import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PackRefusal, packRelease } from "../../src/release/index.ts";
import { peerRangesOf } from "../../src/release/pack.ts";

const CLIENT = "@loopbacktools/client";
const INBOX = "@loopbacktools/inbox";
const APP = "@loopbacktools/app";

/** What `run` throws, or `undefined` when it returns. */
const thrownBy = (run: () => unknown): unknown => {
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
			{ ...options, openRevision: 4 },
			"revision 4 of the contract is open: freeze it (pnpm freeze, after setting OPEN_REVISION to undefined) before releasing, as a published revision can't be taken back",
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
		expect(await packRelease(refused).catch((error: unknown) => error)).toStrictEqual(
			new PackRefusal(reason),
		);
	});

	it("refuses tarballs written into a package through a link to the workspace", async () => {
		const at = await mkdtemp(join(tmpdir(), "pack-out-"));
		try {
			const workspace = join(at, "workspace");
			await mkdir(join(workspace, "packages", "app"), { recursive: true });
			await symlink(workspace, join(at, "link"), "dir");
			const out = join(at, "link", "packages", "app", "release");
			expect(
				await packRelease({ ...options, root: workspace, out }).catch((error: unknown) => error),
			).toStrictEqual(
				new PackRefusal(
					`the tarballs' folder, ${out}, is in ${APP}'s folder, which packing would empty`,
				),
			);
		} finally {
			await rm(at, { recursive: true, force: true });
		}
	});
});
