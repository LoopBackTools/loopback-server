import { env } from "cloudflare:workers";
import type { ServerFrame } from "../../src/core/domain/room-frames.ts";
import { ADMIT_HEADER } from "../../src/core/space/room.ts";
import type { AdmitPeer, Room } from "../../src/core/space/room.ts";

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

export const admit = (id: string, canEdit = true): AdmitPeer => ({
	id,
	name: id.toUpperCase(),
	kind: "person",
	canEdit,
	epoch: 1,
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

	const heard = (matches: (frame: ServerFrame) => boolean) =>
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
			}, 2000);

			waiting.add(check);
			check();
		});

	/** Waits until all the room had sent this socket has come: it answers a ping after what it sent. */
	const caughtUp = () =>
		new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("No pong came.")), 5000);

			const onMessage = (event: MessageEvent) => {
				if (event.data === "pong") {
					clearTimeout(timer);
					socket.removeEventListener("message", onMessage);
					resolve();
				}
			};

			socket.addEventListener("message", onMessage);
			socket.send("ping");
		});

	return { frames, heard, caughtUp, socket };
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
