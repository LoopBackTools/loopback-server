import {
	BUILD_HEADER,
	EVENTS_PROTOCOL,
	REVISION_HEADER,
	TICKET_PROTOCOL_PREFIX,
} from "@loopbacktools/contract";
import type { ServerEvent } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect, Fiber, Stream } from "effect";
import { describe, expect, it } from "vitest";
import { make } from "../../../client/src/index.ts";
import type { InboxState } from "../../../client/src/index.ts";
import { rpcOf, unwrapTicket } from "../../src/edge/index.ts";
import { eventsUpgrade } from "../../src/rpc.ts";
import { drain, personStub } from "../core/stores.ts";
import {
	api,
	BASE,
	core,
	deploy,
	fetchEdge,
	json,
	jwtDeployment,
	ORIGIN,
	OWNER,
	ownerRef,
	question,
	workspaceRef,
	TOKENS,
} from "./helpers.ts";
import type { Edge } from "./helpers.ts";
import type { Person } from "./worker.ts";

const upgrade = (
	protocols: string,
	headers: Record<string, string> = {},
	edge?: Edge,
	query = "",
) =>
	fetchEdge(
		`${BASE}/events${query}`,
		{ headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": protocols, ...headers } },
		edge,
	);

/** A ticket for the owner's own feed, as the edge hands one to a browser. */
const ticket = async () => {
	const response = await api("/events/tickets?feed=own", { method: "POST" });
	expect(response.status).toBe(201);
	const issued: { ticket: string; expiresAt: string } = await response.json();

	return issued.ticket;
};

const firstFrames = (socket: WebSocket, count: number) => {
	const frames: Array<ServerEvent> = [];

	const arrived = new Promise<Array<ServerEvent>>((resolve) => {
		socket.addEventListener("message", (event) => {
			frames.push(JSON.parse(String(event.data)));

			if (frames.length === count) {
				resolve(frames);
			}
		});
	});

	socket.accept();

	return arrived;
};

describe("the event socket", () => {
	it("opens once with a ticket, and streams the space", async () => {
		const pass = await ticket();
		const response = await upgrade(`loopback.v1, loopback.ticket.${pass}`);
		expect(response.status).toBe(101);
		expect(response.headers.get("Sec-WebSocket-Protocol")).toBe("loopback.v1");
		const socket = response.webSocket;

		if (socket === null) {
			throw new Error("no socket");
		}

		const frames = firstFrames(socket, 3);
		const askId = await question("Stream me?");
		const [first, second, third] = await frames;
		expect(first?.type).toBe("snapshot");
		expect(second?.type).toBe("version");
		expect(third).toMatchObject({ type: "ask.opened", ask: { id: askId } });
		socket.close();
		expect((await upgrade(`loopback.v1, loopback.ticket.${pass}`)).status).toBe(401);
	});

	it("opens each feed with a ticket of its own, and each sends its first frame", async () => {
		for (const feed of ["own", "workspace"] as const) {
			// oxlint-disable-next-line no-await-in-loop -- each feed is opened once the one before it has sent its first frame, so a failure names the feed it was for
			const issued = await api(`/events/tickets?feed=${feed}`, { method: "POST" });
			expect(issued.status, feed).toBe(201);
			// oxlint-disable-next-line no-await-in-loop -- read as its ticket is issued, above
			const { ticket: pass }: { ticket: string } = await issued.json();
			// oxlint-disable-next-line no-await-in-loop -- opened with the ticket just issued
			const response = await upgrade(`loopback.v1, loopback.ticket.${pass}`);
			expect(response.status, feed).toBe(101);
			expect(response.headers.get("Sec-WebSocket-Protocol"), feed).toBe("loopback.v1");
			const socket = response.webSocket;

			if (socket === null) {
				throw new Error(`No socket for the ${feed} feed.`);
			}

			// oxlint-disable-next-line no-await-in-loop -- the feed's first frame, before the next is opened
			const [first] = await firstFrames(socket, 1);
			expect(first, feed).toMatchObject({
				type: "snapshot",
				snapshot: { open: expect.any(Array), recent: expect.any(Array) },
			});
			socket.close();
		}
	});

	it("refuses the core's ticket offered without its workspace, as the core can't read what is left", async () => {
		const bare = unwrapTicket(await ticket())?.ticket ?? "";
		const refused = await upgrade(`loopback.v1, loopback.ticket.${bare}`);
		expect(refused.status).toBe(401);
		expect(await refused.json()).toEqual({
			code: "auth.unauthorized",
			message: "The event ticket is not valid, or was already used.",
		});
	});

	it("opens for a client that sends a token as a header, onto the feed it names", async () => {
		const response = await upgrade(
			"loopback.v1",
			{ Authorization: `Bearer ${TOKENS.ada.inbox}` },
			undefined,
			"?feed=own",
		);

		expect(response.status).toBe(101);
		const socket = response.webSocket;

		if (socket === null) {
			throw new Error("no socket");
		}

		const [first] = await firstFrames(socket, 1);
		expect(first?.type).toBe("snapshot");
		socket.close();
	});

	it("asks a header-authenticated socket which feed it follows", async () => {
		const ada = { Authorization: `Bearer ${TOKENS.ada.inbox}` };
		const unnamed = await upgrade("loopback.v1", ada);
		expect(unnamed.status).toBe(400);
		expect(await unnamed.json()).toMatchObject({ code: "events.feed_required" });
		const unknown = await upgrade("loopback.v1", ada, undefined, "?feed=everyone");
		expect(unknown.status).toBe(400);
		const older = await upgrade("loopback.v1", { ...ada, [REVISION_HEADER]: "3" });
		expect(older.status).toBe(409);
		const workspace = await upgrade("loopback.v1", ada, undefined, "?feed=workspace");
		expect(workspace.status).toBe(101);
		workspace.webSocket?.accept();
		workspace.webSocket?.close();
	});

	it("refuses a token as a subprotocol, a missing one, and any ticket the core did not issue", async () => {
		expect((await upgrade("loopback.v1")).status).toBe(401);
		expect((await upgrade(`loopback.v1, loopback.token.${TOKENS.owner.inbox}`)).status).toBe(401);

		// Refused alike, whether the edge can't route it or the core can't read it or didn't issue it.
		for (const offered of [
			"nonsense",
			`${workspaceRef}.forged`,
			`default.${workspaceRef}.forged`,
			`default.${workspaceRef}`,
			`default.${ownerRef}.forged.more`,
			"default..forged",
		]) {
			// oxlint-disable-next-line no-await-in-loop -- each ticket is offered once the one before it was refused, so a failure names the ticket it was for
			const refused = await upgrade(`loopback.v1, loopback.ticket.${offered}`);
			expect(refused.status, offered).toBe(401);
			// oxlint-disable-next-line no-await-in-loop -- read as its upgrade is refused, above
			expect(await refused.json(), offered).toEqual({
				code: "auth.unauthorized",
				message: "The event ticket is not valid, or was already used.",
			});
		}
	});

	it("refuses a ticket once its minute is up", async () => {
		const pass = await ticket();
		// The owner's own store issued it: their asks are what it streams.
		await runInDurableObject(
			exports.Person.get(exports.Person.idFromString(ownerRef.slice(1))),
			(_o, state) => {
				state.storage.sql.exec(
					"UPDATE event_tickets SET expires_at = ?",
					"2000-01-01T00:00:00.000Z",
				);
			},
		);
		expect((await upgrade(`loopback.v1, loopback.ticket.${pass}`)).status).toBe(401);
	});

	it("refuses a plain request", async () => {
		const response = await api("/events");
		expect(response.status).toBe(426);
		expect(await response.json()).toMatchObject({ code: "events.upgrade_required" });
	});
});

describe("what the socket forwards to the core", () => {
	/** A deployment whose core answers an upgrade with the headers it was sent. */
	const echoing = deploy({ cores: () => ({ of: () => rpcOf(env.ECHO_CORE) }) });
	const credentials = { Cookie: "session=secret", Authorization: `Bearer ${TOKENS.owner.inbox}` };

	it("is the upgrade's own headers, never a cookie or a token", async () => {
		const pass = await ticket();

		for (const response of [
			// A browser with a ticket, sending its cookies along.
			await upgrade(`loopback.v1, loopback.ticket.${pass}`, credentials, echoing),
			// A client let in by its header.
			await upgrade("loopback.v1", credentials, echoing, "?feed=own"),
		]) {
			expect(response.status).toBe(200);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const forwarded: Record<string, string> = await response.json();
			expect(forwarded).toMatchObject({ upgrade: "websocket" });
			expect(forwarded["sec-websocket-protocol"]).toMatch(/^loopback\.v1/);
			expect(forwarded).not.toHaveProperty("cookie");
			expect(forwarded).not.toHaveProperty("authorization");
		}
	});

	it("forwards only loopback.v1 to the core, never the ticket offered beside it", async () => {
		const pass = await ticket();

		for (const offered of [
			`loopback.v1, loopback.ticket.${pass}`,
			`loopback.ticket.${pass}, chat, loopback.v1`,
		]) {
			// oxlint-disable-next-line no-await-in-loop -- each upgrade is made once the one before it has answered, so a failure names what it offered
			const response = await upgrade(offered, {}, echoing);
			expect(response.status, offered).toBe(200);
			// oxlint-disable-next-line no-await-in-loop -- read as its upgrade answers, above
			const forwarded: Record<string, string> = await response.json();
			expect(forwarded["sec-websocket-protocol"], offered).toBe("loopback.v1");
		}

		// A client that doesn't offer loopback.v1 is forwarded no protocol at all.
		const bare = await upgrade(`loopback.ticket.${pass}`, {}, echoing);
		expect(bare.status).toBe(200);
		expect(await bare.json()).not.toHaveProperty("sec-websocket-protocol");
	});

	it("names the edge's own build: the edge build reaches the core on upgrade, on either path", async () => {
		const pass = await ticket();

		for (const response of [
			await upgrade(`loopback.v1, loopback.ticket.${pass}`, {}, echoing),
			await upgrade(
				"loopback.v1",
				{ Authorization: `Bearer ${TOKENS.ada.inbox}` },
				echoing,
				"?feed=own",
			),
			// Whatever a client says the edge's build is, it is the edge's own that is named.
			await upgrade(
				`loopback.v1, loopback.ticket.${pass}`,
				{ "Loopback-Edge-Build": "2099-01-01T00:00:00.000Z" },
				echoing,
			),
		]) {
			expect(response.status).toBe(200);
			// oxlint-disable-next-line no-await-in-loop -- read as its upgrade answers, above
			const forwarded: Record<string, string> = await response.json();
			expect(forwarded["loopback-edge-build"]).toBe(env.CF_VERSION_METADATA.timestamp);
		}
	});
});

/** The owner's own store, which issues the tickets for their own feed and spends them. */
const ownStore = () => exports.Person.get(exports.Person.idFromString(ownerRef.slice(1)));

/** How many upgrades the owner's store has been handed so far. */
const handedSoFar = () => runInDurableObject(ownStore(), (store: Person) => store.upgrades.length);

/** The headers of each upgrade the owner's store was handed after the first `from`. */
const handedSince = (from: number) =>
	runInDurableObject(ownStore(), (store: Person) => store.upgrades.slice(from));

describe("what reaches the store", () => {
	it("opens a browser's upgrade, and offers the store loopback.v1 alone, never the ticket", async () => {
		const pass = await ticket();
		const before = await handedSoFar();
		// As a browser opens it, `new WebSocket(url, ["loopback.v1", "loopback.ticket.<ticket>"])`,
		// through the test Worker's own fetch, its edge, its core over the binding, and the store.
		const response = await upgrade(`loopback.v1, loopback.ticket.${pass}`);
		expect(response.status).toBe(101);
		expect(response.headers.get("Sec-WebSocket-Protocol")).toBe("loopback.v1");
		const socket = response.webSocket;

		if (socket === null) {
			throw new Error("no socket");
		}

		const [first] = await firstFrames(socket, 1);
		expect(first?.type).toBe("snapshot");
		socket.close();

		const handed = await handedSince(before);
		expect(handed).toHaveLength(1);
		expect(handed[0]?.["sec-websocket-protocol"]).toBe("loopback.v1");
		expect(JSON.stringify(handed)).not.toContain(TICKET_PROTOCOL_PREFIX);
		expect(JSON.stringify(handed)).not.toContain(unwrapTicket(pass)?.ticket ?? pass);
	});

	it("is the edge's build, which the socket hears after its snapshot", async () => {
		const pass = await ticket();
		const before = await handedSoFar();
		const response = await upgrade(`loopback.v1, loopback.ticket.${pass}`);
		expect(response.status).toBe(101);
		const socket = response.webSocket;

		if (socket === null) {
			throw new Error("no socket");
		}

		const [first, second] = await firstFrames(socket, 2);
		expect(first?.type).toBe("snapshot");
		expect(second).toEqual({
			type: "version",
			revision: REVISION,
			build: env.CF_VERSION_METADATA.timestamp,
		});
		socket.close();

		const [handed] = await handedSince(before);
		expect(handed?.["loopback-edge-build"]).toBe(env.CF_VERSION_METADATA.timestamp);
	});

	it("is offered loopback.v1 alone by the core, whatever a caller of the core offered beside it", async () => {
		// A caller that hands the core an upgrade itself, as no edge does, offering a ticket beside the
		// protocol, in either order, and one offering no loopback.v1 at all.
		const planted = `${TICKET_PROTOCOL_PREFIX}default.planted`;

		for (const [offered, protocol] of [
			[`${EVENTS_PROTOCOL}, ${planted}`, EVENTS_PROTOCOL],
			[`${planted}, chat, ${EVENTS_PROTOCOL}`, EVENTS_PROTOCOL],
			[planted, undefined],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- each upgrade is made once the one before it has answered, so a failure names what it offered
			const pass = unwrapTicket(await ticket())?.ticket ?? "";
			// oxlint-disable-next-line no-await-in-loop -- read before this upgrade, as the store keeps every upgrade it is handed
			const before = await handedSoFar();

			// oxlint-disable-next-line no-await-in-loop -- as above: one upgrade at a time
			const response = await rpcOf(env.CORE).fetch(
				eventsUpgrade(pass, { Upgrade: "websocket", "Sec-WebSocket-Protocol": offered }),
			);

			expect(response.status, offered).toBe(101);
			response.webSocket?.accept();
			response.webSocket?.close();
			// oxlint-disable-next-line no-await-in-loop -- read as its upgrade answers, above
			const [handed] = await handedSince(before);
			expect(handed?.["sec-websocket-protocol"], offered).toBe(protocol);
			expect(JSON.stringify(handed), offered).not.toContain(TICKET_PROTOCOL_PREFIX);
		}
	});

	it("is handed only the upgrade's own headers, whatever reached the core with it", async () => {
		const pass = unwrapTicket(await ticket())?.ticket ?? "";
		const before = await handedSoFar();

		const response = await rpcOf(env.CORE).fetch(
			eventsUpgrade(pass, {
				Upgrade: "websocket",
				"Sec-WebSocket-Protocol": EVENTS_PROTOCOL,
				Cookie: "session=secret",
				Authorization: `Bearer ${TOKENS.owner.inbox}`,
				"X-Planted": "planted",
			}),
		);

		expect(response.status).toBe(101);
		response.webSocket?.accept();
		response.webSocket?.close();
		const [handed] = await handedSince(before);
		expect(handed).toMatchObject({
			upgrade: "websocket",
			"sec-websocket-protocol": EVENTS_PROTOCOL,
		});
		expect(handed).not.toHaveProperty("cookie");
		expect(handed).not.toHaveProperty("authorization");
		expect(handed).not.toHaveProperty("x-planted");
		// Nothing else but the code the core names itself by, which it sets on every request to a store.
		expect(Object.keys(handed ?? {}).toSorted()).toEqual(
			[BUILD_HEADER, REVISION_HEADER, "Sec-WebSocket-Protocol", "Upgrade"]
				.map((name) => name.toLowerCase())
				.toSorted(),
		);
	});
});

/**
 * A WebSocket class for the client that opens its socket through an edge's own `fetch`, as a
 * browser's would reach the edge's `/api/v1/events`.
 */
const socketsThrough = (edge: Edge) =>
	class EdgeSocket extends EventTarget {
		static readonly OPEN = 1;
		readyState = 0;
		#socket: WebSocket | null = null;

		constructor(url: string, protocols: Array<string>) {
			super();
			void fetchEdge(
				url.replace(/^ws/, "http"),
				{ headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": protocols.join(", ") } },
				edge,
			).then((response) => {
				const socket = response.webSocket;

				if (socket === null) {
					this.readyState = 3;
					this.dispatchEvent(new Event("close"));

					return;
				}

				socket.addEventListener("message", (event) => {
					this.dispatchEvent(new MessageEvent("message", { data: event.data }));
				});
				socket.addEventListener("close", () => {
					this.readyState = 3;
					this.dispatchEvent(new Event("close"));
				});
				socket.accept();
				this.readyState = 1;
				this.#socket = socket;
			});
		}

		send(data: string) {
			this.#socket?.send(data);
		}

		close() {
			this.#socket?.close();
		}
	};

/** A stand-in for the platform's `WebSocket`: a class whose sockets have some of a WebSocket's members. */
type SocketClass = new (url: string, protocols: Array<string>) => Partial<WebSocket>;

/** The sockets through `edge`, as a stand-in. */
const standInFor = (edge: Edge): SocketClass => socketsThrough(edge);

describe("what a person may do with an ask shared with them", () => {
	it("is what the asker let their group do, over the API and the workspace socket alike", async () => {
		const created = await core().Groups_create(OWNER, { name: `Reviewers ${crypto.randomUUID()}` });

		if (created.status !== 201) {
			throw new Error(`Not made: ${JSON.stringify(created.body)}`);
		}

		const group = created.body.id;
		const members = await core().Groups_setMembers(OWNER, { id: group, members: ["ada"] });
		expect(members.status).toBe(200);
		const askId = await question(`Shared with ${group}?`);

		const shared = await api(
			`/asks/${askId}/audience?owner=owner`,
			json({ workspace: false, groups: [group], canDecide: false }, "PUT"),
		);

		expect(shared.status).toBe(200);
		await drain(personStub("default", "owner"), "relay");
		const sharee = { askBack: true, decide: false, dismiss: false, share: false, see: true };

		// Ada, in the group, reads it over the API with her inbox's token.
		const read = await api(`/asks/${askId}?owner=owner`, { token: TOKENS.ada.inbox });
		expect(read.status).toBe(200);
		const body: { readonly permissions?: unknown } = await read.json();
		expect(body.permissions).toEqual(sharee);

		// And follows her workspace feed: its first frame has it, and so does the frame of its change.
		const issued = await api("/events/tickets?feed=workspace", {
			method: "POST",
			token: TOKENS.ada.inbox,
		});

		expect(issued.status).toBe(201);
		const { ticket: pass }: { readonly ticket: string } = await issued.json();
		const response = await upgrade(`loopback.v1, loopback.ticket.${pass}`);
		expect(response.status).toBe(101);
		const socket = response.webSocket;

		if (socket === null) {
			throw new Error("no socket");
		}

		const frames = firstFrames(socket, 3);

		expect(
			await core().updateAsk(OWNER, {
				askId,
				questions: [
					{
						question: `Shared with ${group}, today?`,
						options: [{ label: "Yes" }, { label: "No" }],
					},
				],
			}),
		).toMatchObject({ outcome: "done" });
		await drain(personStub("default", "owner"), "relay");
		const [first, version, changed] = await frames;
		expect(version?.type).toBe("version");

		const inFirst =
			first?.type === "snapshot"
				? first.snapshot.open.find((each) => each.id === askId)
				: undefined;

		expect(inFirst?.permissions).toEqual(sharee);
		expect(changed).toMatchObject({
			type: "ask.updated",
			ask: { id: askId, owner: "owner", version: 2, permissions: sharee },
		});
		socket.close();
	});
});

describe("an inbox, through the client", () => {
	it("shows an ask shared with a person in their inbox, at once and live", async () => {
		const { edge, token } = await jwtDeployment();
		const workspace = crypto.randomUUID();
		const ada = await token({ workspace }, "ada");

		// Bo's agent's, in his store, shared with everyone: Ada's inbox has it from the workspace's
		// feed.
		const bo = {
			space: workspace,
			actor: { id: "bo" },
			role: "member",
			freshUntil: "unbounded",
		} as const;

		const his = await core().askQuestion(
			bo,
			{
				questions: [{ question: "Keep the old cache?" }],
				project: "feeds",
			},
			undefined,
			undefined,
			undefined,
		);

		if (his.outcome !== "started") {
			throw new Error(`The question was ${his.outcome}.`);
		}

		const shared = his.askId;
		const relayed = () => drain(personStub(workspace, "bo"), "relay");

		const set = await core().Asks_setAudience(bo, {
			id: shared,
			owner: "bo",
			workspace: true,
			groups: [],
			canDecide: false,
		});

		expect(set.status).toBe(200);
		await relayed();
		await new Promise((resolve) => {
			setTimeout(resolve, 5);
		});

		// Her agent's, in her store: the JWT gate names her by the token's subject.
		const hers = await core().askQuestion(
			{ space: workspace, actor: { id: "ada" }, role: "member", freshUntil: "unbounded" },
			{
				questions: [
					{ question: "Ship the cache today?", options: [{ label: "Yes" }, { label: "No" }] },
				],
				project: "feeds",
			},
			undefined,
			undefined,
			undefined,
		);

		if (hers.outcome !== "started") {
			throw new Error(`The question was ${hers.outcome}.`);
		}

		const client = make({
			baseUrl: ORIGIN,
			token: ada,
			fetch: (input, init) =>
				// oxlint-disable-next-line @nkzw/no-instanceof -- fetch's input is a string, a URL or a Request, told apart by their classes
				fetchEdge(input instanceof Request ? input.url : String(input), init, edge),
			// SAFETY: the client opens a socket with a URL and its protocols, listens on it, and sends,
			// closes and reads the state of it, which the stand-in's sockets do.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the stand-in has the members of a WebSocket the client uses; giving it every member would answer, with what the stand-in made up, a call the client makes by mistake, which throws today
			WebSocket: standInFor(edge) as typeof globalThis.WebSocket,
		});

		const states: Array<InboxState> = [];

		const following = Effect.runFork(
			Stream.runForEach(client.inbox, (state) => Effect.sync(() => states.push(state))),
		);

		const latest = () => states.at(-1);
		await expect.poll(() => latest()?.status, { timeout: 3000 }).toBe("live");
		// Hers, from her store's feed, and Bo's, from the workspace's: newest first.
		expect(latest()?.open.map((ask) => ask.id)).toEqual([hers.askId, shared]);

		const replied = await core().Asks_reply(bo, {
			id: shared,
			owner: "bo",
			reply: { outcome: "dismissed" },
		});

		expect(replied.status).toBe(200);
		await relayed();
		await expect
			.poll(() => latest()?.recent.map((ask) => ask.id), { timeout: 3000 })
			.toEqual([shared]);
		expect(latest()?.open.map((ask) => ask.id)).not.toContain(shared);
		await Effect.runPromise(Fiber.interrupt(following));
	});
});
