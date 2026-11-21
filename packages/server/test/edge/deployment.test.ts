import { REVISION } from "@loopbacktools/contract/schema";
import { describe, expect, it } from "vitest";
import { budgetsFor } from "../../src/edge/budgets.ts";
import { callFor } from "../../src/edge/deployment.ts";
import type { Deployment } from "../../src/edge/deployment.ts";
import { APP_INBOX } from "../../src/edge/ports.ts";
import type { Access, Admitted } from "../../src/edge/ports.ts";
import { revisionCheck } from "../../src/edge/revision.ts";
import type { CoreRpc } from "../../src/rpc.ts";

const ACCESS: Access = {
	workspace: "acme",
	space: "default",
	actor: { id: "owner" },
	role: "owner",
	as: "person",
};

const ADMITTED: Admitted = { access: ACCESS, expiresAt: Number.POSITIVE_INFINITY, claims: {} };

/** A deployment whose cores record the workspace and access each lookup is made with. */
const recording = () => {
	const asked: Array<[string, Access | null]> = [];
	// SAFETY: the revision check calls the core's revision, and nothing else of it.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in with only what the test calls: a whole one would answer, with what the test made up, a call the code under test makes by mistake, which throws today
	const core = { revision: async () => REVISION } as CoreRpc;

	// SAFETY: the code under test reads a deployment's cores, its revision check, meter, inbox and
	// budgets, which this has.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in with only what the test calls: a whole one would answer, with what the test made up, a call the code under test makes by mistake, which throws today
	const deployment = {
		cores: {
			of: (workspace: string, access: Access | null) => {
				asked.push([workspace, access]);

				return core;
			},
		},
		checkRevision: revisionCheck({ delayMs: 0 }),
		meter: undefined,
		inbox: APP_INBOX,
		budgets: budgetsFor("free"),
	} as Deployment;

	return { deployment, asked };
};

const scope = { waitUntil: () => {}, requestId: "request-1" };
const request = new Request("https://loopback.test/api/v1/snapshot");

describe("a call's way to a workspace's core", () => {
	it("hands the cores what the gate verified, for the workspace it verified", async () => {
		const { deployment, asked } = recording();
		await callFor(deployment, request, scope, ADMITTED).core("acme");
		expect(asked).toEqual([["acme", ACCESS]]);
	});

	it("hands the cores no access for any other workspace, which no gate vouched for", async () => {
		const { deployment, asked } = recording();
		await callFor(deployment, request, scope, ADMITTED).core("elsewhere");
		await callFor(deployment, request, scope, null).core("acme");
		expect(asked).toEqual([
			["elsewhere", null],
			["acme", null],
		]);
	});
});
