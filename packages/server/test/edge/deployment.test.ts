import { REVISION } from "@loopbacktools/contract/schema";
import { describe, expect, it } from "vitest";
import { budgetsFor } from "../../src/edge/budgets.ts";
import { callFor } from "../../src/edge/deployment.ts";
import type { Deployment } from "../../src/edge/deployment.ts";
import { APP_INBOX } from "../../src/edge/ports.ts";
import type { Access, Admitted } from "../../src/edge/ports.ts";
import { makeRevisionCheck } from "../../src/edge/revision.ts";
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
	const core = { revision: async () => REVISION } as unknown as CoreRpc;

	const deployment = {
		cores: {
			of: (workspace: string, access: Access | null) => {
				asked.push([workspace, access]);

				return core;
			},
		},
		checkRevision: makeRevisionCheck({ delayMs: 0 }),
		meter: undefined,
		inbox: APP_INBOX,
		budgets: budgetsFor("free"),
	} as unknown as Deployment;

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
