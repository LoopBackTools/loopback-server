import type { ServerEvent } from "@loopbacktools/contract";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { rpcOf, unwrapTicket } from "../../src/edge/index.ts";
import {
	api,
	BASE,
	deploy,
	type Edge,
	fetchEdge,
	ownerRef,
	question,
	spaceId,
	TOKENS,
} from "./helpers.ts";

const upgrade = (protocols: string, headers: Record<string, string> = {}, edge?: Edge) =>
	fetchEdge(
		`${BASE}/events`,
		{ headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": protocols, ...headers } },
		edge,
	);

/** A ticket for the owner's space, as the edge hands one to a browser. */
const ticket = async () => {
	const response = await api("/events/tickets", { method: "POST" });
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

	it("opens for a client that sends a token as a header, onto its own space", async () => {
		const response = await upgrade("loopback.v1", { Authorization: `Bearer ${TOKENS.ada}` });
		expect(response.status).toBe(101);
		const socket = response.webSocket;
		if (socket === null) throw new Error("no socket");
		const [first] = await firstFrames(socket, 1);
		expect(first?.type).toBe("snapshot");
		socket.close();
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
			await upgrade("loopback.v1", credentials, echoing),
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
