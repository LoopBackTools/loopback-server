import {
	type Ask,
	askKey,
	type Audience,
	type Feed,
	type QuestionInput,
	type ServerEvent,
	UNSHARED,
} from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Caller } from "../../src/rpc.ts";
import { RELAY_ASK_BYTES, relayed } from "../../src/core/space/relay.ts";
import { buildOf } from "../../src/core/space/rpc.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import {
	drain,
	groupsHolding,
	insertOldAsk,
	personClientFor,
	personStub,
	renameAsk,
	spaceClientFor,
	workspaceStub,
} from "./stores.ts";

/**
 * An inbox follows two feeds, its person's store and the workspace's, each on a socket that keeps
 * who it is, and a change reaches only the sockets that may see it. Every socket here is opened as
 * an edge opens one: with a ticket, through the core's entry point.
 */

/** A question whose text is `question`, so each ask is told apart. */
const colour = (question: string): QuestionInput => ({
	questions: [{ question, options: [{ label: "Red" }, { label: "Blue" }] }],
	project: "sockets",
});

/** The frames an inbox socket has heard, how it closed, and a wait for the next of them. */
const listen = (socket: WebSocket) => {
	const frames: ServerEvent[] = [];
	const listeners = new Set<() => void>();
	const closed = new Promise<number>((resolve) => {
		socket.addEventListener("close", (event) => resolve(event.code));
	});
	socket.addEventListener("message", (event) => {
		frames.push(JSON.parse(String(event.data)) as ServerEvent);
		for (const listener of listeners) listener();
	});
	socket.accept();
	/** The frames once `count` have come, or those that came within a second. */
	const until = (count: number) =>
		new Promise<ServerEvent[]>((resolve) => {
			const check = () => {
				if (frames.length < count) return;
				listeners.delete(check);
				resolve(frames.slice());
			};
			listeners.add(check);
			setTimeout(() => {
				listeners.delete(check);
				resolve(frames.slice());
			}, 1_000);
			check();
		});
	/** The first frame `matches`, once it has come, failing if none has within two seconds. */
	const heard = (matches: (frame: ServerEvent) => boolean) =>
		new Promise<ServerEvent>((resolve, reject) => {
			const check = () => {
				const found = frames.find(matches);
				if (found === undefined) return;
				listeners.delete(check);
				clearTimeout(timer);
				resolve(found);
			};
			const timer = setTimeout(() => {
				listeners.delete(check);
				reject(new Error(`No such frame came; heard ${JSON.stringify(frames.map(typeOf))}.`));
			}, 2_000);
			listeners.add(check);
			check();
		});
	/** How the socket closed within a second, or that it is still open. */
	const closedSoon = () =>
		Promise.race([
			closed,
			new Promise<"still open">((resolve) => setTimeout(() => resolve("still open"), 1_000)),
		]);
	return { socket, frames, closed, until, heard, closedSoon };
};

/** The id of the ask a frame is about, if it is about one. */
const idOf = (frame: ServerEvent) =>
	frame.type === "snapshot" ? undefined : "ask" in frame ? frame.ask.id : frame.askId;

/** A frame's type, and the ask it is about, for a failure to say what came. */
const typeOf = (frame: ServerEvent) => [frame.type, idOf(frame)].filter(Boolean).join(" ");

/** An inbox's socket upgrade through the core, at the store with `ref`, offering `secret`. */
const upgradeAt = (ref: string, secret: string) =>
	core().fetch(
		new Request(`http://core/spaces/id/${ref}/events?ticket=${encodeURIComponent(secret)}`, {
			headers: { Upgrade: "websocket" },
		}),
	);

/** A ticket's two parts, `<ref>.<secret>`. */
const partsOf = (ticket: string) => {
	const [ref = "", secret = ""] = ticket.split(".");
	return { ref, secret };
};

/** A ticket onto one of the caller's feeds, as the edge asks the core for one. */
const ticketFor = async (caller: Caller, feed: Feed) => {
	const issued = await core().EventTickets_issue(caller, { feed });
	expect(issued.status).toBe(201);
	return partsOf(issued.body.ticket);
};

/** An inbox socket opened with `ticket`, listened to. */
const open = async ({ ref, secret }: { ref: string; secret: string }) => {
	const response = await upgradeAt(ref, secret);
	expect(response.status).toBe(101);
	if (response.webSocket === null) throw new Error("No socket.");
	return listen(response.webSocket);
};

/** The caller's inbox socket on one of their feeds. */
const follow = async (caller: Caller, feed: Feed) => open(await ticketFor(caller, feed));

/**
 * An ask the caller's agent opens, as a task, so it doesn't wait. Each is a question of its own: the
 * same question asked again rejoins the first.
 */
const ask = async (caller: Caller) => {
	const opened = await core().askQuestion(caller, colour(crypto.randomUUID()));
	if (opened.outcome !== "started") throw new Error(`Not opened: ${opened.outcome}.`);
	return opened.askId;
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

const idsIn = (frame: ServerEvent | undefined) =>
	frame?.type === "snapshot" ? frame.snapshot.open.map((each) => each.id) : undefined;

describe("an inbox's socket", () => {
	it("keeps who an inbox socket is through hibernation", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const askId = await ask(ada);
		const inbox = await follow(ada, "own");
		await inbox.until(1);
		await evictDurableObject(personStub(space, "ada"));
		const replied = await core().Asks_reply(ada, {
			id: askId,
			owner: "ada",
			reply: { outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
		});
		expect(replied.status).toBe(200);
		const [, heard] = await inbox.until(2);
		expect(heard).toMatchObject({ type: "ask.updated", ask: { id: askId, status: "closed" } });
		inbox.socket.close();
	});

	it("tells each person only of their own asks on their own feed", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const before = await ask(ada);
		const adas = await follow(ada, "own");
		const bos = await follow(bo, "own");
		// Bo on Ada's store, with a ticket her store issued him, as no entry point issues one.
		const issued = await Effect.runPromise(personClientFor(space, "ada").issueTicket("bo"));
		const onHers = await open({ ref: issued.spaceId, secret: issued.secret });
		const [adasFirst] = await adas.until(1);
		const [onHersFirst] = await onHers.until(1);
		expect(idsIn(adasFirst)).toEqual([before]);
		expect(idsIn(onHersFirst)).toEqual([]);

		const askId = await ask(ada);
		const [, heard] = await adas.until(2);
		expect(heard).toMatchObject({ type: "ask.opened", ask: { id: askId, owner: "ada" } });
		await settle();
		expect(bos.frames).toHaveLength(1);
		expect(onHers.frames).toHaveLength(1);
		for (const each of [adas, bos, onHers]) each.socket.close();
	});

	it("tells everyone in the workspace of a change to an old ask", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const old = await insertOldAsk(space, { question: "Keep the old cache?" });
		const adas = await follow(ada, "workspace");
		const bos = await follow(bo, "workspace");
		await Promise.all([adas.until(1), bos.until(1)]);
		const replied = await core().Asks_reply(bo, { id: old, reply: { outcome: "dismissed" } });
		expect(replied.status).toBe(200);
		for (const each of [adas, bos]) {
			const [, heard] = await each.until(2);
			expect(heard).toMatchObject({ type: "ask.updated", ask: { id: old, status: "closed" } });
			each.socket.close();
		}
	});

	it("refuses a ticket at a store that didn't issue it", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const { ref, secret } = await ticketFor(ada, "own");
		const workspaceRef = exports.Space.idFromName(space).toString();
		expect(ref).not.toBe(workspaceRef);
		const refused = await upgradeAt(workspaceRef, secret);
		expect(refused.status).toBe(401);
		expect(await refused.json()).toMatchObject({ code: "auth.unauthorized" });
		// Refused there, it is still unspent where it was issued.
		const inbox = await open({ ref, secret });
		await inbox.until(1);
		inbox.socket.close();
		expect((await upgradeAt(ref, secret)).status).toBe(401);
	});

	it("issues an edge from before feeds a ticket for its caller's own feed", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const hers = await ask(ada);
		// What an edge at revision 3 sends: no feed.
		const issued = await core().EventTickets_issue(ada, {} as never);
		expect(issued.status).toBe(201);
		const inbox = await open(partsOf(issued.body.ticket));
		const [first] = await inbox.until(1);
		expect(idsIn(first)).toEqual([hers]);
		inbox.socket.close();
	});

	it("starts each feed from its store's page", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const old = await insertOldAsk(space, { question: "From before?" });
		const hers = await ask(ada);
		const own = await follow(ada, "own");
		const workspace = await follow(ada, "workspace");
		const [ownFirst] = await own.until(1);
		const [workspaceFirst] = await workspace.until(1);
		expect(idsIn(ownFirst)).toEqual([hers]);
		expect(idsIn(workspaceFirst)).toEqual([old]);
		own.socket.close();
		workspace.socket.close();
	});

	it("closes a socket other code accepted, once a wake finds it, so it reconnects", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const inbox = await follow(ada, "own");
		await inbox.until(1);
		// As code from before sockets kept who they are left it, then hibernated.
		const earlier = new Date(Date.parse(buildOf(env) ?? "") - 60_000).toISOString();
		await runInDurableObject(personStub(space, "ada"), (_object, state) => {
			for (const socket of state.getWebSockets()) {
				socket.serializeAttachment({ kind: "inbox", revision: REVISION, build: earlier });
			}
		});
		await evictDurableObject(personStub(space, "ada"));
		await ask(ada);
		expect(await inbox.closed).toBe(1012);
		expect(inbox.frames).toHaveLength(1);
	});
});

afterEach(() => {
	vi.useRealTimers();
});

/**
 * Holds the stores' clock a day ahead, so the relay a change makes due now is set a day out in real
 * time, and runs only when a test runs the store's alarm (RV-17).
 */
const holdTheRelay = () => {
	const now = Date.now();
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(now + 24 * 60 * 60_000);
};

/** Shared with the whole workspace. */
const everyone: Audience = { workspace: true, groups: [], canDecide: false };

/** Shared with these groups, and the whole workspace when `workspace` says so. */
const withGroups = (groups: readonly string[], workspace = false): Audience => ({
	workspace,
	groups: [...groups],
	canDecide: false,
});

/** A group the caller makes and fills, through the core. */
const made = async (caller: Caller, name: string, members: readonly string[]) => {
	const created = await core().Groups_create(caller, { name });
	if (created.status !== 201) throw new Error(`Not made: ${JSON.stringify(created.body)}`);
	const set = await core().Groups_setMembers(caller, {
		id: created.body.id,
		members: [...members],
	});
	if (set.status !== 200) throw new Error(`Not filled: ${JSON.stringify(set.body)}`);
	return created.body.id;
};

/** The caller sets the audience of their own ask, which must take it. */
const share = async (caller: Caller, id: string, audience: Audience) => {
	const set = await core().Asks_setAudience(caller, { id, owner: caller.actor.id, ...audience });
	if (set.status !== 200) throw new Error(`Not shared: ${JSON.stringify(set.body)}`);
};

/** Runs the caller's store's relay until it has sent everything it holds (RV-17). */
const relayedFrom = (caller: Caller) => drain(personStub(caller.space, caller.actor.id), "relay");

/** A frame telling of a change to the ask `id` of `owner`'s, that `also` holds of. */
const updated =
	(id: string, owner: string, also: (ask: Ask) => boolean = () => true) =>
	(frame: ServerEvent) =>
		frame.type === "ask.updated" && askKey(frame.ask) === askKey({ id, owner }) && also(frame.ask);

/** Whether a frame is about the ask `id`, whatever it says of it. */
const about = (id: string) => (frame: ServerEvent) => idOf(frame) === id;

/** The asks a first frame holds, open and closed, by their owner and id. */
const keysOf = (frame: ServerEvent | undefined) => {
	if (frame?.type !== "snapshot") throw new Error(`First heard ${frame?.type}.`);
	return [...frame.snapshot.open, ...frame.snapshot.recent].map(askKey);
};

/**
 * A review the caller's agent asks for and changes four times, a quarter of a megabyte a version,
 * until its thread, which keeps every version it replaced, is too large to relay whole.
 */
const tooLargeToSend = async (caller: Caller) => {
	const page = (letter: string) => [{ type: "markdown" as const, text: letter.repeat(250 * 1024) }];
	const opened = await core().requestReview(caller, {
		title: "Long",
		content: page("a"),
		project: "sockets",
	});
	if (opened.outcome !== "started") throw new Error(`Not opened: ${opened.outcome}.`);
	for (const letter of ["b", "c", "d", "e"]) {
		expect(
			await core().updateAsk(caller, { askId: opened.askId, content: page(letter) }),
		).toMatchObject({ outcome: "done" });
	}
	const read = await core().Asks_read(caller, { id: opened.askId, owner: caller.actor.id });
	expect(JSON.stringify(read.body).length).toBeGreaterThan(RELAY_ASK_BYTES);
	return opened.askId;
};

/**
 * A shared ask's changes reach the people it is shared with on their workspace feed, as its owner's
 * store relays it to the workspace's store, each with their own marks; one they can no longer see
 * leaves their inbox. Its owner hears it on their own feed alone. Each test drives the relay with
 * `drain` (RV-17) before it waits for a frame the relay makes.
 */
describe("a shared ask's inboxes", () => {
	it("tells the people an ask is shared with of its changes, and its owner on her own feed alone", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const askId = await ask(ada);
		await share(ada, askId, everyone);
		await relayedFrom(ada);
		const own = await follow(ada, "own");
		const hers = await follow(ada, "workspace");
		const bos = await follow(bo, "workspace");
		await Promise.all([own.until(1), hers.until(1), bos.until(1)]);
		// Ada asks back, and her agent answers with update_ask.
		const askedBack = await core().Asks_reply(ada, {
			id: askId,
			owner: "ada",
			reply: { outcome: "follow_up", question: "Which red?" },
		});
		expect(askedBack.status).toBe(200);
		expect(
			await core().updateAsk(ada, { askId, message: "The darker one, for the logo." }),
		).toMatchObject({ outcome: "started" });
		await relayedFrom(ada);
		const answered = updated(askId, "ada", (each) => each.thread.at(-1)?.author === "agent");
		await bos.heard(answered);
		await settle();
		expect(own.frames.filter(answered)).toHaveLength(1);
		// She is in the workspace, and her workspace socket hears nothing of her own ask.
		expect(hers.frames.filter(about(askId))).toEqual([]);
		for (const each of [own, hers, bos]) each.socket.close();
	});

	it("gives each sharee's frame their own snooze, and no one else's", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const cy = callerFor("cy", space);
		const askId = await ask(ada);
		await share(ada, askId, everyone);
		await relayedFrom(ada);
		const wakes = new Date(Date.now() + 60 * 60_000).toISOString();
		const snoozed = await core().Asks_snooze(bo, { id: askId, owner: "ada", until: wakes });
		expect(snoozed.status).toBe(200);
		const bos = await follow(bo, "workspace");
		const cys = await follow(cy, "workspace");
		await Promise.all([bos.until(1), cys.until(1)]);
		expect(
			await core().updateAsk(ada, {
				askId,
				questions: [
					{
						question: "Red or blue, for the logo?",
						options: [{ label: "Red" }, { label: "Blue" }],
					},
				],
			}),
		).toMatchObject({ outcome: "done" });
		await relayedFrom(ada);
		const changed = updated(askId, "ada", (each) => each.version === 2);
		const [his, theirs] = await Promise.all([bos.heard(changed), cys.heard(changed)]);
		expect(his).toMatchObject({ ask: { snoozedUntil: wakes } });
		expect(theirs.type === "ask.updated" && theirs.ask).not.toHaveProperty("snoozedUntil");
		for (const each of [bos, cys]) each.socket.close();
	});

	it("tells a sharee's open inbox when an ask is unshared, by its owner and id, and never its owner", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const askId = await ask(ada);
		await share(ada, askId, everyone);
		await relayedFrom(ada);
		const hers = await follow(ada, "workspace");
		const bos = await follow(bo, "workspace");
		await Promise.all([hers.until(1), bos.until(1)]);
		await share(ada, askId, UNSHARED);
		await relayedFrom(ada);
		expect(await bos.heard(about(askId))).toEqual({ type: "ask.removed", askId, owner: "ada" });
		await settle();
		expect(bos.frames.filter(about(askId))).toHaveLength(1);
		expect(hers.frames.filter(about(askId))).toEqual([]);
		for (const each of [hers, bos]) each.socket.close();
	});

	it("says nothing when an unshared group leaves them another way in", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const g1 = await made(ada, "g1", ["bo"]);
		const askId = await ask(ada);
		await share(ada, askId, withGroups([g1], true));
		await relayedFrom(ada);
		const bos = await follow(bo, "workspace");
		await bos.until(1);
		await share(ada, askId, everyone);
		await relayedFrom(ada);
		await bos.heard(updated(askId, "ada", (each) => each.audience?.groups.length === 0));
		await settle();
		expect(bos.frames.filter((frame) => frame.type === "ask.removed")).toEqual([]);
		bos.socket.close();
	});

	it("sends no frame for an ask relayed by its head alone, and frames the asks after it", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const review = await tooLargeToSend(ada);
		// The relay sends its asks in id order: the question's comes after the review's.
		const question = "zzzzzzzz";
		await renameAsk(space, "ada", await ask(ada), question);
		const bos = await follow(bo, "workspace");
		await bos.until(1);
		// Both are queued before the relay runs, so it sends them in one batch, the review first.
		holdTheRelay();
		await share(ada, review, everyone);
		await share(ada, question, everyone);
		await relayedFrom(ada);
		vi.useRealTimers();
		await bos.heard(updated(question, "ada"));
		await settle();
		expect(bos.frames.filter(about(review))).toEqual([]);
		// Its pointer moved all the same: the next page has it.
		const again = await follow(bo, "workspace");
		expect(keysOf((await again.until(1))[0])).toContain(askKey({ id: review, owner: "ada" }));
		for (const each of [bos, again]) each.socket.close();
	});

	it("tells a sharee's open inbox when an ask too large to send whole is unshared", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const review = await tooLargeToSend(ada);
		await share(ada, review, everyone);
		await relayedFrom(ada);
		const bos = await follow(bo, "workspace");
		expect(keysOf((await bos.until(1))[0])).toContain(askKey({ id: review, owner: "ada" }));
		await share(ada, review, UNSHARED);
		await relayedFrom(ada);
		expect(await bos.heard(about(review))).toEqual({
			type: "ask.removed",
			askId: review,
			owner: "ada",
		});
		bos.socket.close();
	});

	it("takes a removed group's asks out of its members' inboxes through the reconnect", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const g1 = await made(ada, "g1", ["bo"]);
		const askId = await ask(ada);
		await share(ada, askId, withGroups([g1]));
		await relayedFrom(ada);
		const bos = await follow(bo, "workspace");
		expect(keysOf((await bos.until(1))[0])).toContain(askKey({ id: askId, owner: "ada" }));
		expect((await core().Groups_remove(ada, { id: g1 })).status).toBe(204);
		expect(await bos.closedSoon()).toBe(4001);
		expect(bos.frames.filter((frame) => frame.type === "ask.removed")).toEqual([]);
		const again = await follow(bo, "workspace");
		expect(keysOf((await again.until(1))[0])).not.toContain(askKey({ id: askId, owner: "ada" }));
		again.socket.close();
	});

	it("keeps an ask for a member of a removed group who still sees it another way", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const g1 = await made(ada, "g1", ["bo"]);
		const askId = await ask(ada);
		await share(ada, askId, withGroups([g1], true));
		await relayedFrom(ada);
		const bos = await follow(bo, "workspace");
		await bos.until(1);
		expect((await core().Groups_remove(ada, { id: g1 })).status).toBe(204);
		expect(await bos.closedSoon()).toBe(4001);
		const again = await follow(bo, "workspace");
		expect(keysOf((await again.until(1))[0])).toContain(askKey({ id: askId, owner: "ada" }));
		again.socket.close();
	});

	it("gives someone removed from a group a fresh page without its asks", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const g1 = await made(ada, "g1", ["bo"]);
		const askId = await ask(ada);
		await share(ada, askId, withGroups([g1]));
		await relayedFrom(ada);
		const bos = await follow(bo, "workspace");
		expect(keysOf((await bos.until(1))[0])).toContain(askKey({ id: askId, owner: "ada" }));
		expect((await core().Groups_setMembers(ada, { id: g1, members: [] })).status).toBe(200);
		expect(await bos.closedSoon()).toBe(4001);
		const again = await follow(bo, "workspace");
		expect(keysOf((await again.until(1))[0])).not.toContain(askKey({ id: askId, owner: "ada" }));
		again.socket.close();
	});

	it("writes one frame for every sharee with no marks of their own", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const askId = await ask(ada);
		await share(ada, askId, everyone);
		await relayedFrom(ada);
		const wakes = new Date(Date.now() + 60 * 60_000).toISOString();
		const eve = callerFor("eve", space);
		expect((await core().Asks_snooze(eve, { id: askId, owner: "ada", until: wakes })).status).toBe(
			200,
		);
		const readers = await Promise.all(
			["bo", "cy", "dan", "eve"].map((person) => follow(callerFor(person, space), "workspace")),
		);
		await Promise.all(readers.map((reader) => reader.until(1)));
		const written = vi.spyOn(JSON, "stringify");
		try {
			expect(
				await core().updateAsk(ada, {
					askId,
					questions: [
						{
							question: "Red or blue, for the logo?",
							options: [{ label: "Red" }, { label: "Blue" }],
						},
					],
				}),
			).toMatchObject({ outcome: "done" });
			await relayedFrom(ada);
			const changed = updated(askId, "ada", (each) => each.version === 2);
			await Promise.all(readers.map((reader) => reader.heard(changed)));
			const frames = written.mock.calls.filter(([value]) => {
				const event = value as {
					readonly type?: unknown;
					readonly ask?: { readonly id?: unknown };
				};
				return event?.type === "ask.updated" && event.ask?.id === askId;
			});
			// One for bo, cy and dan, who have no marks on it, and one for eve's snooze.
			expect(frames).toHaveLength(2);
		} finally {
			written.mockRestore();
		}
		for (const reader of readers) reader.socket.close();
	});

	it("lets someone in a hundred groups hear a change shared with the last", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const groups = await groupsHolding(space, "bo", 100);
		const askId = await ask(ada);
		const bos = await follow(bo, "workspace");
		await bos.until(1);
		// The group whose id sorts last: the last of the principals his socket holds.
		const last = groups.toSorted().slice(-1);
		await share(ada, askId, withGroups(last));
		await relayedFrom(ada);
		expect(await bos.heard(updated(askId, "ada"))).toMatchObject({
			ask: { audience: { groups: last } },
		});
		bos.socket.close();
	});
});

/**
 * A workspace socket's first frame is read from its people's stores, which takes a while, and what
 * is sent its person meanwhile is kept for it and sent once it is held, after its first frame.
 * Each test holds cy's store shut, so bo's accept, which reads cy's shared ask from it, waits there
 * while the test changes what bo sees.
 */
describe("a workspace socket being opened", () => {
	/**
	 * Holds `person`'s store shut until the answer's `release` is called: every call to it waits,
	 * the workspace's reads of their asks among them.
	 */
	const holdShut = (space: string, person: string) => {
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const held = runInDurableObject(personStub(space, person), (_object, state) =>
			state.blockConcurrencyWhile(() => gate),
		);
		return {
			release: async () => {
				release();
				await held;
			},
		};
	};

	/**
	 * Opens bo's workspace socket, and waits until its accept has spent his ticket and gone on to
	 * read his first frame from the people's stores, where cy's holds it.
	 */
	const openingFor = async (bo: Caller) => {
		const ticket = await ticketFor(bo, "workspace");
		const opening = open(ticket);
		const tickets = () =>
			runInDurableObject(
				workspaceStub(bo.space),
				(_object, state) =>
					state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM event_tickets").one().n,
			);
		for (let tries = 0; (await tickets()) > 0; tries += 1) {
			if (tries === 100) throw new Error("The ticket was never spent.");
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		// A beat for the accept to read the pointers and call the owners' stores.
		await new Promise((resolve) => setTimeout(resolve, 200));
		// Wrapped, so awaiting this waits for the accept to be parked and not for it to finish.
		return { opened: opening };
	};

	/** A world where ada and cy each share an ask with everyone, both relayed. */
	const sharing = async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const cy = callerFor("cy", space);
		const cys = await ask(cy);
		await share(cy, cys, everyone);
		await relayedFrom(cy);
		return { space, ada, bo, cy, cys };
	};

	it("sends it what changed while it opened, after its first frame", async () => {
		const { space, ada, bo } = await sharing();
		const unshared = await ask(ada);
		const answered = await ask(ada);
		for (const id of [unshared, answered]) await share(ada, id, everyone);
		await relayedFrom(ada);
		const cys = holdShut(space, "cy");
		const { opened } = await openingFor(bo);
		// While bo's first frame is read, ada unshares one ask and asks back on the other.
		await share(ada, unshared, UNSHARED);
		const askedBack = await core().Asks_reply(ada, {
			id: answered,
			owner: "ada",
			reply: { outcome: "follow_up", question: "Which red?" },
		});
		expect(askedBack.status).toBe(200);
		await relayedFrom(ada);
		await cys.release();
		const bos = await opened;
		const removed = await bos.heard(about(unshared));
		const asked = await bos.heard(updated(answered, "ada", (each) => each.thread.length === 1));
		const [first] = bos.frames;
		// His first frame was read before either change, and both came after it.
		expect(keysOf(first)).toEqual(expect.arrayContaining([askKey({ id: unshared, owner: "ada" })]));
		const before =
			first?.type === "snapshot"
				? first.snapshot.open.find(
						(each) => askKey(each) === askKey({ id: answered, owner: "ada" }),
					)
				: undefined;
		expect(before?.thread).toEqual([]);
		expect(removed).toEqual({ type: "ask.removed", askId: unshared, owner: "ada" });
		expect(bos.frames.indexOf(removed)).toBeGreaterThan(0);
		expect(bos.frames.indexOf(asked)).toBeGreaterThan(0);
		bos.socket.close();
	});

	it("leaves out what its first frame already has a later copy of", async () => {
		const { space, ada, bo } = await sharing();
		const stale = await ask(ada);
		const current = await ask(ada);
		for (const id of [stale, current]) await share(ada, id, everyone);
		await relayedFrom(ada);
		const readAsAda = async (id: string) => {
			const read = await core().Asks_read(ada, { id, owner: "ada" });
			if (read.status !== 200) throw new Error(JSON.stringify(read.body));
			return read.body;
		};
		// The stale copy, read before ada asked back on it.
		const older = await readAsAda(stale);
		expect(
			(
				await core().Asks_reply(ada, {
					id: stale,
					owner: "ada",
					reply: { outcome: "follow_up", question: "Which red?" },
				})
			).status,
		).toBe(200);
		await relayedFrom(ada);
		const newer = await readAsAda(stale);
		expect(Date.parse(newer.updatedAt)).toBeGreaterThan(Date.parse(older.updatedAt));
		const cys = holdShut(space, "cy");
		const { opened } = await openingFor(bo);
		// A relay batch that read the ask before her reply lands while bo's first frame is read, after
		// that frame's read of ada's store, with the other ask as it stands.
		await Effect.runPromise(
			spaceClientFor(space, { id: "ada", groups: [] }).applyShares("ada", [
				relayed(older, []),
				relayed(await readAsAda(current), []),
			]),
		);
		await cys.release();
		const bos = await opened;
		await bos.heard(updated(current, "ada"));
		await settle();
		expect(bos.frames.filter(about(stale))).toEqual([]);
		bos.socket.close();
	});

	it("sends it a mark its person made while it opened", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const cy = callerFor("cy", space);
		// Cy's shared ask is closed, so his store holds bo's accept as it reads the closed list,
		// once the open list, which has ada's, is read.
		const cys = await ask(cy);
		await share(cy, cys, everyone);
		expect(await core().closeAsk(cy, { askId: cys, reason: "Done." })).toMatchObject({
			outcome: "done",
		});
		await relayedFrom(cy);
		const adas = await ask(ada);
		await share(ada, adas, everyone);
		await relayedFrom(ada);
		const held = holdShut(space, "cy");
		const { opened } = await openingFor(bo);
		// Bo snoozes ada's ask from another of his inboxes while this one opens.
		const wakes = new Date(Date.now() + 60 * 60_000).toISOString();
		expect((await core().Asks_snooze(bo, { id: adas, owner: "ada", until: wakes })).status).toBe(
			200,
		);
		await held.release();
		const bos = await opened;
		const [first] = await bos.until(1);
		const before =
			first?.type === "snapshot"
				? first.snapshot.open.find((each) => askKey(each) === askKey({ id: adas, owner: "ada" }))
				: undefined;
		expect(before).toBeDefined();
		expect(before).not.toHaveProperty("snoozedUntil");
		const snoozed = await bos.heard(updated(adas, "ada", (each) => each.snoozedUntil === wakes));
		expect(bos.frames.indexOf(snoozed)).toBeGreaterThan(0);
		bos.socket.close();
	});

	it("sends a socket whose groups changed while it opened nothing kept for it, and closes it", async () => {
		const { space, ada, bo } = await sharing();
		const g1 = await made(ada, "g1", ["bo"]);
		const id = await ask(ada);
		await share(ada, id, withGroups([g1]));
		await relayedFrom(ada);
		const cys = holdShut(space, "cy");
		const { opened } = await openingFor(bo);
		// Bo leaves g1 while his socket opens, and ada's agent changes the ask he has lost.
		expect((await core().Groups_setMembers(ada, { id: g1, members: [] })).status).toBe(200);
		expect(
			await core().updateAsk(ada, {
				askId: id,
				questions: [
					{
						question: "Red or blue, for the logo?",
						options: [{ label: "Red" }, { label: "Blue" }],
					},
				],
			}),
		).toMatchObject({ outcome: "done" });
		await relayedFrom(ada);
		await cys.release();
		const bos = await opened;
		expect(await bos.closedSoon()).toBe(4001);
		expect(bos.frames.map((frame) => frame.type)).toEqual(["snapshot"]);
	});

	it("starts afresh a socket sent more while it opened than it keeps", async () => {
		const { space, ada, bo } = await sharing();
		const id = await ask(ada);
		await share(ada, id, everyone);
		await relayedFrom(ada);
		const read = await core().Asks_read(ada, { id, owner: "ada" });
		if (read.status !== 200 || read.body.kind !== "question") throw new Error("Not read.");
		const question = read.body;
		const cys = holdShut(space, "cy");
		const { opened } = await openingFor(bo);
		// Five asks of nearly a megabyte each, past the four megabytes kept for a socket being opened.
		const large = Array.from({ length: 5 }, (_, index) => ({
			...question,
			id: `large00${index}`,
			prompt: { ...question.prompt, context: "x".repeat(900_000) },
		}));
		await Effect.runPromise(
			spaceClientFor(space, { id: "ada", groups: [] }).applyShares(
				"ada",
				large.map((each) => relayed(each, [])),
			),
		);
		await cys.release();
		const bos = await opened;
		expect(await bos.closedSoon()).toBe(4001);
		expect(bos.frames.map((frame) => frame.type)).toEqual(["snapshot"]);
	});
});
