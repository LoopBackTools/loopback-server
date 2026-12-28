import type { Group, ServerEvent } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { newGroupId } from "../../src/core/domain/ids.ts";
import { MAX_GROUPS_PER_WORKSPACE } from "../../src/core/space/groups.ts";
import { spaceClient } from "../../src/core/space/rpc.ts";
import type { CallEnvelope } from "../../src/core/space/rpc.ts";
import { eventsUpgrade } from "../../src/rpc/index.ts";
import type { Caller } from "../../src/rpc/index.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { holdWorkspace, releaseWorkspace } from "./clock.ts";
import {
	drain,
	emptyGroups,
	groupsHolding,
	inGroups,
	personStub,
	spaceClientFor,
	workspaceStub,
} from "./stores.ts";

/**
 * A workspace's groups live in its store: its owners and admins make, rename, fill and remove them,
 * and a person is in at most a hundred. Each workspace socket holds its reader's own groups as
 * principals, found by the store as it opens, and a change in who is in a group closes the
 * workspace sockets of the people it moved, so each reconnects holding its groups as they are now.
 * Every call goes through the core's entry point, as an edge makes it.
 */

/** A group the caller makes, through the core. */
const made = async (caller: Caller, name: string): Promise<Group> => {
	const created = await core().Groups_create(caller, { name });

	if (created.status !== 201) {
		throw new Error(`Not made: ${JSON.stringify(created.body)}`);
	}

	return created.body;
};

/** Sets who is in a group, through the core, which must take it. */
const fill = async (caller: Caller, id: string, members: ReadonlyArray<string>): Promise<Group> => {
	const set = await core().Groups_setMembers(caller, { id, members: [...members] });

	if (set.status !== 200) {
		throw new Error(`Not set: ${JSON.stringify(set.body)}`);
	}

	return set.body;
};

/** The groups `person` is in, as the workspace's store reads them. */
const groupsOf = (space: string, person: string) =>
	inGroups(space, (groups) => groups.groupsOf(person));

/** What the workspace's store keeps with each inbox socket open on it. */
const attachments = (space: string) =>
	runInDurableObject(workspaceStub(space), (_object, state) =>
		state.getWebSockets().map((socket) => {
			const attached: {
				readonly actor: string;
				readonly principals: Array<string>;
			} = socket.deserializeAttachment();

			return attached;
		}),
	);

/** A ticket onto the caller's workspace feed, as an edge asks the core for one. */
const ticketFor = async (caller: Caller) => {
	const issued = await core().EventTickets_issue(caller, { feed: "workspace", until: null });

	if (issued.status !== 201) {
		throw new Error(`No ticket: ${JSON.stringify(issued.body)}`);
	}

	return issued.body.ticket;
};

/**
 * An accepted socket upgrade, listened to: the frames it has heard and how it closed, once its
 * first frame, which says the store has accepted it and keeps what it holds, has come.
 */
const listened = async (response: Response) => {
	expect(response.status).toBe(101);
	const socket = response.webSocket;

	if (socket === null) {
		throw new Error("No socket.");
	}

	const frames: Array<ServerEvent> = [];
	const { promise: opened, resolve: first } = Promise.withResolvers<void>();

	const closed = new Promise<{ readonly code: number; readonly reason: string }>((resolve) => {
		socket.addEventListener("close", (event) =>
			resolve({ code: event.code, reason: event.reason }),
		);
	});

	socket.addEventListener("message", (event) => {
		frames.push(JSON.parse(String(event.data)));
		first();
	});
	socket.accept();
	await opened;

	return { socket, frames, closed };
};

/** An inbox socket opened with a ticket, through the core, as an edge opens it. */
const open = async (ticket: string) =>
	listened(await core().fetch(eventsUpgrade(ticket, { Upgrade: "websocket" })));

/** An inbox socket on the caller's workspace feed, opened as an edge opens it. */
const follow = async (caller: Caller) => open(await ticketFor(caller));

/**
 * Whether the workspace's store holds an open inbox socket of the person's, read inside it: a change
 * that closes someone's socket closes it inside the request that made it, so once that request has
 * answered, a socket it closed is closing already, however slowly its close reaches the other end.
 */
const holdsOpen = (
	stub: DurableObjectStub<Rpc.DurableObjectBranded | undefined>,
	person: string,
): Promise<boolean> =>
	runInDurableObject(stub, (_object, state) =>
		state.getWebSockets().some((socket) => {
			const attached: { readonly actor?: unknown } | null = socket.deserializeAttachment();

			return attached?.actor === person && socket.readyState === WebSocket.READY_STATE_OPEN;
		}),
	);

/** What a socket closed with within a second, or that it is still open. */
const closedWithin = <A>(closed: Promise<A>) =>
	Promise.race([
		closed,
		new Promise<"still open">((resolve) => {
			setTimeout(() => resolve("still open"), 1000);
		}),
	]);

const GROUPS_CHANGED = { code: 4001, reason: "Your groups changed." };

describe("a workspace's groups", () => {
	it("reads an ask shared with no one as one with no people named, so an edge from before people reads it", async () => {
		const owner = callerFor("owner", crypto.randomUUID(), "owner");

		const asked = await core().askQuestion(
			owner,
			{ questions: [{ question: "Ship it on Friday?" }], project: "core-test" },
			undefined,
			undefined,
			undefined,
		);

		if (asked.outcome !== "started") {
			throw new Error(asked.outcome);
		}

		const ask = { id: asked.askId, owner: "owner" };
		const read = await core().Asks_read(owner, ask);
		expect(read.status === 200 && read.body.audience).toEqual({
			workspace: false,
			groups: [],
			canDecide: false,
		});
		// An audience of no one person carries no `people` key, so an edge from before it still reads it.
		expect(read.status === 200 && read.body.audience).not.toHaveProperty("people");
	});

	it("tells a host which groups someone is in, and none of someone in none, not known, or removed, making no store of theirs", async () => {
		const space = crypto.randomUUID();
		const owner = callerFor("owner", space, "owner");
		await core().Session_whoami(callerFor("ada", space), {});
		const ids = [(await made(owner, "Backend")).id, (await made(owner, "Design")).id].toSorted();
		await made(owner, "Nobody's");

		for (const id of ids) {
			// oxlint-disable-next-line no-await-in-loop -- one group after another, as an owner fills them
			await fill(owner, id, ["ada"]);
		}

		expect(await core().groupsOf(space, "ada")).toEqual(ids);
		expect(await core().groupsOf(space, "owner")).toEqual([]);
		expect(await core().groupsOf(space, "nobody")).toEqual([]);

		await core().removePerson(space, "ada");
		expect(await core().groupsOf(space, "ada")).toEqual([]);
	});

	it("refuses each operation that deletes or moves authority to an owner whose sign-in's freshness it can't read, and serves one whose freshness is unbounded", async () => {
		const space = crypto.randomUUID();
		const owner = callerFor("owner", space, "owner");
		const group = await made(owner, "Backend");

		// Each operation, called as an edge on other code might call the core, with a caller no type
		// of this server's describes, and what it is refused with.
		const operations = [
			{
				name: "remove a group",
				call: (caller: Caller) => core().Groups_remove(caller, { id: group.id }),
				message: "Sign in again to remove a group: it needs a recent sign-in.",
			},
			{
				name: "set who is in a group",
				call: (caller: Caller) =>
					core().Groups_setMembers(caller, { id: group.id, members: ["ada"] }),
				message: "Sign in again to change who is in a group: it needs a recent sign-in.",
			},
		] as const;

		// What a caller across RPC could carry, which no `Caller` type lets the server build: no
		// freshness at all, and values that are neither an instant nor one the core names.
		const { freshUntil: _, ...unsaid } = owner;

		const unreadable: ReadonlyArray<readonly [string, unknown]> = [
			["no freshness", unsaid],
			["null", { ...owner, freshUntil: null }],
			["NaN", { ...owner, freshUntil: Number.NaN }],
			["Infinity", { ...owner, freshUntil: Number.POSITIVE_INFINITY }],
			["an instant as text", { ...owner, freshUntil: String(Date.now() + 60_000) }],
			["a word the core doesn't name", { ...owner, freshUntil: "always" }],
		];

		for (const operation of operations) {
			for (const [freshness, caller] of unreadable) {
				// SAFETY: the caller is built to be one the Caller type refuses: what the core does with
				// one is what this test holds.
				// oxlint-disable-next-line no-await-in-loop, typescript/no-unsafe-type-assertion -- one call after another, each once the one before has answered, so a change made by mistake fails the case that made it; and the caller is built to be one the Caller type refuses
				const answered = await operation.call(caller as Caller);

				expect({
					operation: operation.name,
					freshness,
					status: answered.status,
					body: answered.body,
				}).toEqual({
					operation: operation.name,
					freshness,
					status: 403,
					body: { code: "auth.reauthenticate", message: operation.message },
				});
			}
		}

		// Nothing changed: the group is there with no one in it.
		expect((await core().Groups_list(owner, {})).body.groups).toEqual([group]);

		const unbounded: Caller = { ...owner, freshUntil: "unbounded" };
		const served = [];

		for (const operation of operations.toReversed()) {
			// oxlint-disable-next-line no-await-in-loop -- one after another: the group is filled before it is removed
			served.push((await operation.call(unbounded)).status);
		}

		expect(served).toEqual([200, 204]);
	});

	it("asks each operation that deletes or moves authority the core's one freshness check, at its boundary: a sign-in whose freshness ends at this instant is stale, one that ends a moment on is recent", async () => {
		const space = crypto.randomUUID();
		const now = 1_795_449_163_000;
		holdWorkspace(space, now);

		try {
			const owner = callerFor("owner", space, "owner");
			const group = await made(owner, "Backend");

			// The core's clock for this workspace is held at `now`, so a sign-in whose freshness ends
			// exactly then is the boundary: stale, which an operation with a check of its own, at an `<=`,
			// would let through.
			const operations = [
				{
					name: "remove a group",
					call: (caller: Caller) => core().Groups_remove(caller, { id: group.id }),
				},
				{
					name: "set who is in a group",
					call: (caller: Caller) =>
						core().Groups_setMembers(caller, { id: group.id, members: ["ada"] }),
				},
			] as const;

			for (const operation of operations) {
				// oxlint-disable-next-line no-await-in-loop -- one after another, so a change made by mistake fails the case that made it
				const stale = await operation.call({ ...owner, freshUntil: now });

				expect({ operation: operation.name, status: stale.status }).toEqual({
					operation: operation.name,
					status: 403,
				});
			}

			// Nothing changed.
			expect((await core().Groups_list(owner, {})).body.groups).toEqual([group]);

			const served = [];

			for (const operation of operations.toReversed()) {
				// oxlint-disable-next-line no-await-in-loop -- one after another: the group is filled before it is removed
				served.push((await operation.call({ ...owner, freshUntil: now + 1000 })).status);
			}

			expect(served).toEqual([200, 204]);
		} finally {
			releaseWorkspace(space);
		}
	});

	it("makes, renames, fills and removes a group", async () => {
		const space = crypto.randomUUID();
		const owner = callerFor("owner", space);
		const group = await made(owner, "Backend");
		expect(group).toEqual({
			id: expect.stringMatching(/^[a-z2-7]{10}$/),
			name: "Backend",
			members: [],
		});
		expect(await core().Groups_rename(owner, { id: group.id, name: "Platform" })).toEqual({
			status: 200,
			body: { id: group.id, name: "Platform", members: [] },
		});
		// Each person once, in order of their ids.
		expect(
			await core().Groups_setMembers(owner, { id: group.id, members: ["bo", "ada", "bo"] }),
		).toEqual({ status: 200, body: { id: group.id, name: "Platform", members: ["ada", "bo"] } });
		expect(await groupsOf(space, "bo")).toEqual([group.id]);
		expect(await core().Groups_list(owner, {})).toEqual({
			status: 200,
			body: { groups: [{ id: group.id, name: "Platform", members: ["ada", "bo"] }] },
		});
		expect(await core().Groups_remove(owner, { id: group.id })).toEqual({
			status: 204,
			body: undefined,
		});
		expect(await core().Groups_list(owner, {})).toEqual({ status: 200, body: { groups: [] } });
		expect(await groupsOf(space, "bo")).toEqual([]);
		const missing = { status: 404, body: { code: "not_found", message: `No group ${group.id}.` } };
		expect(await core().Groups_rename(owner, { id: group.id, name: "Again" })).toEqual(missing);
		expect(await core().Groups_setMembers(owner, { id: group.id, members: ["bo"] })).toEqual(
			missing,
		);
		expect(await core().Groups_remove(owner, { id: group.id })).toEqual(missing);
		expect(await groupsOf(space, "bo")).toEqual([]);
	});

	it("takes a person's id of 1 to 256 characters, and refuses anything else as a fault", async () => {
		const space = crypto.randomUUID();
		const owner = callerFor("owner", space);
		const group = await made(owner, "Backend");
		const longest = "x".repeat(256);
		expect((await fill(owner, group.id, ["a", longest])).members).toEqual(["a", longest]);

		// The edge refuses these before the core hears of them; a store reads them as a fault, which
		// the core logs, and its caller is told only that the call died.
		for (const members of [[""], ["x".repeat(257)]]) {
			const setting = async () => core().Groups_setMembers(owner, { id: group.id, members });
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await expect(setting()).rejects.toMatchObject({
				error: { code: "CallDied", message: "The call died. The callee logged why." },
			});
		}

		expect((await core().Groups_list(owner, {})).body.groups[0]?.members).toEqual(["a", longest]);
	});

	it("lists the groups by name, then by id, whatever order they were made in and their ids sort in", async () => {
		const space = crypto.randomUUID();
		// Ids that sort against the names, drawn in an order that is neither.
		const ids = ["dddddddddd", "cccccccccc", "bbbbbbbbbb", "aaaaaaaaaa"];
		let drawn = 0;
		await inGroups(
			space,
			(groups) => Effect.forEach(["Alpha", "Beta", "Beta", "Gamma"], (name) => groups.create(name)),
			() => ids[drawn++] ?? newGroupId(),
		);
		const listed = await core().Groups_list(callerFor("owner", space), {});
		expect(listed.body.groups.map(({ id, name }) => [name, id])).toEqual([
			["Alpha", "dddddddddd"],
			["Beta", "bbbbbbbbbb"],
			["Beta", "cccccccccc"],
			["Gamma", "aaaaaaaaaa"],
		]);
	});

	it("draws another id for a new group whose first draw is taken, and stops after eight", async () => {
		const space = crypto.randomUUID();
		const owner = callerFor("owner", space);
		const taken = await made(owner, "Taken");
		const drawn: Array<string> = [];

		const kept = await inGroups(
			space,
			(groups) => groups.create("Second"),
			() => {
				drawn.push(drawn.length === 0 ? taken.id : "fresh00001");

				return drawn.at(-1) ?? "";
			},
		);

		expect(drawn).toEqual([taken.id, "fresh00001"]);
		expect(kept).toEqual({ id: "fresh00001", name: "Second", members: [] });
		// The group whose id was drawn first keeps its name.
		expect((await core().Groups_list(owner, {})).body.groups).toEqual([
			kept,
			{ id: taken.id, name: "Taken", members: [] },
		]);
		let draws = 0;
		await expect(
			inGroups(
				space,
				(groups) => groups.create("Never"),
				() => {
					draws += 1;

					return taken.id;
				},
			),
		).rejects.toThrow("No id drawn for a new group was free, in 8 draws.");
		expect(draws).toBe(8);
	});

	it("names the ids it has no group for, each once", async () => {
		const space = crypto.randomUUID();
		const owner = callerFor("owner", space);
		const design = await made(owner, "Design");
		const backend = await made(owner, "Backend");
		const platform = await made(owner, "Platform");

		// As an audience will be checked: each id the workspace lacks, once, in the order given.
		const unknown = await Effect.runPromise(
			spaceClientFor(space).unknownGroups([platform.id, "gone", design.id, "gone", "never"]),
		);

		expect(unknown).toEqual(["gone", "never"]);
		expect(
			await Effect.runPromise(spaceClientFor(space).unknownGroups([backend.id, design.id])),
		).toEqual([]);
	});

	it("lets owners and admins manage groups, and turns a member away", async () => {
		const space = crypto.randomUUID();
		const member = callerFor("ada", space, "member");

		const refused = {
			status: 403,
			body: {
				code: "groups.not_allowed",
				message: "Only the workspace's owners and admins manage groups.",
			},
		};

		expect(await core().Groups_create(member, { name: "Backend" })).toEqual(refused);
		const admin = callerFor("bo", space, "admin");
		const group = await made(admin, "Backend");
		expect(await core().Groups_rename(member, { id: group.id, name: "Mine" })).toEqual(refused);
		expect(await core().Groups_setMembers(member, { id: group.id, members: ["ada"] })).toEqual(
			refused,
		);
		expect(await core().Groups_remove(member, { id: group.id })).toEqual(refused);
		// A member still lists the groups, which none of their calls changed.
		expect(await core().Groups_list(member, {})).toEqual({
			status: 200,
			body: { groups: [group] },
		});
		const owner = callerFor("owner", space, "owner");
		expect((await core().Groups_rename(owner, { id: group.id, name: "Platform" })).status).toBe(
			200,
		);
		expect((await core().Groups_setMembers(admin, { id: group.id, members: ["ada"] })).status).toBe(
			200,
		);
		expect((await core().Groups_remove(admin, { id: group.id })).status).toBe(204);
	});

	it("opens a workspace socket with the groups its reader is in as it opens, not as its ticket was issued", async () => {
		const space = crypto.randomUUID();
		const owner = callerFor("owner", space);

		const [first, second, third] = await Promise.all(
			["One", "Two", "Three"].map((name) => made(owner, name)),
		);

		if (first === undefined || second === undefined || third === undefined) {
			throw new Error();
		}

		await fill(owner, first.id, ["ada"]);
		await fill(owner, third.id, ["bo"]);
		// The caller names no groups: the store finds hers when the socket opens.
		const ticket = await ticketFor(callerFor("ada", space));
		await fill(owner, first.id, []);
		await fill(owner, second.id, ["ada", "bo"]);
		const adas = await open(ticket);
		const held = (await attachments(space)).find((attached) => attached.actor === "ada");
		expect(held?.principals.toSorted()).toEqual([`g:${second.id}`, "u:ada", "w"].toSorted());
		adas.socket.close();
	});

	it("closes a workspace socket whose reader a membership change moved while it opened", async () => {
		const space = crypto.randomUUID();
		const stub = exports.ParkedSpace.getByName(space);

		const envelope = (reader: string): CallEnvelope => ({
			revision: REVISION,
			reader: { id: reader, groups: [] },
			store: { space },
		});

		const store = spaceClient(() => stub, envelope("owner"));
		const group = await Effect.runPromise(store.createGroup("Backend"));
		await Effect.runPromise(store.setMembers(group.id, ["bo"]));

		const upgrade = async () => {
			const { secret } = await Effect.runPromise(store.issueTicket("bo"));

			return listened(
				await stub.fetch(
					new Request(`http://space/events?ticket=${encodeURIComponent(secret)}`, {
						headers: { Upgrade: "websocket" },
					}),
				),
			);
		};

		// Bo is taken out once his accept has read his groups and before it holds his socket.
		await runInDurableObject(stub, (instance) => {
			instance.meanwhile = () => instance.call("setMembers", [group.id, []], envelope("owner"));
		});
		const bos = await upgrade();
		expect(bos.frames).toMatchObject([{ type: "snapshot" }]);
		expect(await closedWithin(bos.closed)).toEqual(GROUPS_CHANGED);
		expect((await Effect.runPromise(store.listGroups()))[0]?.members).toEqual([]);
		// One that opens with nothing moving under it stays open.
		const again = await upgrade();
		expect(await holdsOpen(stub, "bo")).toBe(true);
		again.socket.close();
	});

	it("closes the workspace sockets of the people a membership change moved", async () => {
		const space = crypto.randomUUID();
		const owner = callerFor("owner", space);
		const bo = callerFor("bo", space);
		const group = await made(owner, "Backend");
		const adas = await follow(callerFor("ada", space));
		const set = (members: ReadonlyArray<string>) => () => fill(owner, group.id, members);

		// Each change that moves bo, after one that leaves him where he is.
		const changes = [
			[
				"bo is added",
				() => core().Groups_rename(owner, { id: group.id, name: "Platform" }),
				set(["bo", "cy"]),
			],
			["bo is removed", set(["bo", "cy", "dan"]), set(["cy"])],
			["bo is added again", set(["cy", "dan"]), set(["bo", "cy"])],
			[
				"the group is removed",
				set(["bo", "dan"]),
				() => core().Groups_remove(owner, { id: group.id }),
			],
		] as const;

		for (const [change, unmoved, moved] of changes) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const bos = await follow(bo);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await unmoved();
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await holdsOpen(workspaceStub(space), "bo"), change).toBe(true);
			// The store hibernates with the socket open, and finds it again from what it keeps.
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await evictDurableObject(workspaceStub(space));
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await moved();
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await bos.closed, change).toEqual(GROUPS_CHANGED);
		}

		// Ada was never in it: hers stays open throughout.
		expect(await holdsOpen(workspaceStub(space), "ada")).toBe(true);
		expect(adas.socket.readyState).toBe(WebSocket.READY_STATE_OPEN);
		adas.socket.close();
	});

	it("keeps the socket of someone in a hundred groups within its attachment budget", async () => {
		const space = crypto.randomUUID();
		// An id as long as a login's might be; a token gate's are under 32 characters.
		const person = `person-${"x".repeat(57)}`;
		expect(person).toHaveLength(64);
		await groupsHolding(space, person, 100);
		const theirs = await follow(callerFor(person, space));
		const held = (await attachments(space)).find((attached) => attached.actor === person);
		expect(held?.principals.filter((principal) => principal.startsWith("g:"))).toHaveLength(100);
		// A budget, an eighth of the 16,384 bytes the platform allows an attachment.
		expect(new TextEncoder().encode(JSON.stringify(held)).byteLength).toBeLessThanOrEqual(2048);
		theirs.socket.close();
	});

	it("refuses to put anyone in more than a hundred groups", async () => {
		const space = crypto.randomUUID();
		const owner = callerFor("owner", space);
		const [ofHis] = await groupsHolding(space, "bo", 100);
		const another = await made(owner, "One too many");

		const tooMany = {
			status: 422,
			body: { code: "groups.too_many", message: "These people are already in 100 groups: bo." },
		};

		expect(
			await core().Groups_setMembers(owner, { id: another.id, members: ["ada", "bo"] }),
		).toEqual(tooMany);

		const membersOf = async (id: string) => {
			const listed = await core().Groups_list(owner, {});

			return listed.body.groups.find((group) => group.id === id)?.members;
		};

		expect(await membersOf(another.id)).toEqual([]);
		expect(await groupsOf(space, "ada")).toEqual([]);
		expect((await fill(owner, another.id, ["ada", "cy"])).members).toEqual(["ada", "cy"]);
		// Refused again, it changes nothing: cy is not taken out, and bo is still not in.
		expect(
			await core().Groups_setMembers(owner, { id: another.id, members: ["ada", "bo"] }),
		).toEqual(tooMany);
		expect(await membersOf(another.id)).toEqual(["ada", "cy"]);
		expect(await groupsOf(space, "bo")).toHaveLength(100);

		// A group he is in already adds no one, so it is set.
		if (ofHis === undefined) {
			throw new Error("No group of his.");
		}

		expect((await fill(owner, ofHis, ["ada", "bo"])).members).toEqual(["ada", "bo"]);
	});

	it("refuses a group past the most a workspace may hold, until one goes", async () => {
		const space = crypto.randomUUID();
		const owner = callerFor("owner", space);
		const [first] = await emptyGroups(space, MAX_GROUPS_PER_WORKSPACE);

		expect(await core().Groups_create(owner, { name: "One too many" })).toEqual({
			status: 422,
			body: {
				code: "groups.workspace_full",
				message: `This workspace has ${MAX_GROUPS_PER_WORKSPACE} groups, the most it may hold.`,
			},
		});

		expect((await core().Groups_list(owner, {})).body.groups).toHaveLength(
			MAX_GROUPS_PER_WORKSPACE,
		);

		if (first === undefined) {
			throw new Error("No group made.");
		}

		expect((await core().Groups_remove(owner, { id: first })).status).toBe(204);
		expect((await made(owner, "In its place")).name).toBe("In its place");
	});

	it("drops a removed group's pointers", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const group = await made(ada, "Backend");
		await fill(ada, group.id, ["bo"]);

		const asked = await core().askQuestion(
			ada,
			{
				questions: [{ question: "Seen by the backend?" }],
				project: "groups",
			},
			undefined,
			undefined,
			undefined,
		);

		if (asked.outcome !== "started") {
			throw new Error(asked.outcome);
		}

		const audience = { workspace: false, groups: [group.id], canDecide: false };
		expect(
			(await core().Asks_setAudience(ada, { id: asked.askId, owner: "ada", ...audience })).status,
		).toBe(200);
		await drain(personStub(space, "ada"), "relay");

		const pointers = () =>
			runInDurableObject(workspaceStub(space), (_object, state) =>
				state.storage.sql
					.exec<{ principal: string }>("SELECT principal FROM shared")
					.toArray()
					.map((row) => row.principal),
			);

		const listedFor = async () => {
			const page = await core().Asks_list(bo, { open: true });

			if (page.status !== 200) {
				throw new Error(JSON.stringify(page.body));
			}

			return page.body.items.map((ask) => ask.id);
		};

		expect(await pointers()).toEqual([`g:${group.id}`]);
		expect(await listedFor()).toEqual([asked.askId]);
		expect((await core().Groups_remove(ada, { id: group.id })).status).toBe(204);
		expect(await pointers()).toEqual([]);
		expect(await listedFor()).toEqual([]);
		// The ask still names the group it was shared with, which no one is in now.
		const read = await core().Asks_read(ada, { id: asked.askId, owner: "ada" });
		expect(read).toMatchObject({ status: 200, body: { audience } });
		// Its next change is relayed, and the workspace's store, which has no such group, points
		// none to it.
		expect(await core().closeAsk(ada, { askId: asked.askId, reason: "Done." })).toMatchObject({
			outcome: "done",
		});
		await drain(personStub(space, "ada"), "relay");
		expect(await pointers()).toEqual([]);
	});
});
