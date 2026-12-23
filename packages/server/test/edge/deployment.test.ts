import { REVISION } from "@loopbacktools/contract/schema";
import { describe, expect, it } from "vitest";
import { budgetsFor } from "../../src/edge/budgets.ts";
import { callsOf } from "../../src/edge/deployment.ts";
import { APP_INBOX, NO_PEOPLE, Unauthorized } from "../../src/edge/ports.ts";
import type { Access, Admitted, FeedbackReport } from "../../src/edge/ports.ts";
import { revisionCheck } from "../../src/edge/revision.ts";
import { TAKING_FEEDBACK } from "./deployment.ts";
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

/** A deployment's calls, whose cores record the workspace, access and request each lookup is made with. */
const recording = () => {
	const asked: Array<[string, Access | null, string]> = [];
	// SAFETY: the revision check calls the core's revision, and nothing else of it.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in with only what the test calls: a whole one would answer, with what the test made up, a call the code under test makes by mistake, which throws today
	const core = { revision: async () => REVISION } as CoreRpc;

	const callFor = callsOf({
		cores: {
			of: (workspace: string, access: Access | null, requestId: string) => {
				asked.push([workspace, access, requestId]);

				return core;
			},
		},
		checkRevision: revisionCheck({ delayMs: 0 }),
		meter: undefined,
		inbox: APP_INBOX,
		people: NO_PEOPLE,
		feedback: TAKING_FEEDBACK,
		budgets: budgetsFor("free"),
		build: undefined,
	});

	return { callFor, asked };
};

const scope = { waitUntil: () => {}, requestId: "request-1" };
const request = new Request("https://loopback.test/api/v1/snapshot");

describe("a call's way to a workspace's core", () => {
	it("hands the cores what the gate verified, for the workspace it verified", async () => {
		const { callFor, asked } = recording();
		await callFor(request, scope, ADMITTED, REVISION).core("acme");
		expect(asked).toEqual([["acme", ACCESS, "request-1"]]);
	});

	it("hands the cores no access for any other workspace, which no gate vouched for", async () => {
		const { callFor, asked } = recording();
		await callFor(request, scope, ADMITTED, REVISION).core("elsewhere");
		await callFor(request, scope, null, REVISION).core("acme");
		expect(asked).toEqual([
			["elsewhere", null, "request-1"],
			["acme", null, "request-1"],
		]);
	});
});

describe("who a call tells the core is calling", () => {
	it("is who the gate let in, with how recent their sign-in is, whatever the gate said of it", () => {
		const { callFor } = recording();

		for (const freshUntil of [1_795_449_163_000, "never", "unbounded"] as const) {
			expect(callFor(request, scope, { ...ADMITTED, freshUntil }, REVISION).caller).toEqual({
				space: "default",
				actor: { id: "owner" },
				role: "owner",
				freshUntil,
			});
		}
	});

	it("is no one for an upload, whose sign-in is never recent", () => {
		const { callFor } = recording();

		expect(callFor(request, scope, null, REVISION).caller).toEqual({
			space: "",
			actor: { id: "anonymous" },
			role: "member",
			freshUntil: "never",
		});
	});
});

describe("a call for a caller whose credential has run out", () => {
	const REPORT: FeedbackReport = {
		schema_version: 1,
		submission_id: "s1",
		source: "mcp",
		message: "The inbox lost a reply.",
		type: "bug",
		impact: "blocked",
		fields: {},
	};

	const RUN_OUT = new Unauthorized({ reason: "The token has expired." });

	it("isn't made, and one for no one, whose address is the credential, is", () => {
		const { callFor } = recording();
		const over = { ...ADMITTED, expiresAt: Date.now() };

		expect(() => callFor(request, scope, over, REVISION)).toThrow(RUN_OUT);
		expect(callFor(request, scope, null, REVISION).access).toBeNull();
	});

	it("is refused everything it acts through, from the moment it runs out", async () => {
		const { callFor } = recording();
		const call = callFor(request, scope, { ...ADMITTED, expiresAt: Date.now() + 200 }, REVISION);
		const core = await call.core("acme");
		expect(await core.revision()).toBe(REVISION);

		expect(
			call.inbox.url({ origin: "https://loopback.test", workspace: "acme", space: "default" }),
		).toMatch(/^https:\/\/loopback\.test\//);

		await new Promise((resolve) => {
			setTimeout(resolve, 250);
		});

		expect(() => core.revision()).toThrow(RUN_OUT);
		expect(() => call.people.list(ACCESS)).toThrow(RUN_OUT);
		expect(() => call.feedback?.submit(REPORT, "reporter")).toThrow(RUN_OUT);

		expect(() =>
			call.inbox.url({ origin: "https://loopback.test", workspace: "acme", space: "default" }),
		).toThrow(RUN_OUT);
	});
});
