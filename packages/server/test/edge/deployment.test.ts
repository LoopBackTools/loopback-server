import { REVISION } from "@loopbacktools/contract/schema";
import { describe, expect, it } from "vitest";
import { budgetsFor } from "../../src/edge/budgets.ts";
import { callFor } from "../../src/edge/deployment.ts";
import type { Deployment } from "../../src/edge/deployment.ts";
import { APP_INBOX } from "../../src/edge/ports.ts";
import type { Access, Admitted } from "../../src/edge/ports.ts";
import { revisionCheck } from "../../src/edge/revision.ts";
import type { CoreRpc } from "../../src/rpc/wire.ts";

const ACCESS: Access = {
	workspace: "acme",
	space: "default",
	actor: { id: "owner" },
	role: "owner",
	as: "person",
};

/** Let in by a gate that holds sign-ins to a most age: fresh until an instant it read. */
const ADMITTED: Admitted = {
	access: ACCESS,
	expiresAt: Number.POSITIVE_INFINITY,
	freshUntil: 1_795_449_163_000,
	claims: {},
};

/** A deployment whose cores record the workspace, access and request each lookup is made with. */
const recording = () => {
	const asked: Array<[string, Access | null, string]> = [];
	// SAFETY: the revision check calls the core's revision, and nothing else of it.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in with only what the test calls: a whole one would answer, with what the test made up, a call the code under test makes by mistake, which throws today
	const core = { revision: async () => REVISION } as CoreRpc;

	// SAFETY: the code under test reads a deployment's cores, its revision check, meter, inbox and
	// budgets, which this has.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in with only what the test calls: a whole one would answer, with what the test made up, a call the code under test makes by mistake, which throws today
	const deployment = {
		cores: {
			of: (workspace: string, access: Access | null, requestId: string) => {
				asked.push([workspace, access, requestId]);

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
		expect(asked).toEqual([["acme", ACCESS, "request-1"]]);
	});

	it("hands the cores no access for any other workspace, which no gate vouched for", async () => {
		const { deployment, asked } = recording();
		await callFor(deployment, request, scope, ADMITTED).core("elsewhere");
		await callFor(deployment, request, scope, null).core("acme");
		expect(asked).toEqual([
			["elsewhere", null, "request-1"],
			["acme", null, "request-1"],
		]);
	});
});

describe("who a call tells the core is calling", () => {
	it("is who the gate let in, with how recent their sign-in is, whatever the gate said of it", () => {
		const { deployment } = recording();

		for (const freshUntil of [1_795_449_163_000, "never", "unbounded"] as const) {
			expect(callFor(deployment, request, scope, { ...ADMITTED, freshUntil }).caller).toEqual({
				space: "default",
				actor: { id: "owner" },
				role: "owner",
				freshUntil,
			});
		}
	});

	it("is no one for an upload, whose sign-in is never recent", () => {
		const { deployment } = recording();

		expect(callFor(deployment, request, scope, null).caller).toEqual({
			space: "",
			actor: { id: "anonymous" },
			role: "member",
			freshUntil: "never",
		});
	});
});
