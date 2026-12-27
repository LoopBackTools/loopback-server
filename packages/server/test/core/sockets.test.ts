import { askKey, UNSHARED } from "@loopbacktools/contract";
import type { Ask, Audience, Feed, QuestionInput, ServerEvent } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect, Predicate } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { eventsUpgrade } from "../../src/rpc/index.ts";
import type { Caller } from "../../src/rpc/index.ts";
import { StoreOwner } from "../../src/core/domain/reader.ts";
import { RELAY_ASK_BYTES, relayed } from "../../src/core/space/relay.ts";
import { personOperations } from "../../src/core/space/tables.ts";
import { buildOf } from "../../src/restart.ts";
import { attachmentOf, INBOX_TAG } from "../../src/core/space/sockets.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { holdWorkspace, releaseWorkspace } from "./clock.ts";
import {
	drain,
	groupsHolding,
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

/** A frame saying which code serves the inbox (`VersionEvent`). */
type Version = Extract<ServerEvent, { readonly type: "version" }>;

/**
 * The frames an inbox socket has heard, how it closed, a wait for the next of them, and a sentinel
 * that says everything sent it so far has come (`caughtUp`). The frames about its asks are in
 * `frames`, and those saying which code serves it in `versions`: every frame, in the order it came,
 * is in `heardAll`.
 */
const listen = (socket: WebSocket) => {
	const frames: Array<ServerEvent> = [];
	const versions: Array<Version> = [];
	const heardAll: Array<ServerEvent> = [];
	const listeners = new Set<() => void>();
	const pongs: Array<() => void> = [];

	const closed = new Promise<number>((resolve) => {
		socket.addEventListener("close", (event) => resolve(event.code));
	});

	socket.addEventListener("message", (event) => {
		if (event.data === "pong") {
			pongs.shift()?.();

			return;
		}

		const frame: ServerEvent = JSON.parse(String(event.data));
		heardAll.push(frame);

		if (frame.type === "version") {
			versions.push(frame);
		} else {
			frames.push(frame);
		}

		for (const listener of listeners) {
			listener();
		}
	});
	socket.accept();

	/**
	 * Waits until every frame the store had sent the socket before now has come: the store's runtime
	 * answers a ping with a pong on the same socket, after whatever it was already sending, and one
	 * socket's frames arrive in the order they were sent. So once the pong comes, a frame that hasn't
	 * was never sent, however slowly the machine runs.
	 */
	const caughtUp = () =>
		new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("No pong came.")), 5000);
			pongs.push(() => {
				clearTimeout(timer);
				resolve();
			});
			socket.send("ping");
		});

	/** The frames of `from` once `count` have come, or those that came within a second. */
	const counted = (from: Array<ServerEvent>, count: number) =>
		new Promise<Array<ServerEvent>>((resolve) => {
			const check = () => {
				if (from.length < count) {
					return;
				}

				listeners.delete(check);
				resolve(from.slice());
			};

			listeners.add(check);
			setTimeout(() => {
				listeners.delete(check);
				resolve(from.slice());
			}, 1000);
			check();
		});

	/** The frames about its asks once `count` have come, or those that came within a second. */
	const until = (count: number) => counted(frames, count);

	/** Every frame, in the order it came, once `count` have come, or those that came within a second. */
	const untilAll = (count: number) => counted(heardAll, count);

	/** The first frame `matches`, of any kind, once it has come, failing if none has within two seconds. */
	const heard = (matches: (frame: ServerEvent) => boolean) =>
		new Promise<ServerEvent>((resolve, reject) => {
			const check = () => {
				const found = heardAll.find(matches);

				if (found === undefined) {
					return;
				}

				listeners.delete(check);
				clearTimeout(timer);
				resolve(found);
			};

			const timer = setTimeout(() => {
				listeners.delete(check);
				reject(new Error(`No such frame came; heard ${JSON.stringify(heardAll.map(typeOf))}.`));
			}, 2000);

			listeners.add(check);
			check();
		});

	/** How the socket closed within a second, or that it is still open. */
	const closedSoon = () =>
		Promise.race([
			closed,
			new Promise<"still open">((resolve) => {
				setTimeout(() => resolve("still open"), 1000);
			}),
		]);

	return {
		socket,
		frames,
		versions,
		heardAll,
		closed,
		until,
		untilAll,
		heard,
		closedSoon,
		caughtUp,
	};
};

/** The id of the ask a frame is about, if it is about one. */
const idOf = (frame: ServerEvent) =>
	frame.type === "snapshot" || frame.type === "paused" || frame.type === "version"
		? undefined
		: "ask" in frame
			? frame.ask.id
			: frame.askId;

/** A frame's type, and the ask it is about, for a failure to say what came. */
const typeOf = (frame: ServerEvent) => [frame.type, idOf(frame)].filter(Boolean).join(" ");

const MINUTE = 60_000;

/**
 * The moment the tests of a socket's end hold their workspaces at: a whole minute, a day from now, so
 * no alarm of theirs runs before the test runs it.
 */
const START = Math.ceil(Date.now() / MINUTE) * MINUTE + 24 * 60 * MINUTE;

/**
 * An inbox's socket upgrade through the core, at the store with `ref`, offering `secret`: a ticket
 * as the core writes one, which a test of the core may make itself. Handed over by an edge at
 * `edgeBuild`, when one is given, as an edge names its build on the upgrade.
 */
const upgradeAt = (ref: string, secret: string, edgeBuild?: string) =>
	core().fetch(eventsUpgrade(`${ref}.${secret}`, { Upgrade: "websocket" }, edgeBuild));

/** A ticket's two parts, `<ref>.<secret>`, as the core writes it. */
const partsOf = (ticket: string) => {
	const [ref = "", secret = ""] = ticket.split(".");

	return { ref, secret };
};

/**
 * A ticket onto one of the caller's feeds, as the edge asks the core for one, whose socket ends at
 * `until`, or never.
 */
const ticketFor = async (caller: Caller, feed: Feed, until: number | null = null) => {
	const issued = await core().EventTickets_issue(caller, { feed, until });

	if (issued.status !== 201) {
		throw new Error(`No ticket: ${JSON.stringify(issued.body)}`);
	}

	return partsOf(issued.body.ticket);
};

/** An inbox socket opened with `ticket`, through an edge at `edgeBuild` if one is given, listened to. */
const open = async ({ ref, secret }: { ref: string; secret: string }, edgeBuild?: string) => {
	const response = await upgradeAt(ref, secret, edgeBuild);
	expect(response.status).toBe(101);

	if (response.webSocket === null) {
		throw new Error("No socket.");
	}

	return listen(response.webSocket);
};

/** The caller's inbox socket on one of their feeds, which ends at `until`, or never. */
const follow = async (caller: Caller, feed: Feed, until: number | null = null) =>
	open(await ticketFor(caller, feed, until));

/**
 * An ask the caller's agent opens, as a task, so it doesn't wait. Each is a question of its own: the
 * same question asked again rejoins the first.
 */
const ask = async (caller: Caller) => {
	const opened = await core().askQuestion(
		caller,
		colour(crypto.randomUUID()),
		undefined,
		undefined,
		undefined,
	);

	if (opened.outcome !== "started") {
		throw new Error(`Not opened: ${opened.outcome}.`);
	}

	return opened.askId;
};

/** Waits until every frame sent so far to each socket has come (`caughtUp`). */
const caughtUp = (...sockets: ReadonlyArray<{ readonly caughtUp: () => Promise<void> }>) =>
	Promise.all(sockets.map((each) => each.caughtUp()));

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
		const onHers = await open({ ref: issued.storeRef, secret: issued.secret });
		const [adasFirst] = await adas.until(1);
		const [onHersFirst] = await onHers.until(1);
		expect(idsIn(adasFirst)).toEqual([before]);
		expect(idsIn(onHersFirst)).toEqual([]);

		const askId = await ask(ada);
		const [, heard] = await adas.until(2);
		expect(heard).toMatchObject({ type: "ask.opened", ask: { id: askId, owner: "ada" } });
		await caughtUp(bos, onHers);
		expect(bos.frames).toHaveLength(1);
		expect(onHers.frames).toHaveLength(1);

		for (const each of [adas, bos, onHers]) {
			each.socket.close();
		}
	});

	it("closes a socket that refuses a frame while open, with 1011, and logs why", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const adas = await follow(ada, "own");
		await adas.until(1);
		// The store's end of her socket refuses the next frame, as the platform refuses one too large.
		await runInDurableObject(personStub(space, "ada"), (_object, state) => {
			const [socket] = state.getWebSockets();

			if (socket === undefined) {
				throw new Error("No socket held.");
			}

			socket.send = () => {
				throw new TypeError("The message is too large.");
			};
		});
		const logged = vi.spyOn(console, "error");

		try {
			await ask(ada);
			expect(await adas.closedSoon()).toBe(1011);

			// Logged once, as an error, with the refusal's type and frames: never its message, which
			// a foreign error could fill with anything.
			const refused = logged.mock.calls.filter(([line]) => {
				const written: { event?: unknown } | undefined = line;

				return written?.event === "core.frame_refused";
			});

			expect(refused).toEqual([
				[
					expect.objectContaining({
						message: "An inbox socket refused a frame, so it's closed",
						"service.name": "loopback-core",
						"exception.type": "TypeError",
						"exception.stacktrace": expect.stringMatching(/^TypeError\n {4}at /),
						"loopback.frame.chars": expect.any(Number),
					}),
				],
			]);
			expect(JSON.stringify(refused)).not.toContain("The message is too large.");
		} finally {
			logged.mockRestore();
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

	it("starts each feed from its store's page", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const bos = await ask(bo);
		await share(bo, bos, { workspace: true, groups: [], canDecide: false });
		await relayedFrom(bo);
		const hers = await ask(ada);
		const own = await follow(ada, "own");
		const workspace = await follow(ada, "workspace");
		const [ownFirst] = await own.until(1);
		const [workspaceFirst] = await workspace.until(1);
		expect(idsIn(ownFirst)).toEqual([hers]);
		expect(idsIn(workspaceFirst)).toEqual([bos]);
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

	it("finds its inbox sockets by their tag after a wake, reading no agent's wait", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const askId = await ask(ada);
		const stub = personStub(space, "ada");

		const waiting = await stub.fetch(`http://space/wait/${askId}/0`, {
			headers: { Upgrade: "websocket" },
		});

		expect(waiting.status).toBe(101);
		waiting.webSocket?.accept();
		const inbox = await follow(ada, "own");
		await inbox.until(1);

		expect(
			await runInDurableObject(stub, (_object, state) =>
				state.getWebSockets(INBOX_TAG).map((socket) => state.getTags(socket)),
			),
		).toEqual([[INBOX_TAG]]);

		await evictDurableObject(stub);
		// What the store reads of each socket as it finds its inboxes after the wake, watched through
		// the platform's own method, which nothing else lets a test see.
		const reads = vi.spyOn(WebSocket.prototype, "deserializeAttachment");
		const kinds: Array<unknown> = [];

		try {
			const another = await ask(ada);
			expect(await inbox.heard((frame) => idOf(frame) === another)).toMatchObject({
				type: "ask.opened",
			});
		} finally {
			// Read before the spy is put away, which forgets what it saw.
			for (const { value } of reads.mock.results) {
				kinds.push(Predicate.hasProperty(value, "kind") ? value.kind : value);
			}

			reads.mockRestore();
		}

		expect(kinds).toContain("inbox");
		expect(kinds).not.toContain("wait");
		inbox.socket.close();
		waiting.webSocket?.close();
	});

	it("answers a client that closes its socket with no code with a Close of 1000, at once", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const own = await follow(ada, "own");
		const workspace = await follow(ada, "workspace");
		await caughtUp(own, workspace);

		// A Close with no code arrives as 1005, which no endpoint may send back.
		own.socket.close();
		workspace.socket.close();

		expect(await own.closedSoon()).toBe(1000);
		expect(await workspace.closedSoon()).toBe(1000);
	});

	it("answers a client's Close with the client's own code, where it may be sent back", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const normal = await follow(ada, "own");
		const going = await follow(ada, "own");
		const own = await follow(ada, "own");
		await caughtUp(normal, going, own);

		normal.socket.close(1000, "Done.");
		going.socket.close(1001, "Going away.");
		own.socket.close(4000, "The client's own.");

		expect(await normal.closedSoon()).toBe(1000);
		expect(await going.closedSoon()).toBe(1001);
		expect(await own.closedSoon()).toBe(4000);
	});
});

/** A build `minutes` after this deploy's, as a later edge's is; before it, for fewer than none. */
const buildAfter = (minutes: number) =>
	new Date(Date.parse(buildOf(env) ?? "") + minutes * 60_000).toISOString();

/** The caller, calling through an edge at `edgeBuild`, as an edge names its build on every call. */
const through = (caller: Caller, edgeBuild: string): Caller => ({ ...caller, edgeBuild });

/** The version frame naming `build`, as a store sends it. */
const naming = (build: string | undefined) => ({ type: "version", revision: REVISION, build });

/** Whether a frame is the version frame naming `build`. */
const isVersion = (build: string) => (frame: ServerEvent) =>
	frame.type === "version" && frame.build === build;

/** The builds a socket's version frames named, in the order they came. */
const buildsHeard = (inbox: { readonly versions: ReadonlyArray<Version> }) =>
	inbox.versions.map((version) => version.build);

/**
 * An inbox hears which code serves it from its socket as well as from every answer: a frame after
 * its snapshot, and another whenever its store meets a later edge than any it has met, as after an
 * edge's deploy, which leaves the sockets open (docs/versioned-messages.md).
 */
describe("the version an inbox socket hears", () => {
	it("snapshot then version: its store's own build while it has met no edge's, then the highest edge build it has met", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const first = await follow(ada, "own");
		const [snapshot, version] = await first.untilAll(2);
		expect(snapshot?.type).toBe("snapshot");
		expect(version).toEqual(naming(buildOf(env)));

		// Upgraded through an edge at a later build, which the store meets as it opens the socket.
		const later = buildAfter(1);
		const second = await open(await ticketFor(ada, "own"), later);
		const [secondSnapshot, secondVersion] = await second.untilAll(2);
		expect(secondSnapshot?.type).toBe("snapshot");
		expect(secondVersion).toEqual(naming(later));

		// Through an earlier edge, as one still answers in the seconds a deploy takes to reach every
		// place: the highest the store has met.
		const third = await open(await ticketFor(ada, "own"), buildAfter(-1));
		expect((await third.untilAll(2))[1]).toEqual(naming(later));
		await caughtUp(first, second, third);
		expect(buildsHeard(first)).toEqual([buildOf(env), later]);
		expect(buildsHeard(second)).toEqual([later]);
		expect(buildsHeard(third)).toEqual([later]);

		for (const each of [first, second, third]) {
			each.socket.close();
		}
	});

	it("a call through a later edge build sends older sockets version, closes none", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const own = await follow(ada, "own");
		const workspace = await follow(ada, "workspace");
		const bos = await follow(bo, "workspace");
		await Promise.all([own, workspace, bos].map((each) => each.untilAll(2)));

		// Ada's inbox lists her asks through an edge just deployed: her store and the workspace's meet it.
		const later = buildAfter(1);
		expect((await core().Snapshots_read(through(ada, later), {})).status).toBe(200);
		await Promise.all([own, workspace, bos].map((each) => each.heard(isVersion(later))));

		// The same build again, and an earlier one, as an edge still on the old code: nothing.
		expect((await core().Snapshots_read(through(ada, later), {})).status).toBe(200);
		expect((await core().Snapshots_read(through(bo, buildAfter(-1)), {})).status).toBe(200);
		await caughtUp(own, workspace, bos);

		for (const each of [own, workspace, bos]) {
			expect(buildsHeard(each)).toEqual([buildOf(env), later]);
		}

		// Every socket stays open: an inbox reloads when its person is ready, and loses nothing meanwhile.
		expect(await Promise.all([own, workspace, bos].map((each) => each.closedSoon()))).toEqual([
			"still open",
			"still open",
			"still open",
		]);

		for (const each of [own, workspace, bos]) {
			each.socket.close();
		}
	});

	it("closes a socket that can't keep a later build it is told of, with 1011, and logs why", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const own = await follow(ada, "own");
		await own.untilAll(2);
		// The store's end of her socket refuses its next attachment, as the platform refuses one past
		// what it keeps.
		await runInDurableObject(personStub(space, "ada"), (_object, state) => {
			const [socket] = state.getWebSockets();

			if (socket === undefined) {
				throw new Error("No socket held.");
			}

			socket.serializeAttachment = () => {
				throw new RangeError("The attachment is too large.");
			};
		});
		const logged = vi.spyOn(console, "error");

		try {
			const later = buildAfter(1);
			expect((await core().Snapshots_read(through(ada, later), {})).status).toBe(200);
			expect(await own.closedSoon()).toBe(1011);
			expect(buildsHeard(own)).toEqual([buildOf(env)]);

			const refused = logged.mock.calls.filter(([line]) => {
				const written: { event?: unknown } | undefined = line;

				return written?.event === "core.attachment_refused";
			});

			expect(refused).toEqual([
				[
					expect.objectContaining({
						message: "An inbox socket couldn't keep the build it was to be told of, so it's closed",
						"service.name": "loopback-core",
						"exception.type": "RangeError",
					}),
				],
			]);
			expect(JSON.stringify(refused)).not.toContain("The attachment is too large.");
		} finally {
			logged.mockRestore();
		}
	});

	it("keeps the build each socket heard through hibernation, so a wake sends it none it has heard", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const own = await follow(ada, "own");
		await own.untilAll(2);
		const later = buildAfter(1);
		await core().Snapshots_read(through(ada, later), {});
		await own.heard(isVersion(later));

		await evictDurableObject(personStub(space, "ada"));
		// A socket opened after the wake, by no edge that names its build, hears the latest the store
		// met before it, as its sockets kept it.
		const reopened = await follow(ada, "own");
		expect((await reopened.untilAll(2))[1]).toEqual(naming(later));
		await core().Snapshots_read(through(ada, later), {});
		await caughtUp(own, reopened);
		expect(buildsHeard(own)).toEqual([buildOf(env), later]);
		expect(buildsHeard(reopened)).toEqual([later]);
		reopened.socket.close();

		const latest = buildAfter(2);
		await evictDurableObject(personStub(space, "ada"));
		await core().Snapshots_read(through(ada, latest), {});
		await own.heard(isVersion(latest));
		expect(buildsHeard(own)).toEqual([buildOf(env), later, latest]);
		own.socket.close();
	});

	it("edgeBuild pushes only from the workspace store, once per later build (an equal or older build pushes nothing)", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const own = await follow(ada, "own");
		const workspace = await follow(ada, "workspace");
		await Promise.all([own.untilAll(2), workspace.untilAll(2)]);

		// As a host tells each core once its edge is deployed.
		const later = buildAfter(1);
		await core().edgeBuild(space, later);
		await workspace.heard(isVersion(later));
		await core().edgeBuild(space, later);
		await core().edgeBuild(space, buildAfter(-1));
		await caughtUp(own, workspace);
		expect(buildsHeard(workspace)).toEqual([buildOf(env), later]);
		// Every page holds the workspace's feed, so no person's store is woken for it.
		expect(buildsHeard(own)).toEqual([buildOf(env)]);

		const latest = buildAfter(2);
		await core().edgeBuild(space, latest);
		await workspace.heard(isVersion(latest));
		expect(buildsHeard(workspace)).toEqual([buildOf(env), later, latest]);
		own.socket.close();
		workspace.socket.close();
	});
});

/**
 * Holds the clock of the stores of `space` a day ahead, so the relay a change makes due now is set a
 * day out in real time, and runs only when a test runs the store's alarm (RV-17).
 */
const holdTheRelay = (space: string) => {
	holdWorkspace(space, Date.now() + 24 * 60 * 60_000);
};

/** Shared with the whole workspace. */
const everyone: Audience = { workspace: true, groups: [], canDecide: false };

/** Shared with these groups, and the whole workspace when `workspace` says so. */
const withGroups = (groups: ReadonlyArray<string>, workspace = false): Audience => ({
	workspace,
	groups: [...groups],
	canDecide: false,
});

/** A group the caller makes and fills, through the core. */
const made = async (caller: Caller, name: string, members: ReadonlyArray<string>) => {
	const created = await core().Groups_create(caller, { name });

	if (created.status !== 201) {
		throw new Error(`Not made: ${JSON.stringify(created.body)}`);
	}

	const set = await core().Groups_setMembers(caller, {
		id: created.body.id,
		members: [...members],
	});

	if (set.status !== 200) {
		throw new Error(`Not filled: ${JSON.stringify(set.body)}`);
	}

	return created.body.id;
};

/** The caller sets the audience of their own ask, which must take it. */
const share = async (caller: Caller, id: string, audience: Audience) => {
	const set = await core().Asks_setAudience(caller, { id, owner: caller.actor.id, ...audience });

	if (set.status !== 200) {
		throw new Error(`Not shared: ${JSON.stringify(set.body)}`);
	}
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
	if (frame?.type !== "snapshot") {
		throw new Error(`First heard ${frame?.type}.`);
	}

	return [...frame.snapshot.open, ...frame.snapshot.recent].map(askKey);
};

const page = (letter: string) => [{ type: "markdown" as const, text: letter.repeat(250 * 1024) }];

/**
 * A review the caller's agent asks for and changes four times, a quarter of a megabyte a version,
 * until its thread, which keeps every version it replaced, is too large to relay whole.
 */
const tooLargeToSend = async (caller: Caller) => {
	const opened = await core().requestReview(
		caller,
		{
			title: "Long",
			content: page("a"),
			project: "sockets",
		},
		undefined,
		undefined,
		undefined,
	);

	if (opened.outcome !== "started") {
		throw new Error(`Not opened: ${opened.outcome}.`);
	}

	for (const letter of ["b", "c", "d", "e"]) {
		expect(
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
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
		await caughtUp(own, hers);
		expect(own.frames.filter(answered)).toHaveLength(1);
		// She is in the workspace, and her workspace socket hears nothing of her own ask.
		expect(hers.frames.filter(about(askId))).toEqual([]);

		for (const each of [own, hers, bos]) {
			each.socket.close();
		}
	});

	it("gives each socket's frame what its own reader may do, as a change of the owner's reaches both", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const askId = await ask(ada);
		await share(ada, askId, everyone);
		await relayedFrom(ada);
		const own = await follow(ada, "own");
		const bos = await follow(bo, "workspace");
		const [[adasFirst], [hisFirst]] = await Promise.all([own.until(1), bos.until(1)]);
		const sharee = { askBack: false, decide: false, dismiss: false, share: false, see: true };
		const owner = { askBack: true, decide: true, dismiss: true, share: true, see: true };

		const permissionsIn = (frame: ServerEvent | undefined) =>
			frame?.type === "snapshot"
				? frame.snapshot.open.flatMap((each) => (each.id === askId ? [each.permissions] : []))
				: [];

		expect(permissionsIn(adasFirst)).toEqual([owner]);
		expect(permissionsIn(hisFirst)).toEqual([sharee]);
		// Ada asks back, a call her own read of her store makes; Bo's socket hears it as his.
		expect(
			(
				await core().Asks_reply(ada, {
					id: askId,
					owner: "ada",
					reply: { outcome: "follow_up", question: "Which red?" },
				})
			).status,
		).toBe(200);
		await relayedFrom(ada);
		const askedBack = updated(askId, "ada", (each) => each.status === "awaiting_agent");
		const [hers, his] = await Promise.all([own.heard(askedBack), bos.heard(askedBack)]);
		expect(hers).toMatchObject({ ask: { permissions: owner } });
		expect(his).toMatchObject({ ask: { permissions: sharee } });

		for (const each of [own, bos]) {
			each.socket.close();
		}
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

		for (const each of [bos, cys]) {
			each.socket.close();
		}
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
		await caughtUp(bos, hers);
		expect(bos.frames.filter(about(askId))).toHaveLength(1);
		expect(hers.frames.filter(about(askId))).toEqual([]);

		for (const each of [hers, bos]) {
			each.socket.close();
		}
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
		await caughtUp(bos);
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
		holdTheRelay(space);
		await share(ada, review, everyone);
		await share(ada, question, everyone);
		await relayedFrom(ada);
		releaseWorkspace(space);
		await bos.heard(updated(question, "ada"));
		await caughtUp(bos);
		expect(bos.frames.filter(about(review))).toEqual([]);
		// Its pointer moved all the same: the next page has it.
		const again = await follow(bo, "workspace");
		expect(keysOf((await again.until(1))[0])).toContain(askKey({ id: review, owner: "ada" }));

		for (const each of [bos, again]) {
			each.socket.close();
		}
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
				const event: {
					readonly type?: unknown;
					readonly ask?: { readonly id?: unknown };
				} = value;

				return event?.type === "ask.updated" && event.ask?.id === askId;
			});

			// One for bo, cy and dan, who have no marks on it, and one for eve's snooze.
			expect(frames).toHaveLength(2);
		} finally {
			written.mockRestore();
		}

		for (const reader of readers) {
			reader.socket.close();
		}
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
 * Starts opening the caller's workspace socket, answering at once: `opened` is the socket once
 * accepted, and `accepting()` whether its accept is still under way, when nothing it hears can
 * have come any way but what was kept for it.
 */
const opening = async (caller: Caller) => {
	const ticket = await ticketFor(caller, "workspace");
	let done = false;

	const opened = open(ticket).finally(() => {
		done = true;
	});

	return { opened, accepting: () => !done };
};

/** A world where cy shares an ask with everyone, relayed: every first frame reads cy's store. */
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

/** The copy of ada's ask `id` that a first frame holds on its open list. */
const openCopy = (first: ServerEvent | undefined, id: string) =>
	first?.type === "snapshot"
		? first.snapshot.open.find((each) => askKey(each) === askKey({ id, owner: "ada" }))
		: undefined;

/**
 * A workspace socket's first frame is read from its people's stores, which takes a while, and what
 * is sent its person meanwhile is kept for it and sent once it is held, after its first frame.
 * Each test holds the workspace's read of cy's asks, waits until bo's accept is known to be waiting
 * on it, changes what bo sees, checks the accept is still under way, and only then lets it go on.
 */
describe("a workspace socket being opened", () => {
	/**
	 * The people whose stores' reads by the workspace's store are watched, by person: how many have
	 * arrived and been answered, and what each waits on before it reads.
	 */
	const watched = new Map<
		string,
		{ readonly gate: Promise<void>; readonly counts: { arrived: number; answered: number } }
	>();

	afterEach(() => {
		vi.restoreAllMocks();
		watched.clear();
	});

	/**
	 * Watches the workspace store's reads of `person`'s asks: the `findMany` an accept calls on their
	 * store as it reads a first frame, spied on in the operation table their store serves, as the
	 * test shares its isolate. With `hold`, each read waits there until `release`, so an accept known
	 * to have reached it is known to be waiting. `arrived(n)` resolves once n reads have reached the
	 * store, and `answered(n)` once n have been answered; each fails after two seconds. The counts
	 * are polled from the test, as a store may not touch the test's timers.
	 */
	const readsOf = (person: string, hold: boolean) => {
		const { promise: held, resolve: release } = Promise.withResolvers<void>();
		const gate = hold ? held : Promise.resolve();

		const counts = { arrived: 0, answered: 0 };
		watched.set(person, { gate, counts });

		if (!vi.isMockFunction(personOperations.findMany)) {
			const findMany = personOperations.findMany;
			vi.spyOn(personOperations, "findMany").mockImplementation(
				(ids): ReturnType<typeof findMany> =>
					Effect.flatMap(StoreOwner, ({ person: owner }) => {
						const watch = owner === null ? undefined : watched.get(owner);

						if (watch === undefined) {
							return findMany(ids);
						}

						return Effect.promise(async () => {
							watch.counts.arrived += 1;
							await watch.gate;
						}).pipe(
							Effect.andThen(findMany(ids)),
							Effect.tap(() =>
								Effect.sync(() => {
									watch.counts.answered += 1;
								}),
							),
						);
					}),
			);
		}

		const reached = async (which: keyof typeof counts, count: number) => {
			for (let tries = 0; counts[which] < count; tries += 1) {
				if (tries === 400) {
					throw new Error(`${counts[which]} of ${count} reads of ${person}'s asks ${which}.`);
				}

				// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
				await new Promise((resolve) => {
					setTimeout(resolve, 5);
				});
			}
		};

		return {
			arrived: (count = 1) => reached("arrived", count),
			answered: (count = 1) => reached("answered", count),
			release: () => release(),
		};
	};

	it("isn't opened where it has ended by the time its first frame is read", async () => {
		const { space, bo } = await sharing();
		holdWorkspace(space, START);
		const cys = readsOf("cy", true);
		const ticket = await ticketFor(bo, "workspace", START + 10_000);
		const upgraded = upgradeAt(ticket.ref, ticket.secret);
		await cys.arrived();
		holdWorkspace(space, START + 10_000);
		cys.release();
		expect((await upgraded).status).toBe(401);
	});

	it("sends it what changed while it opened, after its first frame", async () => {
		const { ada, bo } = await sharing();
		const unshared = await ask(ada);
		const answered = await ask(ada);

		for (const id of [unshared, answered]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await share(ada, id, everyone);
		}

		await relayedFrom(ada);
		const cys = readsOf("cy", true);
		const adas = readsOf("ada", false);
		const bos = await opening(bo);
		// His first frame has ada's asks as they were, and waits on cy's.
		await Promise.all([cys.arrived(), adas.answered()]);
		await share(ada, unshared, UNSHARED);

		const askedBack = await core().Asks_reply(ada, {
			id: answered,
			owner: "ada",
			reply: { outcome: "follow_up", question: "Which red?" },
		});

		expect(askedBack.status).toBe(200);
		await relayedFrom(ada);
		expect(bos.accepting()).toBe(true);
		cys.release();
		const socket = await bos.opened;
		const removed = await socket.heard(about(unshared));
		const asked = await socket.heard(updated(answered, "ada", (each) => each.thread.length === 1));
		const [first] = socket.frames;
		expect(keysOf(first)).toContain(askKey({ id: unshared, owner: "ada" }));
		expect(openCopy(first, answered)?.thread).toEqual([]);
		expect(removed).toEqual({ type: "ask.removed", askId: unshared, owner: "ada" });
		expect(socket.frames.indexOf(removed)).toBeGreaterThan(0);
		expect(socket.frames.indexOf(asked)).toBeGreaterThan(0);
		socket.socket.close();
	});

	it("leaves out what its first frame already has a later copy of", async () => {
		const { space, ada, bo } = await sharing();
		const stale = await ask(ada);
		const current = await ask(ada);

		for (const id of [stale, current]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await share(ada, id, everyone);
		}

		await relayedFrom(ada);
		// The relay of her reply below waits, so the batch that read the ask before it is the latest the
		// workspace's store is sent.
		holdTheRelay(space);

		const readAsAda = async (id: string) => {
			const read = await core().Asks_read(ada, { id, owner: "ada" });

			if (read.status !== 200) {
				throw new Error(JSON.stringify(read.body));
			}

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
		const newer = await readAsAda(stale);
		expect(Date.parse(newer.updatedAt)).toBeGreaterThan(Date.parse(older.updatedAt));
		const cys = readsOf("cy", true);
		const adas = readsOf("ada", false);
		const bos = await opening(bo);
		await Promise.all([cys.arrived(), adas.answered()]);
		// A relay batch that read the ask before her reply, the relay's second read, lands while bo's
		// first frame is read, after that frame's read of ada's store, with the other ask as it stands.
		const standing = await readAsAda(current);
		await Effect.runPromise(
			spaceClientFor(space, { id: "ada", groups: [] }).applyShares("ada", [
				relayed(older, { ...older, hook: null, hookRequest: null, audienceEpochs: {} }, [], 2),
				relayed(
					standing,
					{ ...standing, hook: null, hookRequest: null, audienceEpochs: {} },
					[],
					2,
				),
			]),
		);
		expect(bos.accepting()).toBe(true);
		cys.release();
		const socket = await bos.opened;
		const kept = await socket.heard(updated(current, "ada"));
		expect(socket.frames.indexOf(kept)).toBeGreaterThan(0);
		expect(openCopy(socket.frames[0], stale)?.updatedAt).toBe(newer.updatedAt);
		await caughtUp(socket);
		expect(socket.frames.filter(about(stale))).toEqual([]);
		socket.socket.close();
	});

	it("sends it a mark its person made while it opened", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const cy = callerFor("cy", space);
		// Cy's shared ask is closed, so bo's accept reads it from cy's store on the closed list, once
		// it has read the open list, which has ada's.
		const cys = await ask(cy);
		await share(cy, cys, everyone);
		expect(await core().closeAsk(cy, { askId: cys, reason: "Done." })).toMatchObject({
			outcome: "done",
		});
		await relayedFrom(cy);
		const adas = await ask(ada);
		await share(ada, adas, everyone);
		await relayedFrom(ada);
		const cysReads = readsOf("cy", true);
		const bos = await opening(bo);
		await cysReads.arrived();
		// Bo snoozes ada's ask from another of his inboxes while this one opens.
		const wakes = new Date(Date.now() + 60 * 60_000).toISOString();
		expect((await core().Asks_snooze(bo, { id: adas, owner: "ada", until: wakes })).status).toBe(
			200,
		);
		expect(bos.accepting()).toBe(true);
		cysReads.release();
		const socket = await bos.opened;
		const [first] = await socket.until(1);
		expect(openCopy(first, adas)).toBeDefined();
		expect(openCopy(first, adas)).not.toHaveProperty("snoozedUntil");
		const snoozed = await socket.heard(updated(adas, "ada", (each) => each.snoozedUntil === wakes));
		expect(socket.frames.indexOf(snoozed)).toBeGreaterThan(0);
		socket.socket.close();
	});

	it("sends a socket whose groups changed while it opened nothing kept for it, and closes it", async () => {
		const { space, ada, bo } = await sharing();
		const dan = callerFor("dan", space);
		const g1 = await made(ada, "g1", ["bo", "dan"]);
		const id = await ask(ada);
		await share(ada, id, withGroups([g1]));
		await relayedFrom(ada);
		const cys = readsOf("cy", true);
		const adas = readsOf("ada", false);
		const bos = await opening(bo);
		const dans = await opening(dan);
		await Promise.all([cys.arrived(2), adas.answered(2)]);
		// Bo leaves g1 while the two sockets open, and ada's agent changes the ask he has lost.
		expect((await core().Groups_setMembers(ada, { id: g1, members: ["dan"] })).status).toBe(200);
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
		expect([bos.accepting(), dans.accepting()]).toEqual([true, true]);
		cys.release();
		const [his, hers] = await Promise.all([bos.opened, dans.opened]);
		// Dan, still in g1, hears the change after his first frame, from what was kept for him.
		const changed = await hers.heard(updated(id, "ada", (each) => each.version === 2));
		expect(hers.frames.indexOf(changed)).toBeGreaterThan(0);
		expect(openCopy(hers.frames[0], id)?.version).toBe(1);
		// Bo, who left it, is sent none of what was kept for him, and starts afresh.
		expect(await his.closedSoon()).toBe(4001);
		expect(his.frames.map((frame) => frame.type)).toEqual(["snapshot"]);
		hers.socket.close();
	});

	it("answers for a socket that closes as its frames are sent", async () => {
		const { ada, bo } = await sharing();
		const id = await ask(ada);
		await share(ada, id, everyone);
		await relayedFrom(ada);
		const cys = readsOf("cy", true);
		const bos = await opening(bo);
		await cys.arrived();
		// Something is kept for it: ada unshares her ask while it opens.
		await share(ada, id, UNSHARED);
		await relayedFrom(ada);
		expect(bos.accepting()).toBe(true);

		// The socket closes under the accept: every frame sent to it throws, as one closed does. Only
		// the frames a store sends are refused: the test runner's own socket shares this isolate.
		const send: WebSocket["send"] = Object.getOwnPropertyDescriptor(
			WebSocket.prototype,
			"send",
		)?.value;

		const sent: Array<string> = [];

		const closing = vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (
			this: WebSocket,
			message,
		) {
			if (!Predicate.isString(message) || !/^\{"type":"(snapshot|ask\.)/.test(message)) {
				send.call(this, message);

				return;
			}

			sent.push(message);
			throw new TypeError("Can't call WebSocket send() after close().");
		});

		cys.release();
		// It is answered as accepted all the same, its first frame and what was kept tried in turn.
		let socket: Awaited<typeof bos.opened>;

		try {
			socket = await bos.opened;
		} finally {
			closing.mockRestore();
		}

		expect(
			sent.map((frame) => {
				const event: ServerEvent = JSON.parse(frame);

				return event.type;
			}),
		).toEqual(["snapshot", "ask.removed"]);
		socket.socket.close();
	});

	it("starts afresh a socket sent more while it opened than it keeps", async () => {
		const { space, ada, bo } = await sharing();
		const id = await ask(ada);
		await share(ada, id, everyone);
		await relayedFrom(ada);
		const read = await core().Asks_read(ada, { id, owner: "ada" });

		if (read.status !== 200 || read.body.kind !== "question") {
			throw new Error("Not read.");
		}

		const question = read.body;
		const cys = readsOf("cy", true);
		const bos = await opening(bo);
		await cys.arrived();

		// Five asks of nearly a megabyte each, past the four megabytes kept for a socket being opened.
		const large = Array.from({ length: 5 }, (_, index) => ({
			...question,
			id: `large00${index}`,
			prompt: { ...question.prompt, context: "x".repeat(900_000) },
		}));

		await Effect.runPromise(
			spaceClientFor(space, { id: "ada", groups: [] }).applyShares(
				"ada",
				large.map((each) =>
					relayed(each, { ...each, hook: null, hookRequest: null, audienceEpochs: {} }, [], 1),
				),
			),
		);
		expect(bos.accepting()).toBe(true);
		cys.release();
		const socket = await bos.opened;
		expect(await socket.closedSoon()).toBe(4001);
		expect(socket.frames.map((frame) => frame.type)).toEqual(["snapshot"]);
	});
});

const DAY = 24 * 60 * 60_000;

/** The host's word on Ada's asks: paused until a time, or carrying on. */
const paused = (space: string, until: number | null, revision: number) =>
	core().pause(
		space,
		[
			{
				person: "ada",
				pause:
					until === null
						? null
						: { until, status: 402, code: "plan.subscribe", message: "Out until Monday." },
			},
		],
		revision,
	);

describe("a pause", () => {
	it("is told its person's own feed as it comes and goes, and one opened meanwhile after its snapshot", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		await ask(ada);
		const until = Date.now() + 5 * DAY;
		const said = { type: "paused", owner: "ada", until: new Date(until).toISOString() };
		const inbox = await follow(ada, "own");
		await inbox.until(1);
		await paused(space, until, 1);
		expect((await inbox.until(2))[1]).toEqual(said);

		const after = await follow(ada, "own");
		const [first] = await after.until(1);
		expect(first).toMatchObject({
			type: "snapshot",
			paused: [{ owner: "ada", until: said.until }],
		});

		await paused(space, null, 2);
		expect((await inbox.until(3))[2]).toEqual({ type: "paused", owner: "ada" });
		const carryingOn = await follow(ada, "own");
		await carryingOn.until(1);
		await carryingOn.caughtUp();
		expect(carryingOn.frames).toHaveLength(1);
		expect(carryingOn.frames[0]).not.toHaveProperty("paused");

		for (const each of [inbox, after, carryingOn]) {
			each.socket.close();
		}
	});

	it("is told the workspace's feed of those the asks are shared with, until when and never why, and of no one else", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const id = await ask(ada);
		await ask(bo);
		const until = Date.now() + 5 * DAY;
		const said = { type: "paused", owner: "ada", until: new Date(until).toISOString() };
		const bos = await follow(bo, "workspace");
		const hers = await follow(ada, "workspace");
		await Promise.all([bos.until(1), hers.until(1)]);

		// Shared with no one: Bo hears nothing of it.
		await paused(space, until, 1);
		await caughtUp(bos, hers);
		expect(bos.frames.map(typeOf)).toEqual(["snapshot"]);
		await paused(space, null, 2);

		const shared = await core().Asks_setAudience(ada, {
			id,
			owner: "ada",
			workspace: true,
			groups: [],
			canDecide: false,
		});

		expect(shared.status).toBe(200);
		await drain(personStub(space, "ada"), "relay");
		await bos.heard((frame) => frame.type === "ask.opened" || frame.type === "ask.updated");
		await paused(space, until, 3);
		expect(await bos.heard((frame) => frame.type === "paused")).toEqual(said);

		const after = await follow(bo, "workspace");
		const [first] = await after.until(1);
		expect(first).toMatchObject({
			type: "snapshot",
			paused: [{ owner: "ada", until: said.until }],
		});
		// Nor does her own workspace feed start with it: it is her own feed's.
		const hersAfter = await follow(ada, "workspace");
		await hersAfter.until(1);
		await hersAfter.caughtUp();
		expect(hersAfter.frames).toHaveLength(1);
		expect(hersAfter.frames[0]).not.toHaveProperty("paused");
		await paused(space, null, 4);
		expect(
			await bos.heard((frame) => frame.type === "paused" && frame.until === undefined),
		).toEqual({ type: "paused", owner: "ada" });

		// Her own pause is her own feed's to say.
		await caughtUp(hers);
		expect(hers.frames.filter((frame) => frame.type === "paused")).toEqual([]);

		for (const each of [bos, hers, after, hersAfter]) {
			each.socket.close();
		}
	});

	it("is told no one once it has ended by itself", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const start = Date.now() + DAY;
		holdWorkspace(space, start);
		const id = await ask(ada);

		const shared = await core().Asks_setAudience(ada, {
			id,
			owner: "ada",
			workspace: true,
			groups: [],
			canDecide: false,
		});

		expect(shared.status).toBe(200);
		await drain(personStub(space, "ada"), "relay");
		await paused(space, start + DAY, 1);
		holdWorkspace(space, start + DAY);

		for (const feed of [await follow(ada, "own"), await follow(bo, "workspace")]) {
			// oxlint-disable-next-line no-await-in-loop -- one feed after another
			await feed.until(1);
			// oxlint-disable-next-line no-await-in-loop -- one feed after another
			await feed.caughtUp();
			expect(feed.frames).toHaveLength(1);
			expect(feed.frames[0]).not.toHaveProperty("paused");
			feed.socket.close();
		}

		releaseWorkspace(space);
	});

	it("reaches a group the asks are shared with, and no one outside it", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const cy = callerFor("cy", space);
		const id = await ask(ada);
		await share(ada, id, withGroups([await made(ada, "Design", ["bo"])]));
		await drain(personStub(space, "ada"), "relay");
		const [bos, cys] = await Promise.all([follow(bo, "workspace"), follow(cy, "workspace")]);
		await Promise.all([bos.until(1), cys.until(1)]);
		await paused(space, Date.now() + DAY, 1);
		expect(await bos.heard((frame) => frame.type === "paused")).toMatchObject({ owner: "ada" });
		await caughtUp(cys);
		expect(cys.frames).toHaveLength(1);

		for (const each of [bos, cys]) {
			each.socket.close();
		}
	});

	it("is told whoever the asks come to be shared with, or are no longer, though relayed after it", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const start = Date.now() + DAY;
		holdWorkspace(space, start);
		const id = await ask(ada);
		const bos = await follow(bo, "workspace");
		await bos.until(1);

		// Shared, and paused before that is relayed.
		await share(ada, id, withGroups([], true));
		await paused(space, start + DAY, 1);
		await drain(personStub(space, "ada"), "relay");
		expect(await bos.heard((frame) => frame.type === "paused")).toMatchObject({
			owner: "ada",
			until: expect.any(String),
		});

		// Carrying on, unshared, and paused again before that is relayed: none of hers is his.
		await paused(space, null, 2);
		await share(ada, id, withGroups([]));
		const told = bos.frames.length;
		await paused(space, start + DAY, 3);
		await drain(personStub(space, "ada"), "relay");
		await bos.heard((frame) => frame.type === "ask.removed");
		await caughtUp(bos);
		const heard = bos.frames.slice(told).filter((frame) => frame.type === "paused");
		expect(heard.at(-1)).toEqual({ type: "paused", owner: "ada" });
		bos.socket.close();
		releaseWorkspace(space);
	});

	it("ends on the page of whoever the asks were shared with, once its person is removed", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const id = await ask(ada);
		await share(ada, id, withGroups([], true));
		await drain(personStub(space, "ada"), "relay");
		await paused(space, Date.now() + DAY, 1);
		const bos = await follow(bo, "workspace");
		expect((await bos.until(1))[0]).toMatchObject({ paused: [{ owner: "ada" }] });
		await core().removePerson(space, "ada");
		expect(
			await bos.heard((frame) => frame.type === "paused" && frame.until === undefined),
		).toEqual({ type: "paused", owner: "ada" });
		bos.socket.close();
	});

	it("is said again to no one when nothing of it changed", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const id = await ask(ada);
		await share(ada, id, withGroups([], true));
		await drain(personStub(space, "ada"), "relay");
		const bos = await follow(bo, "workspace");
		await bos.until(1);
		const until = Date.now() + DAY;
		await paused(space, until, 1);
		await paused(space, until, 1);
		await paused(space, until, 2);
		await bos.heard((frame) => frame.type === "paused");
		await caughtUp(bos);
		expect(bos.frames.filter((frame) => frame.type === "paused")).toHaveLength(1);
		bos.socket.close();
	});

	it("stays over what is still shared with a reader, by a group or with everyone, as one ask or one way goes", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const start = Date.now() + DAY;
		holdWorkspace(space, start);
		let revision = 0;
		const say = (until: number | null) => paused(space, until, (revision += 1));
		const group = await made(ada, "Design", ["bo"]);
		const [one, other] = [await ask(ada), await ask(ada)];
		await share(ada, one, withGroups([group], true));
		await share(ada, other, withGroups([group]));
		await drain(personStub(space, "ada"), "relay");
		await say(start + DAY);
		const bos = await follow(bo, "workspace");
		expect((await bos.until(1))[0]).toMatchObject({ paused: [{ owner: "ada" }] });

		// Each goes while the pause holds, as a relay late from before it does.
		for (const [id, audience] of [
			[one, withGroups([group])],
			[one, withGroups([])],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one share after another
			await say(null);
			// oxlint-disable-next-line no-await-in-loop -- one share after another
			await share(ada, id, audience);
			// oxlint-disable-next-line no-await-in-loop -- one share after another
			await say(start + DAY);
			// oxlint-disable-next-line no-await-in-loop -- one share after another
			await drain(personStub(space, "ada"), "relay");
			// oxlint-disable-next-line no-await-in-loop -- one share after another
			await caughtUp(bos);
			expect(bos.frames.findLast((frame) => frame.type === "paused")).toHaveProperty("until");
		}

		bos.socket.close();
		releaseWorkspace(space);
	});

	it("tells no one of a share undone before it was relayed", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		// Its clock held, so the relay runs only as the test runs it.
		const start = Date.now() + DAY;
		holdWorkspace(space, start);
		const id = await ask(ada);
		const bos = await follow(bo, "workspace");
		await bos.until(1);
		await share(ada, id, withGroups([], true));
		await share(ada, id, withGroups([]));
		await paused(space, start + DAY, 1);
		await drain(personStub(space, "ada"), "relay");
		await caughtUp(bos);
		expect(bos.frames.filter((frame) => frame.type === "paused")).toEqual([]);
		bos.socket.close();
		releaseWorkspace(space);
	});

	it("is told once the word that failed to be told is followed by another, changed or not", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const id = await ask(ada);
		await share(ada, id, withGroups([], true));
		await drain(personStub(space, "ada"), "relay");
		await paused(space, Date.now() + DAY, 1);
		const bos = await follow(bo, "workspace");
		await bos.until(1);

		// The workspace's store keeps the word, and stops before it tells the inboxes.
		const run = (sql: string) =>
			runInDurableObject(workspaceStub(space), (_, state) => {
				state.storage.sql.exec(sql);
			});

		await run("ALTER TABLE shared RENAME TO hidden");

		const said = await paused(space, null, 2).then(
			() => "said",
			() => "failed",
		);

		expect(said).toBe("failed");
		await run("ALTER TABLE hidden RENAME TO shared");
		await paused(space, null, 3);
		expect(
			await bos.heard((frame) => frame.type === "paused" && frame.until === undefined),
		).toEqual({ type: "paused", owner: "ada" });
		bos.socket.close();
	});
});

const alarmOf = (stub: ReturnType<typeof workspaceStub>) =>
	runInDurableObject(stub, (_object, state) => state.storage.getAlarm());

/** A change each feed tells Ada of: an ask of hers on her own, and one of Bo's on the workspace's. */
const changing = {
	own: async (space: string) => {
		await ask(callerFor("ada", space));
	},
	workspace: async (space: string) => {
		const bo = callerFor("bo", space);
		const id = await ask(bo);

		const shared = await core().Asks_setAudience(bo, {
			id,
			owner: "bo",
			workspace: true,
			groups: [],
			canDecide: false,
		});

		if (shared.status !== 200) {
			throw new Error(`The ask's sharing was answered ${shared.status}.`);
		}

		await drain(personStub(space, "bo"), "relay");
	},
} satisfies { readonly [feed in Feed]: (space: string) => Promise<void> };

describe("an inbox's socket that ends", () => {
	it.each(["own", "workspace"] as const)(
		"on the %s feed, hears what changes before its end and nothing after, and is closed with 4002 as the next change comes",
		async (feed) => {
			const space = crypto.randomUUID();
			const ada = callerFor("ada", space);
			holdWorkspace(space, START);
			const ending = await follow(ada, feed, START + MINUTE);
			const lasting = await follow(ada, feed);
			await Promise.all([ending.until(1), lasting.until(1)]);

			holdWorkspace(space, START + MINUTE - 1);
			await changing[feed](space);
			expect(await ending.until(2)).toHaveLength(2);

			holdWorkspace(space, START + MINUTE);
			await changing[feed](space);
			expect(await lasting.until(3)).toHaveLength(3);
			expect(await ending.closedSoon()).toBe(4002);
			expect(ending.frames).toHaveLength(2);
			expect(await lasting.closedSoon()).toBe("still open");
			lasting.socket.close();
		},
		20_000,
	);

	it("is closed by its store's alarm where nothing changes, though the store slept meanwhile, and the alarm is set for the next to end", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const stub = workspaceStub(space);
		holdWorkspace(space, START);
		const later = await follow(ada, "workspace", START + 2 * MINUTE);
		const first = await follow(ada, "workspace", START + MINUTE - 2000);
		const lasting = await follow(ada, "workspace");
		await Promise.all([first.until(1), later.until(1), lasting.until(1)]);
		// On a whole five seconds, so those that end within the same are closed together.
		expect(await alarmOf(stub)).toBe(START + MINUTE);
		await evictDurableObject(stub);

		holdWorkspace(space, START + MINUTE);
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await first.closedSoon()).toBe(4002);
		await caughtUp(later, lasting);
		expect(await alarmOf(stub)).toBe(START + 2 * MINUTE);

		holdWorkspace(space, START + 2 * MINUTE);
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await later.closedSoon()).toBe(4002);
		expect(await lasting.closedSoon()).toBe("still open");
		expect(await alarmOf(stub)).toBeNull();
		lasting.socket.close();
	}, 20_000);

	it("has its store's alarm still set for its end, though the store slept and a call woke it", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const stub = workspaceStub(space);
		holdWorkspace(space, START);
		const inbox = await follow(ada, "workspace", START + MINUTE);
		await inbox.until(1);
		await evictDurableObject(stub);

		await ticketFor(ada, "workspace");
		expect(await alarmOf(stub)).toBe(START + MINUTE);

		holdWorkspace(space, START + MINUTE);
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await inbox.closedSoon()).toBe(4002);
	}, 20_000);

	it("isn't opened once it would have ended, though its ticket may still be spent", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		holdWorkspace(space, START);
		const inTime = await ticketFor(ada, "own", START + 10_000);
		const late = await ticketFor(ada, "own", START + 10_000);

		holdWorkspace(space, START + 9999);
		const opened = await open(inTime);
		opened.socket.close();

		holdWorkspace(space, START + 10_000);
		expect((await upgradeAt(late.ref, late.secret)).status).toBe(401);
	});

	it("ends five minutes after its ticket was asked for, where its edge is still to be updated", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		holdWorkspace(space, START);
		const issued = await Effect.runPromise(personClientFor(space, "ada").issueTicket("ada"));
		const inbox = await open({ ref: issued.storeRef, secret: issued.secret });
		await inbox.until(1);

		holdWorkspace(space, START + 5 * MINUTE - 1);
		await ask(ada);
		expect(await inbox.until(2)).toHaveLength(2);

		holdWorkspace(space, START + 5 * MINUTE);
		await ask(ada);
		expect(await inbox.closedSoon()).toBe(4002);
		expect(inbox.frames).toHaveLength(2);
	});

	it("isn't opened by a ticket kept in an earlier shape, so its client asks for another", async () => {
		const space = crypto.randomUUID();
		const ticket = await ticketFor(callerFor("ada", space), "own");
		// Kept without the column: the row takes what the migration gives it.
		await runInDurableObject(personStub(space, "ada"), (_object, state) => {
			const { sql } = state.storage;

			const { hash, actor, expires } = sql
				.exec<{ hash: string; actor: string; expires: string }>(
					"DELETE FROM event_tickets RETURNING token_hash AS hash, actor_id AS actor, expires_at AS expires",
				)
				.one();

			sql.exec(
				"INSERT INTO event_tickets (token_hash, actor_id, expires_at) VALUES (?, ?, ?)",
				hash,
				actor,
				expires,
			);
		});
		expect((await upgradeAt(ticket.ref, ticket.secret)).status).toBe(401);
	});

	it("is closed with 1012, and sent nothing more, where it was kept in an earlier shape", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const inbox = await follow(ada, "own");
		await inbox.until(1);
		await runInDurableObject(personStub(space, "ada"), (_object, state) => {
			for (const socket of state.getWebSockets(INBOX_TAG)) {
				const attached = attachmentOf(socket);
				socket.serializeAttachment({ ...attached, until: undefined });
			}
		});
		await ask(ada);
		expect(await inbox.closedSoon()).toBe(1012);
		expect(inbox.frames).toHaveLength(1);
	});
});
