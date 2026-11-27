import type { Ask, Person } from "@loopbacktools/contract";
import { env } from "cloudflare:workers";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { NO_PEOPLE, RetryLater, rpcOf, tokensPeople } from "../../src/edge/index.ts";
import type { People } from "../../src/edge/index.ts";
import { api, deploy, json, question } from "./helpers.ts";

/**
 * Who a thread may be shared with is the deployment's to say, through its `people` port: the core
 * can't know who is a member, so the edge refuses a person the workspace doesn't list, before any
 * core is reached.
 */

/** Shares the owner's thread, as the owner, with these. */
const share = (
	askId: string,
	audience: { readonly groups?: ReadonlyArray<string>; readonly people?: ReadonlyArray<string> },
	edge: ReturnType<typeof deploy>,
) =>
	api(`/asks/${askId}/audience?owner=owner`, {
		...json({ workspace: false, groups: [], canDecide: false, ...audience }, "PUT"),
		edge,
	});

/** Someone the people port lists, by id alone. */
const asPerson = (id: string): Person => ({ id });

/** The people port, with each lookup counted in `lookups`. */
const counting = (lookups: Array<string>): People => {
	const named = tokensPeople(env.LOOPBACK_TOKENS);

	return {
		list: (access) => {
			lookups.push(access.workspace);

			return named.list(access);
		},
	};
};

/** An edge whose people are these, and which records each workspace it is asked for a core of. */
const recording = (people: People, reached: Array<string>) =>
	deploy({
		people: () => people,
		cores: (bindings) => ({
			of: (workspace) => {
				reached.push(workspace);

				return rpcOf(bindings.CORE);
			},
		}),
	});

describe("sharing a thread with people", () => {
	it("shares with a person the workspace lists, and refuses one it doesn't before any core is reached", async () => {
		const askId = await question("Who may see this?");
		const reached: Array<string> = [];

		const edge = recording(
			{ list: () => Effect.succeed([{ id: "dee" }, { id: "priya" }]) },
			reached,
		);

		const shared = await share(askId, { people: ["priya"] }, edge);
		expect(shared.status).toBe(200);
		expect(reached).toEqual(["default"]);
		reached.length = 0;

		const refused = await share(askId, { people: ["mallory"] }, edge);
		expect(refused.status).toBe(422);
		expect(await refused.json()).toEqual({
			code: "audience.unknown_person",
			message: "This workspace has no person mallory.",
		});
		expect(reached).toEqual([]);
	});

	it("names only the person it doesn't list, once, when others are listed", async () => {
		const askId = await question("Who may see this, one in two?");

		const edge = recording({ list: () => Effect.succeed([{ id: "priya" }]) }, []);

		const refused = await share(askId, { people: ["priya", "mallory", "mallory"] }, edge);
		expect(refused.status).toBe(422);
		expect(await refused.json()).toEqual({
			code: "audience.unknown_person",
			message: "This workspace has no person mallory.",
		});
	});

	it("answers a lookup that is briefly unavailable as GET /people does, reaching no core", async () => {
		const askId = await question("Who may see this, while it's updating?");
		const reached: Array<string> = [];

		const edge = recording(
			{ list: () => Effect.die(new RetryLater("Loopback is being updated.")) },
			reached,
		);

		const listed = await api("/people", { edge });
		const shared = await share(askId, { people: ["priya"] }, edge);
		expect(listed.status).toBe(503);
		expect(shared.status).toBe(listed.status);
		expect(shared.headers.get("Retry-After")).toBe(listed.headers.get("Retry-After"));
		expect(await shared.json()).toEqual(await listed.json());
		expect(reached).toEqual([]);
	});

	it("refuses every person the workspace doesn't list, naming them, when it lists no one", async () => {
		const askId = await question("Who may see this, with no one listed?");
		const edge = deploy({ people: () => NO_PEOPLE });

		const refused = await share(askId, { people: ["priya", "ada"] }, edge);
		expect(refused.status).toBe(422);
		expect(await refused.json()).toEqual({
			code: "audience.unknown_person",
			message: "This workspace has no person priya, ada.",
		});
	});

	it("lets the owner name themselves where the workspace lists no one, as the core leaves them out", async () => {
		const askId = await question("Who may see this, but me?");
		const edge = deploy({ people: () => NO_PEOPLE });

		const shared = await share(askId, { people: ["owner"] }, edge);
		expect(shared.status).toBe(200);
		expect((await shared.json<Ask>()).audience).not.toHaveProperty("people");
	});

	it("refuses an id no person can have before asking who the workspace has", async () => {
		const askId = await question("Who may see this, by no name?");
		const lookups: Array<string> = [];
		const edge = deploy({ people: () => counting(lookups) });

		const refused = await Promise.all(
			["", "p".repeat(257)].map(async (id) => {
				const answer = await share(askId, { people: [id] }, edge);

				return { status: answer.status, body: await answer.json() };
			}),
		);

		expect(refused).toEqual([
			{ status: 400, body: expect.objectContaining({ code: "request.invalid" }) },
			{ status: 400, body: expect.objectContaining({ code: "request.invalid" }) },
		]);
		expect(lookups).toEqual([]);
	});

	it("shares with exactly a hundred people", async () => {
		const askId = await question("Who may see this, a hundred of them?");
		const hundred = Array.from({ length: 100 }, (_, index) => `p${String(index).padStart(3, "0")}`);
		const edge = deploy({ people: () => ({ list: () => Effect.succeed(hundred.map(asPerson)) }) });

		const shared = await share(askId, { people: hundred }, edge);
		expect(shared.status).toBe(200);
		expect((await shared.json<Ask>()).audience.people).toEqual(hundred);
	});

	it("doesn't ask who the workspace has when no one is named", async () => {
		const askId = await question("Who may see this, by group?");
		const lookups: Array<string> = [];
		const edge = deploy({ people: () => counting(lookups) });

		expect((await share(askId, { groups: [] }, edge)).status).toBe(200);
		expect((await share(askId, { people: [] }, edge)).status).toBe(200);
		expect(lookups).toEqual([]);

		expect((await share(askId, { people: ["ada"] }, edge)).status).toBe(200);
		expect(lookups).toHaveLength(1);
	});
});
