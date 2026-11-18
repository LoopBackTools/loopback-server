import { REVISION_HEADER, type ServerEvent } from "@loopbacktools/contract";
import * as Read from "@loopbacktools/contract/schema";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect, Fiber, Stream } from "effect";
import { describe, expect, it } from "vitest";
import { type InboxState, make } from "../../../client/src/index.ts";
import { rpcOf, unwrapTicket } from "../../src/edge/index.ts";
import {
	api,
	BASE,
	core,
	deploy,
	type Edge,
	fetchEdge,
	json,
	jwtDeployment,
	ORIGIN,
	ownerRef,
	question,
	spaceId,
	TOKENS,
} from "./helpers.ts";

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
	const frames: ServerEvent[] = [];
	const arrived = new Promise<ServerEvent[]>((resolve) => {
		socket.addEventListener("message", (event) => {
			frames.push(JSON.parse(String(event.data)));
			if (frames.length === count) resolve(frames);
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
		if (socket === null) throw new Error("no socket");
		const frames = firstFrames(socket, 2);
		const askId = await question("Stream me?");
		const [first, second] = await frames;
		expect(first?.type).toBe("snapshot");
		expect(second).toMatchObject({ type: "ask.opened", ask: { id: askId } });
		socket.close();
		expect((await upgrade(`loopback.v1, loopback.ticket.${pass}`)).status).toBe(401);
	});

	it("opens with a revision 2 ticket, which names no workspace", async () => {
		const issued = await ticket();
		const wrapped = unwrapTicket(issued);
		expect(wrapped?.workspace).toBe("default");
		// What a revision 2 edge handed out: the core's own `<spaceId>.<secret>`.
		const bare = wrapped?.ticket ?? "";
		expect(bare.split(".")).toHaveLength(2);
		const response = await upgrade(`loopback.v1, loopback.ticket.${bare}`);
		expect(response.status).toBe(101);
		const socket = response.webSocket;
		if (socket === null) throw new Error("no socket");
		const [first] = await firstFrames(socket, 1);
		expect(first?.type).toBe("snapshot");
		socket.close();
	});

	it("opens for a client that sends a token as a header, onto the feed it names", async () => {
		const response = await upgrade(
			"loopback.v1",
			{ Authorization: `Bearer ${TOKENS.ada}` },
			undefined,
			"?feed=own",
		);
		expect(response.status).toBe(101);
		const socket = response.webSocket;
		if (socket === null) throw new Error("no socket");
		const [first] = await firstFrames(socket, 1);
		expect(first?.type).toBe("snapshot");
		socket.close();
	});

	it("asks a header-authenticated socket which feed it follows", async () => {
		const ada = { Authorization: `Bearer ${TOKENS.ada}` };
		const unnamed = await upgrade("loopback.v1", ada);
		expect(unnamed.status).toBe(400);
		expect(await unnamed.json()).toMatchObject({ code: "events.feed_required" });
		const unknown = await upgrade("loopback.v1", ada, undefined, "?feed=everyone");
		expect(unknown.status).toBe(400);
		// A caller naming revision 3 follows its own feed, the one there was.
		const older = await upgrade("loopback.v1", { ...ada, [REVISION_HEADER]: "3" });
		expect(older.status).toBe(101);
		older.webSocket?.accept();
		older.webSocket?.close();
		const workspace = await upgrade("loopback.v1", ada, undefined, "?feed=workspace");
		expect(workspace.status).toBe(101);
		workspace.webSocket?.accept();
		workspace.webSocket?.close();
	});

	it("refuses a token as a subprotocol, a missing one, and any ticket the core did not issue", async () => {
		expect((await upgrade("loopback.v1")).status).toBe(401);
		expect((await upgrade(`loopback.v1, loopback.token.${TOKENS.owner}`)).status).toBe(401);
		expect((await upgrade("loopback.v1, loopback.ticket.nonsense")).status).toBe(401);
		expect((await upgrade(`loopback.v1, loopback.ticket.${spaceId}.forged`)).status).toBe(401);
		expect((await upgrade(`loopback.v1, loopback.ticket.default.${spaceId}.forged`)).status).toBe(
			401,
		);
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
	const credentials = { Cookie: "session=secret", Authorization: `Bearer ${TOKENS.owner}` };

	it("is the upgrade's own headers, never a cookie or a token", async () => {
		const pass = await ticket();
		for (const response of [
			// A browser with a ticket, sending its cookies along.
			await upgrade(`loopback.v1, loopback.ticket.${pass}`, credentials, echoing),
			// A client let in by its header.
			await upgrade("loopback.v1", credentials, echoing, "?feed=own"),
		]) {
			expect(response.status).toBe(200);
			const forwarded: Record<string, string> = await response.json();
			expect(forwarded).toMatchObject({ upgrade: "websocket" });
			expect(forwarded["sec-websocket-protocol"]).toMatch(/^loopback\.v1/);
			expect(forwarded).not.toHaveProperty("cookie");
			expect(forwarded).not.toHaveProperty("authorization");
		}
	});
});

describe("an inbox, through the client", () => {
	/**
	 * A WebSocket class for the client that opens its socket through an edge's own `fetch`, as a
	 * browser's would reach the edge's `/api/v1/events`.
	 */
	const socketsThrough = (edge: Edge) =>
		class EdgeSocket extends EventTarget {
			static readonly OPEN = 1;
			readyState = 0;
			#socket: WebSocket | null = null;

			constructor(url: string, protocols: string[]) {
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

	/** An ask kept in the workspace's store, as one asked before people had stores of their own. */
	const insertOldAsk = async (workspace: string) => {
		const id = crypto.randomUUID();
		const at = new Date(Date.now() - 60_000).toISOString();
		const prompt = { question: "Keep the old cache?", options: [], multiple: false };
		await runInDurableObject(exports.Space.getByName(workspace), (_object, state) => {
			state.storage.sql.exec(
				`INSERT INTO asks (id, kind, key, status, prompt, created_at, updated_at, revision, state,
					sort_at)
				 VALUES (?, 'question', ?, 'awaiting_human', ?, ?, ?, ?, 0, ?)`,
				id,
				crypto.randomUUID(),
				JSON.stringify(prompt),
				at,
				at,
				Read.REVISION,
				Date.parse(at),
			);
		});
		return id;
	};

	it("shows an ask from before people had stores in a person's inbox, at once and live", async () => {
		const { edge, token } = await jwtDeployment();
		const workspace = crypto.randomUUID();
		const ada = await token({ workspace }, "ada");
		const old = await insertOldAsk(workspace);
		// Her agent's, in her store: the JWT gate names her by the token's subject.
		const hers = await core().askQuestion(
			{ space: workspace, actor: { id: "ada" }, role: "member" },
			{
				question: "Ship the cache today?",
				options: [{ label: "Yes" }, { label: "No" }],
				project: "feeds",
			},
		);
		if (hers.outcome !== "started") throw new Error(`The question was ${hers.outcome}.`);

		const client = make({
			baseUrl: ORIGIN,
			token: ada,
			fetch: (input, init) =>
				fetchEdge(input instanceof Request ? input.url : String(input), init, edge),
			WebSocket: socketsThrough(edge) as unknown as typeof globalThis.WebSocket,
		});
		const states: InboxState[] = [];
		const following = Effect.runFork(
			Stream.runForEach(client.inbox, (state) => Effect.sync(() => states.push(state))),
		);
		const latest = () => states.at(-1);
		await expect.poll(() => latest()?.status, { timeout: 3_000 }).toBe("live");
		// Hers, from her store's feed, and the old one, from the workspace's: newest first.
		expect(latest()?.open.map((ask) => ask.id)).toEqual([hers.askId, old]);

		const replied = await api(`/asks/${old}/reply`, {
			...json({ outcome: "dismissed" }),
			edge,
			token: ada,
		});
		expect(replied.status).toBe(200);
		await expect
			.poll(() => latest()?.recent.map((ask) => ask.id), { timeout: 3_000 })
			.toEqual([old]);
		expect(latest()?.open.map((ask) => ask.id)).not.toContain(old);
		await Effect.runPromise(Fiber.interrupt(following));
	});
});
