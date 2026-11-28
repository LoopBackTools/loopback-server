import { SqliteClient } from "@effect/sql-sqlite-do";
import { DurableObject } from "cloudflare:workers";
import { Effect, Layer, ManagedRuntime, Predicate } from "effect";
import { SqlClient } from "effect/sql";
import { decodeClientFrame, PALETTE_SIZE } from "../domain/room-frames.ts";
import type {
	ClientFrame,
	Peer,
	PointerIn,
	PointerOut,
	SelectOut,
	ServerFrame,
} from "../domain/room-frames.ts";
import { buildOf } from "./rpc.ts";

/**
 * A live presence room: who is in it, and where their pointers and selections are, relayed to
 * everyone else as it comes. It will be a facet of a person's store; presence is never stored. Every
 * peer is read from the sockets it holds (`peers`), so a room that wakes from hibernation knows who
 * is in it without a word kept anywhere.
 */

/** The header the room's trusted caller sets, on a request it builds itself, to say who it admits. */
export const ADMIT_HEADER = "x-loopback-room-admit";

/** The close code of a socket whose holder's access to the room changed: it reconnects and is admitted anew. */
export const ACCESS_CHANGED = 4001;

/** Who the room's caller admits: a person, and whether they may edit. */
export interface AdmitPeer {
	readonly id: string;
	readonly name: string;
	readonly kind: "person";
	readonly canEdit: boolean;
	readonly epoch: number;
}

/** What a socket keeps through hibernation: who it is for, which of their clients it is, and its tone. */
interface Attached extends AdmitPeer {
	readonly client: string;
	readonly tone: number;
	readonly build: string | undefined;
}

const isAdmit = (value: unknown): value is AdmitPeer =>
	Predicate.isObject(value) &&
	"id" in value &&
	Predicate.isString(value.id) &&
	"name" in value &&
	Predicate.isString(value.name) &&
	"kind" in value &&
	value.kind === "person" &&
	"canEdit" in value &&
	Predicate.isBoolean(value.canEdit) &&
	"epoch" in value &&
	Predicate.isNumber(value.epoch);

const admitOf = (request: Request): AdmitPeer | undefined => {
	const header = request.headers.get(ADMIT_HEADER);

	if (header === null) {
		return undefined;
	}

	try {
		const parsed: unknown = JSON.parse(header);

		return isAdmit(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
};

const attachedOf = (socket: WebSocket): Attached | undefined => {
	// SAFETY: a room's socket keeps what `fetch` serialized, an `Attached`, or null for none.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- read as written by this code: decoding it would refuse nothing a room writes
	const attached = socket.deserializeAttachment() as Attached | null;

	return attached ?? undefined;
};

type Writable<T> = { -readonly [K in keyof T]: T[K] };

/** The pointer a peer sent, as another hears it: built from the named fields alone. */
const pointerOut = (frame: PointerIn, by: string, client: string): PointerOut => {
	if ("gone" in frame) {
		return { v: 1, t: "pointer", at: frame.at, gone: true, by, client };
	}

	const out: Writable<Extract<PointerOut, { readonly dragging?: boolean }>> = {
		v: 1,
		t: "pointer",
		at: frame.at,
		by,
		client,
	};

	if (frame.x !== undefined) {
		out.x = frame.x;
	}

	if (frame.y !== undefined) {
		out.y = frame.y;
	}

	if (frame.over !== undefined) {
		out.over = frame.over;
	}

	if (frame.dragging !== undefined) {
		out.dragging = frame.dragging;
	}

	if (frame.saying !== undefined) {
		out.saying = frame.saying;
	}

	return out;
};

const selectOut = (
	frame: Extract<ClientFrame, { readonly t: "select" }>,
	by: string,
	client: string,
): SelectOut => {
	const out: Writable<SelectOut> = {
		v: 1,
		t: "select",
		at: frame.at,
		targets: frame.targets,
		by,
		client,
	};

	if (frame.caret !== undefined) {
		out.caret = frame.caret;
	}

	return out;
};

export class Room extends DurableObject {
	readonly #build: string | undefined;

	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the env a deployment's stores take as unknown: a narrower type would refuse a subclass that passes it on
	constructor(ctx: DurableObjectState, env: unknown) {
		// SAFETY: the env is the one the platform hands this class, kept as it came and read only by `buildOf`.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- DurableObject types its env as the deployment's Cloudflare.Env, which this class never reads whole
		super(ctx, env as never);
		this.#build = buildOf(env);
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));

		const runtime = ManagedRuntime.make(
			SqliteClient.layer({ storage: ctx.storage }).pipe(Layer.orDie),
		);

		// Only what is saved is stored: a source and its agents. Presence never is.
		void ctx.blockConcurrencyWhile(() =>
			runtime.runPromise(
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					yield* sql`CREATE TABLE IF NOT EXISTS documents (doc TEXT PRIMARY KEY, version INTEGER, block INTEGER, rev INTEGER, source TEXT)`;
					yield* sql`CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, name TEXT)`;
				}),
			),
		);
	}

	override async fetch(request: Request): Promise<Response> {
		const admit = admitOf(request);

		if (admit === undefined) {
			return new Response("Forbidden", { status: 403 });
		}

		if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
			return new Response("Expected a WebSocket upgrade", { status: 426 });
		}

		const pair = new WebSocketPair();
		const [client, server] = [pair[0], pair[1]];

		const attachment: Attached = {
			...admit,
			client: crypto.randomUUID(),
			tone: this.#toneFor(admit.id),
			build: this.#build,
		};

		this.ctx.acceptWebSocket(server, [`peer:${admit.id}`]);
		server.serializeAttachment(attachment);

		try {
			this.#send(server, {
				v: 1,
				t: "admitted",
				client: attachment.client,
				you: attachment.id,
				peers: this.#peers(),
			});
			this.#tell(this.#peers(), server);
		} catch {
			// A socket that can't be told is closed on its own; the room carries on.
		}

		return new Response(null, { status: 101, webSocket: client });
	}

	override webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
		try {
			const attached = attachedOf(socket);

			if (attached === undefined) {
				return;
			}

			const frame = decodeClientFrame(Predicate.isString(message) ? message : "");

			switch (frame.t) {
				case "invalid":
					this.#send(socket, { v: 1, t: "refused", reason: "invalid" });
					break;
				case "pointer":
					this.#relay(socket, pointerOut(frame, attached.id, attached.client));
					break;
				case "select":
					this.#relay(socket, selectOut(frame, attached.id, attached.client));
					break;
				default:
					break;
			}
		} catch {
			// A frame that fails is its sender's alone: the room and its other sockets carry on.
		}
	}

	override webSocketClose(socket: WebSocket, code: number, reason: string): void {
		try {
			try {
				socket.close(code === 1005 || code === 1006 ? 1000 : code, reason);
			} catch {
				// Already closed.
			}

			this.#tell(this.#peers(socket), socket);
		} catch {
			// Telling the others fails for each socket alone, and never keeps this one open.
		}
	}

	override webSocketError(socket: WebSocket): void {
		this.webSocketClose(socket, 1011, "error");
	}

	/** The sockets that are in the room: all but `leaving`, which a close handler still finds. */
	#present(leaving?: WebSocket): Array<WebSocket> {
		return this.ctx.getWebSockets().filter((each) => each !== leaving && each.readyState === 1);
	}

	/** Who is in the room, one `Peer` for each person, with a client for each socket they hold. */
	#peers(leaving?: WebSocket): Array<Peer> {
		const byId = new Map<string, { peer: Omit<Peer, "clients">; clients: Array<string> }>();

		for (const socket of this.#present(leaving)) {
			const attached = attachedOf(socket);

			if (attached === undefined) {
				continue;
			}

			const held = byId.get(attached.id);

			if (held === undefined) {
				byId.set(attached.id, {
					peer: {
						id: attached.id,
						name: attached.name,
						kind: attached.kind,
						tone: attached.tone,
						canEdit: attached.canEdit,
					},
					clients: [attached.client],
				});
			} else {
				held.clients.push(attached.client);
			}
		}

		// The platform lists sockets in no order a room can rely on, so peers go by tone, which no two
		// hold, and a person's clients by id: every socket hears the same list.
		return [...byId.values()]
			.map(({ peer, clients }) => ({ ...peer, clients: clients.toSorted() }))
			.toSorted((x, y) => x.tone - y.tone || x.id.localeCompare(y.id));
	}

	/** A person's tone: the one they hold already, else the lowest no one present holds, else 0. */
	#toneFor(id: string): number {
		const held = this.#peers();
		const own = held.find((peer) => peer.id === id);

		if (own !== undefined) {
			return own.tone;
		}

		const taken = new Set(held.map((peer) => peer.tone));

		for (let slot = 0; slot < PALETTE_SIZE; slot += 1) {
			if (!taken.has(slot)) {
				return slot;
			}
		}

		return 0;
	}

	#send(socket: WebSocket, frame: ServerFrame): void {
		try {
			socket.send(JSON.stringify(frame));
		} catch {
			// A socket that can't be sent to is closing: its close handler tells the others.
		}
	}

	/** Tells everyone present, but `except`, who is in the room. */
	#tell(peers: ReadonlyArray<Peer>, except: WebSocket): void {
		for (const socket of this.#present(except)) {
			this.#send(socket, { v: 1, t: "peers", peers });
		}
	}

	/** Sends a frame at once to every socket in the room but the one it came from. */
	#relay(from: WebSocket, frame: ServerFrame): void {
		for (const socket of this.#present(from)) {
			this.#send(socket, frame);
		}
	}
}
