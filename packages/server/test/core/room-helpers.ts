import { env } from "cloudflare:workers";
import type { ServerFrame } from "@loopbacktools/contract/room";
import { ADMIT_HEADER } from "../../src/core/domain/room.ts";
import type { AdmitPeer } from "../../src/core/domain/room.ts";
import type { Room } from "../../src/core/space/room.ts";

/**
 * What the room tests share: a fresh room, a socket opened as the room's parent will open one (a
 * request with the admit header and an upgrade, through the room's stub), and a socket's frames.
 */

// SAFETY: the namespace is the test project's `Room`, which its binding types only as a namespace.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the binding's type is declared apart from the class it holds
const rooms = env.ROOMS as DurableObjectNamespace<Room>;

export const stubOf = (name: string) => rooms.get(rooms.idFromName(name));

let counter = 0;
export const freshRoom = () => stubOf(`room-${(counter += 1)}-${crypto.randomUUID()}`);

/** The rate a test's sockets are admitted at unless it says another: Free's. */
export const HZ = 10;

export const admit = (id: string, canEdit = true, hz = HZ): AdmitPeer => ({
	id,
	name: id.toUpperCase(),
	kind: "person",
	canEdit,
	epoch: 1,
	hz,
	until: null,
});

export const AT = { block: 0, version: 1, rev: 0 } as const;

/** A socket's frames, and a wait for each. */
export const listen = (socket: WebSocket) => {
	const frames: Array<ServerFrame> = [];
	const waiting = new Set<() => void>();

	socket.addEventListener("message", (event) => {
		if (event.data === "pong") {
			return;
		}

		// SAFETY: the room under test sends frames of the shape it declares.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a test reads what the room under test wrote
		frames.push(JSON.parse(String(event.data)) as ServerFrame);

		for (const wake of waiting) {
			wake();
		}
	});
	socket.accept();

	const heard = (matches: (frame: ServerFrame) => boolean, waitMs = 2000) =>
		new Promise<ServerFrame>((resolve, reject) => {
			const check = () => {
				const found = frames.find(matches);

				if (found !== undefined) {
					waiting.delete(check);
					clearTimeout(timer);
					resolve(found);
				}
			};

			const timer = setTimeout(() => {
				waiting.delete(check);
				reject(new Error(`No such frame came: ${JSON.stringify(frames)}`));
			}, waitMs);

			waiting.add(check);
			check();
		});

	/** Matches a frame that arrived after `frame`, which the socket heard before. */
	const heardAfter = (frame: ServerFrame) => {
		const index = frames.indexOf(frame);

		return (candidate: ServerFrame) => frames.indexOf(candidate) > index;
	};

	return { frames, heard, heardAfter, socket };
};

/**
 * The block no test seeds: a hello for it is answered `stale`, which marks the end of the answers
 * before it.
 */
export const SENTINEL = 999;

/**
 * Waits until the room has handled everything this socket sent before. A room handles a socket's
 * frames in order, so the answer to a hello for a document it doesn't hold comes after theirs. (A
 * ping's pong doesn't: the platform answers it apart from the room's handler.)
 */
export const settled = async (socket: {
	readonly socket: WebSocket;
	readonly heard: ReturnType<typeof listen>["heard"];
}) => {
	socket.socket.send(
		JSON.stringify({ v: 1, t: "hello", docs: [{ at: { version: 1, block: SENTINEL, rev: 0 } }] }),
	);
	await socket.heard((frame) => frame.t === "refused" && frame.at?.block === SENTINEL);
};

export const open = async (room: ReturnType<typeof freshRoom>, who: AdmitPeer) => {
	const response = await room.fetch("https://room/", {
		headers: { Upgrade: "websocket", [ADMIT_HEADER]: JSON.stringify(who) },
	});

	const { webSocket } = response;

	if (webSocket === null) {
		throw new Error(`Not upgraded: ${response.status}`);
	}

	const opened = listen(webSocket);
	const admitted = await opened.heard((frame) => frame.t === "admitted");

	if (admitted.t !== "admitted") {
		throw new Error("unreachable");
	}

	return { ...opened, admitted };
};
