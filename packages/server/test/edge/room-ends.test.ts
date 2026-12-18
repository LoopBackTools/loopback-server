// A thread's room ends as production's cores end it: a person joins it through the edge, and then
// either the thread closes or the workspace is erased. Each finishes the room, closing its socket
// with 1000, and deletes it, a facet of the person's store, which aborts any call to it still
// running. How the room's `finish` call ended is read from the edge test Worker's tail
// (vitest.config.ts, `core-tail`), as Workers Logs records it in production, where a room deleted
// in the call that finished it ended its finish as an exception, a Workers Issue on the core.
import { EVENTS_PROTOCOL, TICKET_PROTOCOL_PREFIX } from "@loopbacktools/contract";
import { describe, expect, it } from "vitest";
import { api, BASE, core, fetchEdge, question, reply } from "./helpers.ts";
import { coreTail, endedEach } from "./core-tail.ts";

/** A thread of the owner's asking `text`, in the edge's workspace, whose room the owner has joined. */
const joined = async (text: string) => {
	const askId = await question(text);
	const issued = await api(`/asks/${askId}/room?owner=owner`, { method: "POST" });
	expect(issued.status).toBe(201);
	const { ticket }: { readonly ticket: string } = await issued.json();

	const response = await fetchEdge(`${BASE}/events`, {
		headers: {
			Upgrade: "websocket",
			"Sec-WebSocket-Protocol": `${EVENTS_PROTOCOL}, ${TICKET_PROTOCOL_PREFIX}${ticket}`,
		},
	});

	const socket = response.webSocket;

	if (socket === null) {
		throw new Error(`No socket: ${String(response.status)}`);
	}

	const closed = new Promise<number>((resolve) => {
		socket.addEventListener("close", (event) => resolve(event.code));
	});

	const admitted = new Promise<void>((resolve) => {
		socket.addEventListener("message", () => resolve(), { once: true });
	});

	socket.accept();
	await admitted;
	await coreTail().fetch("http://core-tail/?clear");

	return { askId, closed };
};

/** The room's finish, and its socket's close as the client answers it, each ended as answered. */
const FINISHED = [
	[{ method: "finish", outcome: "ok", exceptions: [] }],
	[{ method: "webSocketClose", outcome: "ok", exceptions: [] }],
];

describe("a thread's room, ended", () => {
	it("ends the room's finish as answered as a reply closes the thread, the room deleted only in a later call", async () => {
		const { askId, closed } = await joined("Talk it over, then close it?");

		expect((await reply(askId, { outcome: "dismissed" })).status).toBe(200);
		expect(await closed).toBe(1000);
		expect(await endedEach(["finish", "webSocketClose"])).toEqual(FINISHED);
	});

	// The edge serves one workspace, so this erases it: the file's last test.
	it("ends the room's finish as answered as the workspace is erased, the room deleted only in the erasure's next call", async () => {
		const { closed } = await joined("Talk it over as the workspace goes?");

		await core().erase("default");

		expect(await closed).toBe(1000);
		expect(await endedEach(["finish", "webSocketClose"])).toEqual(FINISHED);
	});
});
