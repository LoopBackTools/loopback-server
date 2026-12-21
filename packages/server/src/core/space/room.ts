import {
	EVENTS_PROTOCOL,
	RECONNECT_ONTO_NEW_CODE,
	SOCKET_ENDED_CODE,
} from "@loopbacktools/contract";
import { DurableObject } from "cloudflare:workers";
import { Predicate } from "effect";
import { decodeClientFrame, PALETTE_SIZE } from "@loopbacktools/contract/room";
import type {
	Change,
	ClientFrame,
	EditIn,
	Hello,
	Edited,
	SourceAt,
	Peer,
	PointerIn,
	PointerOut,
	SelectOut,
	ServerFrame,
} from "@loopbacktools/contract/room";
import { EVENTS } from "../../log/events.ts";
import { log } from "../../log/index.ts";
import { CORE } from "../../log/server.ts";
import { hasEnded, SOCKET_ENDED } from "../domain/ends.ts";
import type { SocketEnd } from "../domain/ends.ts";
import {
	ADMIT_HEADER,
	applyChanges,
	counted,
	docId,
	flooded,
	fullBucket,
	RING_SIZE,
	takeToken,
} from "../domain/room.ts";
import type { AdmitPeer, Bucket, Window } from "../domain/room.ts";
import { buildOf } from "../../restart.ts";

/** The room's writer, for what it logs outside Effect. */
const write = log(CORE);

/**
 * A live presence room: who is in it, and where their pointers and selections are, relayed to
 * everyone else as it comes. Each is a facet of its thread's owner's store, which alone reaches it
 * (`rooms.ts`); presence is never stored. Every peer is read from the sockets it holds (`peers`),
 * so a room that wakes from hibernation knows who is in it without a word kept anywhere.
 */

/**
 * The close code of a socket whose holder's access to the room changed: it reconnects and is
 * admitted anew.
 */
export const ACCESS_CHANGED = 4001;

/**
 * The close code of a socket whose pointers, selections and hellos in one second came to more than
 * `FLOOD_FACTOR` times its rate: a policy violation. It reconnects as from any other close.
 */
export const TOO_MANY_FRAMES = 1008;

/**
 * Where a room reads the time a socket's frame is counted at (`Room[roomNowHook]`): the platform's
 * clock, unless a subclass holds it, as the edge's tests hold one socket's, so that the second its
 * window counts never runs out on a busy machine while the test still sends into it.
 */
export const roomNowHook: unique symbol = Symbol("Room.now");

/**
 * A socket's presence budgets: a bucket for each of pointers and selections, and the window its
 * flood is counted in. Kept in the room's memory alone, never stored: a room that wakes from
 * hibernation starts each socket's afresh.
 */
interface Rate {
	pointer: Bucket;
	select: Bucket;
	window: Window | undefined;
}

/**
 * What a socket keeps through hibernation: who it is for, when it ends, which of their clients it
 * is, and its tone.
 */
interface Attached extends Omit<AdmitPeer, "until"> {
	/** Absent from a socket kept in an earlier shape (`#older`). */
	readonly until?: SocketEnd;
	readonly client: string;
	readonly tone: number;
	readonly build: string | undefined;
	/**
	 * Set as the room closes the socket (`Room.#close`): a frame that reaches the room after, as
	 * from a client that never answers the close, is heard no more. Kept with the attachment, so it
	 * holds through hibernation.
	 */
	readonly closed?: true;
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
	Predicate.isNumber(value.epoch) &&
	"hz" in value &&
	Predicate.isNumber(value.hz) &&
	Number.isFinite(value.hz) &&
	value.hz > 0 &&
	"until" in value &&
	(value.until === null || Predicate.isNumber(value.until));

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

const isChange = (value: unknown): value is Change =>
	Predicate.isObject(value) &&
	"from" in value &&
	Predicate.isNumber(value.from) &&
	"to" in value &&
	Predicate.isNumber(value.to) &&
	"insert" in value &&
	Predicate.isString(value.insert);

/** The changes of a stored update, or none when the row holds something else or isn't JSON. */
const changesOf = (text: string): ReadonlyArray<Change> | undefined => {
	try {
		const parsed: unknown = JSON.parse(text);

		return Array.isArray(parsed) && parsed.every(isChange) ? parsed : undefined;
	} catch {
		return undefined;
	}
};

/**
 * Says a room found a row it stored that it can't read, in `table`: the row is left out of what the
 * room reads, as it never was one.
 */
const unreadable = (table: "documents" | "updates" | "agents"): void => {
	write.warn(EVENTS.roomRowUnreadable, "A room couldn't read a row it stored", {
		"loopback.room.table": table,
	});
};

/**
 * A person's or an agent's place in a list of peers: by tone, then by id, which no two hold.
 * Several hold one tone once more are in the room than the palette has slots (`PALETTE_SIZE`).
 */
const byTone = (x: Peer, y: Peer) => x.tone - y.tone || x.id.localeCompare(y.id);

export class Room extends DurableObject {
	readonly #build: string | undefined;
	/** Each socket's presence budgets, as it sends its pointers and selections. */
	readonly #rates = new WeakMap<WebSocket, Rate>();
	/** Whether the room has closed a socket since it last told those in it who is (`#tellWhoLeft`). */
	#closedOne = false;

	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the env a deployment's stores take as unknown: a narrower type would refuse a subclass that passes it on
	constructor(ctx: DurableObjectState, env: unknown) {
		// SAFETY: the env is the one the platform hands this class, kept as it came and read only by
		// `buildOf`.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- DurableObject types its env as the deployment's Cloudflare.Env, which this class never reads whole
		super(ctx, env as never);
		this.#build = buildOf(env);
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));

		// Only what is saved is stored: sources, their recent updates, the rounds frozen and the agents
		// waiting. Presence never is.
		const { sql } = ctx.storage;
		sql.exec(
			"CREATE TABLE IF NOT EXISTS documents (doc TEXT PRIMARY KEY, version INTEGER, block INTEGER, rev INTEGER, source TEXT)",
		);
		sql.exec("CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, name TEXT, tone INTEGER)");
		sql.exec(
			"CREATE TABLE IF NOT EXISTS updates (doc TEXT, rev INTEGER, by TEXT, client TEXT, says TEXT, changes TEXT, PRIMARY KEY (doc, rev))",
		);
		sql.exec("CREATE TABLE IF NOT EXISTS frozen (version INTEGER PRIMARY KEY)");
	}

	/**
	 * The time `socket`'s frame is counted at, and its end read against (`SocketEnd`): the platform's
	 * clock, unless a subclass holds it.
	 */
	protected [roomNowHook](_socket: { readonly client: string }): number {
		return Date.now();
	}

	/**
	 * Admits a socket its parent store hands over, for whom the store's admit header names. The
	 * socket is the event socket a client opened with a room's pass, so it answers with that socket's
	 * subprotocol, `EVENTS_PROTOCOL`, when the upgrade offers it, as a browser that offers one needs
	 * the answer to name it.
	 */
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
			id: admit.id,
			name: admit.name,
			kind: admit.kind,
			canEdit: admit.canEdit,
			epoch: admit.epoch,
			hz: admit.hz,
			until: admit.until,
			client: crypto.randomUUID(),
			tone: this.#toneFor(admit.id),
			build: this.#build,
		};

		this.ctx.acceptWebSocket(server);
		server.serializeAttachment(attachment);

		try {
			this.#send(server, {
				v: 1,
				t: "admitted",
				client: attachment.client,
				you: attachment.id,
				peers: this.#peers(),
				hz: attachment.hz,
			});
			this.#tell(this.#peers(), server);
		} catch (error) {
			// A socket that can't be told is closed on its own; the room carries on.
			write.warn(
				EVENTS.roomTellFailed,
				"A room couldn't tell a new socket who is in it",
				{},
				error,
			);
		}

		const offered = (request.headers.get("Sec-WebSocket-Protocol") ?? "")
			.split(",")
			.map((protocol) => protocol.trim());

		return new Response(
			null,
			offered.includes(EVENTS_PROTOCOL)
				? { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": EVENTS_PROTOCOL } }
				: { status: 101, webSocket: client },
		);
	}

	override webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
		try {
			const attached = this.#standing(socket);

			if (attached === undefined) {
				return;
			}

			const frame = decodeClientFrame(Predicate.isString(message) ? message : "");

			switch (frame.t) {
				case "invalid":
					this.#send(socket, { v: 1, t: "refused", reason: "invalid" });
					break;
				case "pointer":
					if (this.#withinRate(socket, attached, "gone" in frame ? "gone" : "pointer")) {
						this.#relay(socket, pointerOut(frame, attached.id, attached.client));
					}

					break;
				case "select":
					if (this.#withinRate(socket, attached, "select")) {
						this.#relay(socket, selectOut(frame, attached.id, attached.client));
					}

					break;
				case "hello":
					if (this.#withinRate(socket, attached, "hello")) {
						this.#catchUp(socket, frame);
					}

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
		} finally {
			this.#tellWhoLeft();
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

	/**
	 * Closes a socket the room ends, marked closed first (`Attached.closed`), so whatever its client
	 * sends after, as one that never answers the close with what it still may do, is heard no more. A
	 * socket the room closed already is left as it is. The others are still to be told who is left,
	 * so whatever may close a socket ends by telling them (`#tell`, `#tellWhoLeft`), but the room's own
	 * end, which leaves no one.
	 */
	#close(socket: WebSocket, code: number, reason: string): void {
		const attached = attachedOf(socket);

		if (attached?.closed === true) {
			return;
		}

		if (attached !== undefined) {
			const closed: Attached = { ...attached, closed: true };
			socket.serializeAttachment(closed);
		}

		this.#closedOne = true;
		socket.close(code, reason);
	}

	/**
	 * Tells everyone in the room who is left, where it has closed a socket since they were last told:
	 * the platform says that a socket has closed only as its client answers the close, and one that
	 * never answers would stay among those the others see.
	 */
	#tellWhoLeft(): void {
		if (!this.#closedOne) {
			return;
		}

		try {
			this.#tell(this.#peers());
		} catch (error) {
			write.warn(EVENTS.roomTellFailed, "A room couldn't tell the others who left", {}, error);
		}
	}

	/**
	 * Whether a socket's pointer, selection or hello is heard. Each is counted in the socket's
	 * window, and a socket whose window holds more than `FLOOD_FACTOR` times its rate is closed with
	 * 1008; a pointer or a selection within it is relayed if its kind's bucket holds a token, and
	 * else dropped. A pointer that has gone takes no token, and is relayed whenever its socket isn't
	 * flooding: dropped, it would leave the others drawing a pointer no one holds. Nor does a hello,
	 * which is answered whenever its socket isn't flooding: a client says one as it is admitted, and
	 * a canvas may say another to catch up, but each hello ahead of the room draws a whole source, so
	 * a socket that says many floods. Edits are neither counted nor dropped: a canvas that reconnects
	 * sends every edit it holds back to back, and an edit dropped would stall the order the room
	 * keeps.
	 */
	#withinRate(
		socket: WebSocket,
		attached: Attached,
		kind: "pointer" | "select" | "gone" | "hello",
	): boolean {
		const now = this[roomNowHook](attached);
		const { hz } = attached;

		const rate = this.#rates.get(socket) ?? {
			pointer: fullBucket(hz, now),
			select: fullBucket(hz, now),
			window: undefined,
		};

		this.#rates.set(socket, rate);
		rate.window = counted(rate.window, now);

		if (flooded(rate.window, hz)) {
			this.#close(socket, TOO_MANY_FRAMES, "This socket sent too many frames.");

			return false;
		}

		if (kind === "gone" || kind === "hello") {
			return true;
		}

		const took = takeToken(rate[kind], hz, now);
		rate[kind] = took.bucket;

		return took.taken;
	}

	/**
	 * Whether a socket was accepted by code from before this room's: it reconnects onto this code.
	 */
	#older(attached: Attached): boolean {
		return (
			attached.until === undefined ||
			(this.#build !== undefined &&
				attached.build !== undefined &&
				Date.parse(this.#build) > Date.parse(attached.build))
		);
	}

	/**
	 * What a socket keeps, if the room may hear it and tell it things now: none once the room has
	 * closed it, as its holder may no longer do what it was admitted for. One that code from before
	 * this room's accepted is closed instead, as it is found, and reconnects onto this code; so is
	 * one that has ended (`SocketEnd`), with `SOCKET_ENDED_CODE`. Everything a socket sends the room,
	 * and everything the room sends it, asks this first.
	 */
	#standing(socket: WebSocket): Attached | undefined {
		const attached = attachedOf(socket);

		if (attached === undefined || attached.closed === true) {
			return undefined;
		}

		const older = this.#older(attached);

		if (!older && !hasEnded(attached.until ?? null, this[roomNowHook](attached))) {
			return attached;
		}

		try {
			if (older) {
				this.#close(socket, RECONNECT_ONTO_NEW_CODE, "Loopback was updated.");
			} else {
				this.#close(socket, SOCKET_ENDED_CODE, SOCKET_ENDED);
			}
		} catch (error) {
			// It is marked closed all the same, so it is neither heard nor told anything more.
			write.warn(EVENTS.roomTellFailed, "A room couldn't close a socket that ended", {}, error);
		}

		return undefined;
	}

	/** The sockets that are in the room: all but `leaving`, which a close handler still finds. */
	#present(leaving?: WebSocket): Array<WebSocket> {
		return this.ctx
			.getWebSockets()
			.filter(
				(each) => each !== leaving && each.readyState === 1 && this.#standing(each) !== undefined,
			);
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

		const people = [...byId.values()].map(({ peer, clients }) => ({
			...peer,
			clients: clients.toSorted(),
		}));

		const agents = this.ctx.storage.sql
			.exec("SELECT id, name, tone FROM agents")
			.toArray()
			.flatMap((row): Array<Peer> => {
				if (
					!Predicate.isString(row.id) ||
					!Predicate.isString(row.name) ||
					!Predicate.isNumber(row.tone)
				) {
					unreadable("agents");

					return [];
				}

				return [
					{
						id: row.id,
						name: row.name,
						kind: "agent",
						tone: row.tone,
						canEdit: false,
						clients: [],
					},
				];
			});

		// The platform lists sockets in no order a room can rely on, so peers go by tone and then id,
		// which no two hold, and a person's clients by id: every socket hears the same list.
		return [...people, ...agents].toSorted(byTone);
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

	/**
	 * Seeds each document at revision 0 where the room holds none, and leaves the others as they are.
	 */
	open(
		docs: ReadonlyArray<{
			readonly version: number;
			readonly block: number;
			readonly source: string;
		}>,
	): void {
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
	 * every socket is sent each one's source. A socket whose send fails is closing, and catches up
	 * from the room with its next hello, as any client does that connects.
	 */
	reset(
		version: number,
		docs: ReadonlyArray<{ readonly block: number; readonly source: string }>,
	): void {
		const { sql } = this.ctx.storage;

		sql.exec("DELETE FROM documents");
		sql.exec("DELETE FROM updates");
		sql.exec("DELETE FROM frozen");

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

		this.#tellWhoLeft();
	}

	/** The stored document of a version and block, or none the room holds. */
	#stored(key: SourceAt): Stored | undefined {
		const [found] = this.ctx.storage.sql
			.exec("SELECT rev, source FROM documents WHERE doc = ?", docId(key))
			.toArray();

		if (found === undefined) {
			return undefined;
		}

		if (!Predicate.isNumber(found.rev) || !Predicate.isString(found.source)) {
			unreadable("documents");

			return undefined;
		}

		return { rev: found.rev, source: found.source };
	}

	/**
	 * Brings a client up to the revision of each document it names: nothing, the updates it missed,
	 * marked past, or the source. Each document is answered once, as the first time the hello names it says, so a
	 * hello naming one many times costs no more than naming it once.
	 */
	#catchUp(socket: WebSocket, hello: Hello): void {
		const answered = new Set<string>();

		for (const { at } of hello.docs) {
			if (answered.has(docId(at))) {
				continue;
			}

			answered.add(docId(at));
			const held = this.#stored(at);

			if (held === undefined) {
				this.#send(socket, { v: 1, t: "refused", at, reason: "stale" });
				continue;
			}

			if (at.rev === held.rev) {
				continue;
			}

			const missed = at.rev < held.rev ? this.#since(at) : undefined;

			if (missed === undefined) {
				this.#send(socket, {
					v: 1,
					t: "source",
					at: { ...at, rev: held.rev },
					source: held.source,
				});
				continue;
			}

			for (const update of missed) {
				this.#send(socket, { v: 1, t: "edited", ...update, past: true });
			}
		}
	}

	/**
	 * The updates to a document after `at.rev`, in order, from the log, or none when the log no
	 * longer holds the update after it and the client has to take the whole source.
	 */
	#since(at: SourceAt): Array<Omit<Edited, "v" | "t">> | undefined {
		const rows = this.ctx.storage.sql
			.exec(
				"SELECT rev, by, client, says, changes FROM updates WHERE doc = ? AND rev > ? ORDER BY rev",
				docId(at),
				at.rev,
			)
			.toArray();

		const out: Array<Omit<Edited, "v" | "t">> = [];

		for (const row of rows) {
			const changes = Predicate.isString(row.changes) ? changesOf(row.changes) : undefined;

			if (
				!Predicate.isNumber(row.rev) ||
				!Predicate.isString(row.by) ||
				!Predicate.isString(row.client) ||
				!Predicate.isString(row.says) ||
				changes === undefined
			) {
				unreadable("updates");

				return undefined;
			}

			out.push({
				at: { ...at, rev: row.rev },
				changes,
				says: row.says,
				by: row.by,
				client: row.client,
			});
		}

		const [first] = out;

		return first === undefined || first.at.rev > at.rev + 1 ? undefined : out;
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

		if (held === undefined || this.#isFrozen(at.version)) {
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

		// The row and its update go together, and the log keeps the last RING_SIZE of the document.
		this.ctx.storage.transactionSync(() => {
			const { sql } = this.ctx.storage;

			sql.exec(
				"UPDATE documents SET rev = ?, source = ? WHERE doc = ?",
				rev,
				applied.source,
				docId(at),
			);
			sql.exec(
				"INSERT INTO updates (doc, rev, by, client, says, changes) VALUES (?, ?, ?, ?, ?, ?)",
				docId(at),
				rev,
				attached.id,
				attached.client,
				frame.says,
				JSON.stringify(frame.changes),
			);
			sql.exec("DELETE FROM updates WHERE doc = ? AND rev <= ?", docId(at), rev - RING_SIZE);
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

	#isFrozen(version: number): boolean {
		return (
			this.ctx.storage.sql.exec("SELECT 1 FROM frozen WHERE version = ?", version).toArray()
				.length > 0
		);
	}

	/**
	 * Once a verdict is in, edits to the version are refused `stale` until `reset` starts the next
	 * round.
	 */
	freeze(version: number): void {
		this.ctx.storage.sql.exec("INSERT OR IGNORE INTO frozen (version) VALUES (?)", version);
	}

	/**
	 * An agent waiting on the thread joins the room's peers, or, no longer waiting, leaves them. Told
	 * again what it holds already, as its parent tells it each time it admits a socket, it tells no
	 * one.
	 */
	agent(peer: { readonly id: string; readonly name: string }, waiting: boolean): void {
		const { sql } = this.ctx.storage;
		const [held] = sql.exec("SELECT name, tone FROM agents WHERE id = ?", peer.id).toArray();

		if (waiting) {
			if (held !== undefined && held.name === peer.name) {
				return;
			}

			const tone =
				held !== undefined && Predicate.isNumber(held.tone) ? held.tone : this.#toneFor(peer.id);

			sql.exec(
				"INSERT OR REPLACE INTO agents (id, name, tone) VALUES (?, ?, ?)",
				peer.id,
				peer.name,
				tone,
			);
		} else {
			if (held === undefined) {
				return;
			}

			sql.exec("DELETE FROM agents WHERE id = ?", peer.id);
		}

		this.#tell(this.#peers());
	}

	/**
	 * Closes each socket whose person `closes` says it for, found by its attachment: their access
	 * changed, and each reconnects and is admitted anew, or refused. Then tells who is left.
	 */
	#dropWhere(closes: (person: string | undefined) => boolean): void {
		for (const socket of this.ctx.getWebSockets()) {
			if (!closes(attachedOf(socket)?.id)) {
				continue;
			}

			try {
				this.#close(socket, ACCESS_CHANGED, "Your access to this room changed.");
			} catch (error) {
				write.warn(
					EVENTS.roomTellFailed,
					"A room couldn't close a socket whose access changed",
					{},
					error,
				);
			}
		}

		this.#tellWhoLeft();
	}

	/**
	 * Closes every socket a person holds: their access changed, and they reconnect and are admitted
	 * anew.
	 */
	drop(personId: string): void {
		this.#dropWhere((person) => person === personId);
	}

	/**
	 * Closes every socket but those `keep` holds: who else may do what here changed in a way the
	 * room's parent can't name one by one, as a group the thread was shared with was taken off it.
	 * Each reconnects and is admitted anew, or refused.
	 */
	dropAllBut(keep: string): void {
		this.#dropWhere((person) => person !== keep);
	}

	/**
	 * Closes every socket that has ended (`SocketEnd`), and tells those left who is in the room: asked
	 * by the store's alarm, as a room has none.
	 */
	closeEnded(): void {
		// Each is looked at, and closed where it has ended.
		this.#present();
		this.#tellWhoLeft();
	}

	/** The documents the room holds, as they stand. Reads only. */
	documents(): ReadonlyArray<{ version: number; block: number; rev: number; source: string }> {
		return this.ctx.storage.sql
			.exec("SELECT version, block, rev, source FROM documents ORDER BY version, block")
			.toArray()
			.flatMap((row) => {
				if (
					!Predicate.isNumber(row.version) ||
					!Predicate.isNumber(row.block) ||
					!Predicate.isNumber(row.rev) ||
					!Predicate.isString(row.source)
				) {
					unreadable("documents");

					return [];
				}

				return [{ version: row.version, block: row.block, rev: row.rev, source: row.source }];
			});
	}

	/**
	 * Ends the room: every socket is closed, and the documents are handed back. The parent deletes
	 * the room.
	 */
	finish(): ReadonlyArray<{ version: number; block: number; rev: number; source: string }> {
		const docs = this.documents();

		for (const socket of this.ctx.getWebSockets()) {
			try {
				this.#close(socket, 1000, "This round is finished.");
			} catch (error) {
				write.warn(
					EVENTS.roomTellFailed,
					"A room couldn't close a socket as it finished",
					{},
					error,
				);
			}
		}

		return docs;
	}

	/** Tells everyone present, but `except`, who is in the room. */
	#tell(peers: ReadonlyArray<Peer>, except?: WebSocket): void {
		this.#closedOne = false;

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
