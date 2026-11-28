import { SqliteClient } from "@effect/sql-sqlite-do";
import { DurableObject } from "cloudflare:workers";
import { Effect, Layer, ManagedRuntime, Predicate } from "effect";
import { SqlClient } from "effect/sql";
import { EVENTS } from "../../log/events.ts";
import { log } from "../../log/index.ts";
import { CORE } from "../../log/server.ts";
import { applyChanges, docId, Ring } from "../domain/room.ts";
import { decodeClientFrame, PALETTE_SIZE } from "@loopbacktools/contract/room";
import type {
	ClientFrame,
	EditIn,
	Hello,
	SourceAt,
	Peer,
	PointerIn,
	PointerOut,
	SelectOut,
	ServerFrame,
} from "@loopbacktools/contract/room";
import { buildOf } from "./rpc.ts";

/** The room's writer, for what it logs outside Effect. */
const write = log(CORE);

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
	} catch (error) {
		write.warn(EVENTS.roomAdmitUnreadable, "A room's admit header was not JSON", {}, error);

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

/** A stored document: its revision and its working source. */
interface Stored {
	readonly rev: number;
	readonly source: string;
}

/** The version and block a ring's document name holds: `v<version>.b<block>`. */
const DOC_ID = /^v(\d+)\.b(\d+)$/;

const atOf = (doc: string, rev: number): SourceAt | undefined => {
	const match = DOC_ID.exec(doc);

	return match === null ? undefined : { version: Number(match[1]), block: Number(match[2]), rev };
};

export class Room extends DurableObject {
	readonly #build: string | undefined;

	/** The recent updates, in memory only: the rows are the truth, and a room that wakes has none. */
	#ring = new Ring();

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
		} catch (error) {
			// A socket that can't be told is closed on its own; the room carries on.
			write.warn(EVENTS.roomTellFailed, "A room couldn't tell a new socket who is in it", {}, error);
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
				case "hello":
					this.#catchUp(socket, frame);
					break;
				case "edit":
					this.#edit(socket, attached, frame);
					break;
				default:
					break;
			}
		} catch (error) {
			// A frame that fails is its sender's alone: the room and its other sockets carry on.
			write.error(EVENTS.roomFrameFailed, "A room couldn't handle a client's frame", {}, error);
		}
	}

	override webSocketClose(socket: WebSocket, code: number, reason: string): void {
		try {
			try {
				socket.close(code === 1005 || code === 1006 ? 1000 : code, reason);
			} catch (error) {
				// Already closed.
				write.warn(EVENTS.roomTellFailed, "A room couldn't close a socket that left", {}, error);
			}

			this.#tell(this.#peers(socket), socket);
		} catch (error) {
			// Telling the others fails for each socket alone, and never keeps this one open.
			write.warn(EVENTS.roomTellFailed, "A room couldn't tell the others who left", {}, error);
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
		} catch (error) {
			// A socket that can't be sent to is closing: its close handler tells the others.
			write.warn(EVENTS.roomSendFailed, "A room couldn't send a frame to a socket", {}, error);
		}
	}

	/** Seeds each document at revision 0 where the room holds none, and leaves the others as they are. */
	open(docs: ReadonlyArray<{ readonly version: number; readonly block: number; readonly source: string }>): void {
		for (const each of docs) {
			this.ctx.storage.sql.exec(
				"INSERT OR IGNORE INTO documents (doc, version, block, rev, source) VALUES (?, ?, ?, 0, ?)",
				docId(each),
				each.version,
				each.block,
				each.source,
			);
		}
	}

	/**
	 * Starts a new round: every other version's documents go, these are seeded at revision 0, and
	 * every socket is sent each one's source.
	 */
	reset(version: number, docs: ReadonlyArray<{ readonly block: number; readonly source: string }>): void {
		const { sql } = this.ctx.storage;

		sql.exec("DELETE FROM documents");
		this.#ring = new Ring();

		for (const each of docs) {
			sql.exec(
				"INSERT INTO documents (doc, version, block, rev, source) VALUES (?, ?, ?, 0, ?)",
				docId({ version, block: each.block }),
				version,
				each.block,
				each.source,
			);
		}

		for (const socket of this.#present()) {
			for (const each of docs) {
				this.#send(socket, {
					v: 1,
					t: "source",
					at: { version, block: each.block, rev: 0 },
					source: each.source,
				});
			}
		}
	}

	/** The stored document of a version and block, or none the room holds. */
	#stored(key: SourceAt): Stored | undefined {
		const [found] = this.ctx.storage.sql
			.exec("SELECT rev, source FROM documents WHERE doc = ?", docId(key))
			.toArray();

		if (found === undefined || !Predicate.isNumber(found.rev) || !Predicate.isString(found.source)) {
			return undefined;
		}

		return { rev: found.rev, source: found.source };
	}

	/** Brings a client up to the revision of each document it names: nothing, the updates it missed, or the source. */
	#catchUp(socket: WebSocket, hello: Hello): void {
		for (const { at } of hello.docs) {
			const held = this.#stored(at);

			if (held === undefined) {
				this.#send(socket, { v: 1, t: "refused", at, reason: "stale" });
				continue;
			}

			if (at.rev === held.rev) {
				continue;
			}

			const missed = at.rev < held.rev ? this.#ring.since(docId(at), at.rev) : undefined;

			if (missed === undefined) {
				this.#send(socket, { v: 1, t: "source", at: { ...at, rev: held.rev }, source: held.source });
				continue;
			}

			for (const update of missed) {
				const there = atOf(update.doc, update.rev);

				if (there !== undefined) {
					this.#send(socket, {
						v: 1,
						t: "edited",
						at: there,
						changes: update.changes,
						says: update.says,
						by: update.by,
						client: update.client,
					});
				}
			}
		}
	}

	/**
	 * Orders an edit: only one made on the stored revision is applied, as `@codemirror/collab`'s
	 * authority does; a client behind rebases on the `edited` frames it hears and sends it again.
	 * Everything below is synchronous, so no other edit comes between the check and the write.
	 */
	#edit(socket: WebSocket, attached: Attached, frame: EditIn): void {
		const { at } = frame;

		if (!attached.canEdit) {
			this.#send(socket, { v: 1, t: "refused", at, reason: "cannot-edit" });

			return;
		}

		const held = this.#stored(at);

		if (held === undefined) {
			this.#send(socket, { v: 1, t: "refused", at, reason: "stale" });

			return;
		}

		if (at.rev !== held.rev) {
			this.#send(socket, { v: 1, t: "refused", at, reason: "behind", rev: held.rev });

			return;
		}

		const applied = applyChanges(held.source, frame.changes);

		if (!applied.ok) {
			this.#send(socket, { v: 1, t: "refused", at, reason: applied.reason });

			return;
		}

		const rev = held.rev + 1;

		this.ctx.storage.sql.exec(
			"UPDATE documents SET rev = ?, source = ? WHERE doc = ?",
			rev,
			applied.source,
			docId(at),
		);
		this.#ring.push({
			doc: docId(at),
			rev,
			changes: frame.changes,
			says: frame.says,
			by: attached.id,
			client: attached.client,
		});

		for (const each of this.#present()) {
			this.#send(each, {
				v: 1,
				t: "edited",
				at: { ...at, rev },
				changes: frame.changes,
				says: frame.says,
				by: attached.id,
				client: attached.client,
			});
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
