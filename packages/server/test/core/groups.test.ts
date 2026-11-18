import { SqliteClient } from "@effect/sql-sqlite-do";
import type { Group } from "@loopbacktools/contract";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { GroupStore } from "../../src/core/space/groups-store.ts";
import type { Caller } from "../../src/rpc.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { spaceClientFor, workspaceStub } from "./stores.ts";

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
	if (created.status !== 201) throw new Error(`Not made: ${JSON.stringify(created.body)}`);
	return created.body;
};

/** Sets who is in a group, through the core, which must take it. */
const fill = async (caller: Caller, id: string, members: readonly string[]): Promise<Group> => {
	const set = await core().Groups_setMembers(caller, { id, members: [...members] });
	if (set.status !== 200) throw new Error(`Not set: ${JSON.stringify(set.body)}`);
	return set.body;
};

/** `count` groups the caller makes, each holding `person` alone. */
const groupsHolding = async (caller: Caller, person: string, count: number) => {
	const ids: string[] = [];
	for (let index = 1; index <= count; index += 1) {
		const group = await made(caller, `Group ${index}`);
		await fill(caller, group.id, [person]);
		ids.push(group.id);
	}
	return ids;
};

/** The groups `person` is in, as the workspace's store reads them, inside its Durable Object. */
const groupsOf = (space: string, person: string) =>
	runInDurableObject(workspaceStub(space), (_object, state) =>
		Effect.runPromise(
			Effect.gen(function* () {
				return yield* (yield* GroupStore).groupsOf(person);
			}).pipe(
				Effect.provide(
					GroupStore.layer.pipe(Layer.provide(SqliteClient.layer({ storage: state.storage }))),
				),
			),
		),
	);

/** What the workspace's store keeps with each inbox socket open on it. */
const attachments = (space: string) =>
	runInDurableObject(workspaceStub(space), (_object, state) =>
		state.getWebSockets().map(
			(socket) =>
				socket.deserializeAttachment() as {
					readonly actor: string;
					readonly principals: string[];
				},
		),
	);

/** An inbox socket on the caller's workspace feed, opened as an edge opens it, and how it closed. */
const follow = async (caller: Caller) => {
	const issued = await core().EventTickets_issue(caller, { feed: "workspace" });
	expect(issued.status).toBe(201);
	const [ref = "", secret = ""] = issued.body.ticket.split(".");
	const response = await core().fetch(
		new Request(`http://core/spaces/id/${ref}/events?ticket=${encodeURIComponent(secret)}`, {
			headers: { Upgrade: "websocket" },
		}),
	);
	expect(response.status).toBe(101);
	const socket = response.webSocket;
	if (socket === null) throw new Error("No socket.");
	let first: () => void = () => undefined;
	const opened = new Promise<void>((resolve) => {
		first = resolve;
	});
	const closed = new Promise<{ readonly code: number; readonly reason: string }>((resolve) => {
		socket.addEventListener("close", (event) =>
			resolve({ code: event.code, reason: event.reason }),
		);
	});
	socket.addEventListener("message", () => first());
	socket.accept();
	// Its first frame says the store has accepted it, and keeps what it holds.
	await opened;
	return { socket, closed };
};

/** Whether a promise has settled within a moment. */
const settledSoon = (promise: Promise<unknown>) =>
	Promise.race([
		promise.then(() => true),
		new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 200)),
	]);

const GROUPS_CHANGED = { code: 4001, reason: "Your groups changed." };

describe("a workspace's groups", () => {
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

	it("lists the groups by name, and names the ids it has no group for", async () => {
		const space = crypto.randomUUID();
		const owner = callerFor("owner", space);
		const design = await made(owner, "Design");
		const backend = await made(owner, "Backend");
		const platform = await made(owner, "Platform");
		const listed = await core().Groups_list(owner, {});
		expect(listed.body.groups.map((group) => group.name)).toEqual([
			"Backend",
			"Design",
			"Platform",
		]);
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

	it("opens a workspace socket with its reader's own groups, whatever the ticket's caller held", async () => {
		const space = crypto.randomUUID();
		const owner = callerFor("owner", space);
		const [first, second, third] = await Promise.all(
			["One", "Two", "Three"].map((name) => made(owner, name)),
		);
		if (first === undefined || second === undefined || third === undefined) throw new Error();
		await fill(owner, first.id, ["ada"]);
		await fill(owner, second.id, ["ada", "bo"]);
		await fill(owner, third.id, ["bo"]);
		// The caller names no groups: the store finds hers.
		const adas = await follow(callerFor("ada", space));
		const held = (await attachments(space)).find((attached) => attached.actor === "ada");
		expect(held?.principals.toSorted()).toEqual(
			[`g:${first.id}`, `g:${second.id}`, "u:ada", "w"].toSorted(),
		);
		adas.socket.close();
	});

	it("closes the workspace sockets of the people a membership change moved", async () => {
		const space = crypto.randomUUID();
		const owner = callerFor("owner", space);
		const bo = callerFor("bo", space);
		const group = await made(owner, "Backend");
		const adas = await follow(callerFor("ada", space));
		const set = (members: readonly string[]) => () => fill(owner, group.id, members);
		// Each change that moves bo, after one that leaves him where he is.
		const changes: readonly (readonly [string, () => Promise<unknown>, () => Promise<unknown>])[] =
			[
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
			];
		for (const [change, unmoved, moved] of changes) {
			const bos = await follow(bo);
			await unmoved();
			expect(await settledSoon(bos.closed), change).toBe(false);
			// The store hibernates with the socket open, and finds it again from what it keeps.
			await evictDurableObject(workspaceStub(space));
			await moved();
			expect(await bos.closed, change).toEqual(GROUPS_CHANGED);
		}
		// Ada was never in it: hers stays open throughout.
		expect(await settledSoon(adas.closed)).toBe(false);
		expect(adas.socket.readyState).toBe(WebSocket.READY_STATE_OPEN);
		adas.socket.close();
	});

	it("accepts the socket of someone in a hundred groups", async () => {
		const space = crypto.randomUUID();
		const owner = callerFor("owner", space);
		// An id as long as a login's might be; a token gate's are under 32 characters.
		const person = `person-${"x".repeat(57)}`;
		expect(person).toHaveLength(64);
		await groupsHolding(owner, person, 100);
		const theirs = await follow(callerFor(person, space));
		const held = (await attachments(space)).find((attached) => attached.actor === person);
		expect(held?.principals.filter((principal) => principal.startsWith("g:"))).toHaveLength(100);
		expect(new TextEncoder().encode(JSON.stringify(held)).byteLength).toBeLessThanOrEqual(2_048);
		theirs.socket.close();
	});

	it("refuses to put anyone in more than a hundred groups", async () => {
		const space = crypto.randomUUID();
		const owner = callerFor("owner", space);
		const [ofHis] = await groupsHolding(owner, "bo", 100);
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
		if (ofHis === undefined) throw new Error("No group of his.");
		expect((await fill(owner, ofHis, ["ada", "bo"])).members).toEqual(["ada", "bo"]);
	});
});
