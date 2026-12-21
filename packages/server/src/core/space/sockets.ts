import {
	askKey,
	EVENTS_PROTOCOL,
	groupPrincipal,
	personPrincipal,
	readerPrincipals,
	RECONNECT_ONTO_NEW_CODE,
	SOCKET_ENDED_CODE,
	TICKET_REFUSED,
} from "@loopbacktools/contract";
import type { Me, Paused, ServerEvent, Snapshot } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { Effect, Predicate } from "effect";
import { EVENTS } from "../../log/events.ts";
import { log } from "../../log/index.ts";
import { CORE } from "../../log/server.ts";
import { closedAt, earlier, hasEnded, SOCKET_ENDED } from "../domain/ends.ts";
import type { SocketEnd } from "../domain/ends.ts";
import { redeemTicket } from "./operations.ts";
import type { Redeemed } from "./operations.ts";
import { STORE_EDGE_BUILD_HEADER } from "./rpc.ts";
import type { TicketStore } from "./store.ts";

/**
 * A store's inbox sockets: each inbox's event socket, opened with a ticket the store issued, kept
 * under each principal its reader holds, and sent every change its reader may see. Both kinds of
 * store keep them, a person's for its person alone and the workspace's for everyone its asks are
 * shared with. An agent's wait on one of a person's asks is a socket too, which `waits.ts` keeps.
 */

/** The tag an inbox's socket is accepted under, so a store finds its inboxes without its waits. */
export const INBOX_TAG = "inbox";

/**
 * What a socket is, kept with it through hibernation: an inbox's event socket, with who it is for
 * (`actor`) and the principals they hold, which a change is sent by, when it ends (`until`), and
 * the latest edge build the store had met when it last told the socket which code serves it
 * (`edgeBuild`, null for none: it told the store's own build then); or an agent's wait on one ask;
 * and the code that accepted it. An inbox's socket that older code accepted holds less, and is
 * closed as soon as this code finds it, so it reconnects onto this code.
 */
export type Accepted =
	| {
			readonly kind: "inbox";
			readonly revision: number;
			readonly build: string | null;
			readonly actor: string;
			readonly principals: ReadonlyArray<string>;
			readonly until: SocketEnd;
			readonly edgeBuild?: string | null;
	  }
	| {
			readonly kind: "wait";
			readonly askId: string;
			readonly revision: number;
			readonly build: string | null;
	  };

/** An inbox socket's attachment, as this code writes it. */
type Inbox = Extract<Accepted, { readonly kind: "inbox" }>;

/** What a socket keeps through hibernation, whatever code wrote it; null for none. */
export const attachmentOf = (socket: WebSocket) =>
	// SAFETY: a socket's attachment is what an inbox's accept or a wait's serialized, an `Accepted`,
	// or null for none; one older code wrote is told apart where it is read (`isInbox`).
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what a socket kept through hibernation is read as it was written, by this code or older code: decoding it would refuse an attachment each reader checks for itself today
	socket.deserializeAttachment() as Accepted | null;

/** Whether a socket's attachment is an inbox socket's, as this code writes one. */
const isInbox = (attached: Accepted | null): attached is Inbox =>
	attached?.kind === "inbox" &&
	Predicate.isString(attached.actor) &&
	Array.isArray(attached.principals) &&
	(attached.until === null || Predicate.isNumber(attached.until));

/** Who an inbox socket reads as: its actor, in the groups its principals name. */
const readerOf = (inbox: Inbox): Me => {
	const group = groupPrincipal("");

	return {
		id: inbox.actor,
		groups: inbox.principals.flatMap((principal) =>
			principal.startsWith(group) ? [principal.slice(group.length)] : [],
		),
	};
};

/**
 * Whether the first frame a socket was sent, `first`, already has a later copy of the ask that an
 * event kept for the socket while it opened tells of: one changed after the event's copy
 * (`updatedAt`), which the event, sent after it, would set back until the ask's next change. An
 * event about an ask the first frame has at the same moment is sent all the same, as nothing tells
 * which is newer (who follows it, its audience and its marks change without `updatedAt`), and so is
 * one about an ask it lacks, and an `ask.removed`: each is safe to hear twice, and a change after
 * it brings a frame of its own.
 */
const coveredBy = (first: Snapshot) => {
	const held = new Map(
		[...first.open, ...first.recent].map((ask) => [askKey(ask), Date.parse(ask.updatedAt)]),
	);

	return (event: ServerEvent): boolean => {
		if (event.type !== "ask.opened" && event.type !== "ask.updated") {
			return false;
		}

		const at = held.get(askKey(event.ask));

		return at !== undefined && at > Date.parse(event.ask.updatedAt);
	};
};

/**
 * The frame that tells an inbox which code serves it: this revision of the contract, and `build`, the
 * latest edge build its store has met, or the store's own while it has met none; no build where there
 * is none at all.
 */
const versionOf = (build: string | null): ServerEvent =>
	build === null
		? { type: "version", revision: REVISION }
		: { type: "version", revision: REVISION, build };

/**
 * Whether `build` is later than `than`, compared as the times their deploys were made, as the inbox
 * compares them: any build is later than none.
 */
const laterThan = (build: string, than: string | null | undefined) =>
	than === null || than === undefined || Date.parse(build) > Date.parse(than);

/**
 * The close code a socket that refused a frame while open is closed with: 1011, as the fault is the
 * server's own (RFC 6455, section 7.4.1). 1009 would tell the client that it sent too much.
 */
const SEND_REFUSED = 1011;

/** The store's writer, for what its sockets log outside Effect. */
const write = log(CORE);

/**
 * Sends an inbox socket a frame. One that is closing misses it, and gets a fresh first frame on
 * reconnect. One still open that refuses it, as the platform refuses a message too large to take,
 * would stay open having missed it, and never reconnect: the refusal is logged, and the socket
 * closed with `SEND_REFUSED`, so its inbox reconnects onto a fresh first frame.
 */
const sendQuietly = (socket: WebSocket, frame: string) => {
	try {
		socket.send(frame);
	} catch (error) {
		if (socket.readyState !== WebSocket.READY_STATE_OPEN) {
			return;
		}

		write.error(
			EVENTS.frameRefused,
			"An inbox socket refused a frame, so it's closed",
			{ "loopback.frame.chars": frame.length },
			error,
		);
		socket.close(SEND_REFUSED, "A frame couldn't be sent.");
	}
};

/**
 * A socket upgrade refused for its ticket: none, unknown here, spent or expired, or one that admits
 * no one now, as the core refuses one it can't read.
 */
export const ticketRefused = () => Response.json(TICKET_REFUSED, { status: 401 });

/**
 * Spends the event ticket a socket upgrade carries, `?ticket=`, in the store that issued it: who it
 * was issued to, when its socket ends, and, for a pass onto one of the store's threads' rooms, that
 * room; or none for no ticket, one this store did not issue, one already spent and one past its
 * minute. A store spends it before anything else it does with the
 * upgrade, so a ticket it then refuses, as a store restarting onto newer code refuses one, is spent
 * all the same.
 */
export const spendTicket = (
	request: Request,
): Effect.Effect<Redeemed | undefined, never, TicketStore> => {
	const secret = new URL(request.url).searchParams.get("ticket");

	return secret === null
		? Effect.succeed(undefined)
		: redeemTicket(secret).pipe(Effect.catchTag("TicketInvalid", () => Effect.succeed(undefined)));
};

/**
 * The close code an inbox socket is closed with when it must reconnect and start afresh from its
 * first frame: its person's groups changed, and it reconnects holding the groups they are in now;
 * or more was sent its person while it opened than it keeps (`ACCEPTING_CHARS`).
 */
const START_AFRESH = 4001;

/**
 * How much a socket being accepted keeps of what is sent its person meanwhile, in characters of
 * JSON: four of the largest frames a relay sends whole (`RELAY_ASK_BYTES`), and thousands of the
 * usual few kilobytes. Past it the socket is closed with `START_AFRESH` once it is held, and its
 * reconnect reads a first frame that has it all.
 */
const ACCEPTING_CHARS = 4 * 1024 * 1024;

/**
 * An inbox socket being accepted, between reading its reader's groups and holding it: who it is
 * for, the principals it will hold, when it ends, and each frame sent its person meanwhile, kept in
 * order, with the event it was written from. Past `ACCEPTING_CHARS` it keeps none, and says it
 * overflowed.
 */
interface Accepting {
	readonly reader: Me;
	readonly principals: ReadonlyArray<string>;
	readonly until: SocketEnd;
	readonly frames: Array<{ readonly event: ServerEvent; readonly frame: string }>;
	chars: number;
	overflowed: boolean;
}

/**
 * What an inbox socket's accept asks of its store, each run as the store runs it: whether the
 * store refuses the person their ticket was issued to, though it was good; the groups the store
 * finds them in, which the socket holds as principals; the store's page as they read it, and
 * whose of those asks are paused, which are the socket's first frame.
 */
export interface Accepts<R> {
	readonly refuses: (person: string) => Effect.Effect<boolean, never, R>;
	readonly groupsOf: (person: string) => Effect.Effect<ReadonlyArray<string>, never, R>;
	readonly firstFrame: (reader: Me) => Effect.Effect<Snapshot, never, R>;
	/** Whose of the asks the socket follows are paused, which its first frame says. */
	readonly paused: (reader: Me) => Effect.Effect<ReadonlyArray<Paused>, never, R>;
}

/**
 * A store's inbox sockets, kept under each principal they hold, and what is sent each one being
 * accepted. Hibernation keeps the sockets and not the map, so it is built on its first use after a
 * wake, from the sockets under `INBOX_TAG` alone: an agent's waits, of which a person's store may
 * hold thousands, are never read for it.
 */
export class Inboxes {
	readonly #ctx: DurableObjectState;
	/** The deploy this object's code is from, which every inbox socket it accepts keeps. */
	readonly #build: string | null;
	/** The time a socket's end is read against: the store's clock. */
	readonly #now: () => number;
	/**
	 * The inbox sockets open on this store, under each principal they hold. Hibernation keeps the
	 * sockets and not this, so it is built from their attachments on its first use after a wake.
	 */
	#inboxes: Map<string, Set<WebSocket>> | undefined;
	/**
	 * How many times each person's groups have changed while this object has been up. A socket being
	 * accepted notes its reader's count before it reads their groups, and is closed once it is held
	 * if the count moved meanwhile: a change that landed then found no socket of theirs to close.
	 */
	readonly #regroups = new Map<string, number>();
	/**
	 * The inbox sockets being accepted. Their first frame is read from the store, and in the
	 * workspace's store from its people's stores, which takes a while: what is sent their person
	 * meanwhile is kept here (`#keep`), and sent them once they are held, after their first frame.
	 */
	readonly #accepting = new Set<Accepting>();
	/**
	 * The latest edge build this store has met, from a call, a socket's upgrade or its host, which
	 * every inbox socket is told after its first frame; none while it has met none. Hibernation keeps
	 * the sockets and not this, so on its first use after a wake it is read from what the sockets were
	 * last told (`#latestMet`).
	 */
	#edgeBuild: string | undefined;
	/** Whether `#edgeBuild` has been read from the sockets since the object woke. */
	#edgeBuildRead = false;

	constructor(ctx: DurableObjectState, build: string | undefined, now: () => number) {
		this.#ctx = ctx;
		this.#build = build ?? null;
		this.#now = now;
	}

	/** Lets go of every inbox socket, as the store's erasure closes them all. */
	forget(): void {
		this.#inboxes = undefined;
	}

	/**
	 * Meets the edge build `build`, the time an edge's deploy was made, as a call, a socket's upgrade
	 * or the store's host names it. One later than any the store has met is the latest, which every
	 * inbox socket is told from then on, and each held socket that heard an earlier build is sent it
	 * now, as a version frame, and closed by none: its inbox offers a reload when its person is ready.
	 * The same build again, an earlier one, or one that names no time, does nothing, so a call costs
	 * nothing past the first through each new edge.
	 */
	meet(build: string | undefined): void {
		if (build === undefined || Number.isNaN(Date.parse(build))) {
			return;
		}

		if (!laterThan(build, this.#latestMet())) {
			return;
		}

		this.#edgeBuild = build;
		const frame = JSON.stringify(versionOf(build));
		const inboxes = this.#byPrincipal();

		for (const socket of this.#held()) {
			const inbox = this.#standing(inboxes, socket);

			// What it heard: the latest edge build met when it was last told, or the store's own.
			if (inbox === undefined || !laterThan(build, inbox.edgeBuild ?? this.#build)) {
				continue;
			}

			try {
				socket.serializeAttachment({ ...inbox, edgeBuild: build });
			} catch (error) {
				// A socket closing or closed keeps its attachment all the same: only one past what the
				// platform keeps is refused. It's closed, and its reconnect is told after its first frame.
				write.error(
					EVENTS.attachmentRefused,
					"An inbox socket couldn't keep the build it was to be told of, so it's closed",
					{},
					error,
				);
				socket.close(SEND_REFUSED, "A frame couldn't be sent.");
				continue;
			}

			sendQuietly(socket, frame);
		}
	}

	/**
	 * The latest edge build the store has met, read on first use after a wake from what its held
	 * inbox sockets were last told, the latest of them; none while it has met none.
	 */
	#latestMet(): string | undefined {
		if (!this.#edgeBuildRead) {
			this.#edgeBuildRead = true;

			for (const socket of this.#held()) {
				const attached = attachmentOf(socket);
				const told = isInbox(attached) ? attached.edgeBuild : undefined;

				if (Predicate.isString(told) && laterThan(told, this.#edgeBuild)) {
					this.#edgeBuild = told;
				}
			}
		}

		return this.#edgeBuild;
	}

	/** Every inbox socket the store holds, each once, whatever principals it is held under. */
	#held(): Set<WebSocket> {
		return new Set([...this.#byPrincipal().values()].flatMap((sockets) => [...sockets]));
	}

	/**
	 * Accepts an inbox's event socket for whoever its ticket was issued to, `redeemed`, as the store
	 * spent it (`spendTicket`), or refuses it for none: no ticket, or one it can't be opened with.
	 * The socket keeps who it is for, when it ends, and the principals they hold, the groups this
	 * store finds them in among them, so every change after its first frame, the store's page as they
	 * see it, read as them, reaches it only when they may see the ask.
	 *
	 * Reading that page waits on the people's stores, in the workspace's store, and what is sent its
	 * person meanwhile is kept for it (`#accepting`) and sent once it is held, after its first frame,
	 * but for a change to an ask the first frame has a later copy of (`coveredBy`). One whose
	 * person's groups changed meanwhile is closed instead, as an open socket would have been, and so
	 * is one sent more than it keeps: each reconnects and starts afresh. One that would have ended by
	 * then is refused as its ticket would be.
	 */
	accept<R>(
		request: Request,
		redeemed: Redeemed | undefined,
		store: Accepts<R>,
	): Effect.Effect<Response, never, R> {
		return Effect.gen({ self: this }, function* () {
			if (redeemed === undefined) {
				return ticketRefused();
			}

			const { actorId, until } = redeemed;
			// The edge that handed the core the upgrade, met as a call's is.
			this.meet(request.headers.get(STORE_EDGE_BUILD_HEADER) ?? undefined);
			const regroups = this.#regroups.get(actorId) ?? 0;

			// Counted before it is asked: a removal that begins after this is a regroup, which closes it.
			if (yield* store.refuses(actorId)) {
				return ticketRefused();
			}

			const reader: Me = { id: actorId, groups: yield* store.groupsOf(actorId) };

			const accepting: Accepting = {
				reader,
				principals: readerPrincipals(reader),
				until,
				frames: [],
				chars: 0,
				overflowed: false,
			};

			this.#accepting.add(accepting);

			return yield* this.#hand(
				request,
				accepting,
				regroups,
				Effect.all({ current: store.firstFrame(reader), paused: store.paused(reader) }),
			).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						this.#accepting.delete(accepting);
					}),
				),
			);
		});
	}

	/**
	 * Hands an inbox the socket being accepted for it, `accepting`, once it has read the store as its
	 * reader sees it, `first`, with what was sent their person meanwhile after it (`accept`). Their
	 * person's groups counted `regroups` changes as the accept began.
	 */
	#hand<R>(
		request: Request,
		accepting: Accepting,
		regroups: number,
		first: Effect.Effect<
			{ readonly current: Snapshot; readonly paused: ReadonlyArray<Paused> },
			never,
			R
		>,
	): Effect.Effect<Response, never, R> {
		const { reader } = accepting;

		// Read the store first: a socket is only accepted once there is something to send it.
		return Effect.map(first, ({ current, paused }) => {
			if (hasEnded(accepting.until, this.#now())) {
				return ticketRefused();
			}

			const inboxes = this.#byPrincipal();
			const edgeBuild = this.#latestMet() ?? null;
			const { 0: client, 1: server } = new WebSocketPair();
			this.#ctx.acceptWebSocket(server, [INBOX_TAG]);

			const accepted: Inbox = {
				kind: "inbox",
				revision: REVISION,
				build: this.#build,
				actor: reader.id,
				principals: accepting.principals,
				until: accepting.until,
				edgeBuild,
			};

			server.serializeAttachment(accepted);
			this.#hold(inboxes, server, accepted.principals);

			const snapshot: ServerEvent =
				paused.length === 0
					? { type: "snapshot", snapshot: current }
					: { type: "snapshot", snapshot: current, paused: [...paused] };

			sendQuietly(server, JSON.stringify(snapshot));
			// Then which code serves it: the latest edge build the store has met, or its own.
			sendQuietly(server, JSON.stringify(versionOf(edgeBuild ?? this.#build)));

			if ((this.#regroups.get(reader.id) ?? 0) !== regroups) {
				// Their groups changed after this read them: it reconnects, as an open socket would have.
				this.#closeAfresh(inboxes, server, accepted.principals, "Your groups changed.");
			} else if (accepting.overflowed) {
				this.#closeAfresh(
					inboxes,
					server,
					accepted.principals,
					"Too much changed while it opened.",
				);
			} else {
				const covered = coveredBy(current);

				for (const { event, frame } of accepting.frames) {
					if (!covered(event)) {
						sendQuietly(server, frame);
					}
				}
			}

			const offered = (request.headers.get("Sec-WebSocket-Protocol") ?? "")
				.split(",")
				.map((protocol) => protocol.trim());

			return new Response(
				null,
				offered.includes(EVENTS_PROTOCOL)
					? {
							status: 101,
							webSocket: client,
							headers: { "Sec-WebSocket-Protocol": EVENTS_PROTOCOL },
						}
					: { status: 101, webSocket: client },
			);
		});
	}

	/** An inbox socket closed, which `attached` says it kept: it is no longer sent changes. */
	closed(socket: WebSocket, attached: Accepted | null): void {
		if (this.#inboxes !== undefined) {
			this.#release(this.#inboxes, socket, isInbox(attached) ? attached.principals : undefined);
		}
	}

	/**
	 * The inbox sockets open on this store, under each principal they hold: kept as they are
	 * accepted and closed, and built from the attachments of the sockets under `INBOX_TAG` on first
	 * use after a wake. An inbox socket that other code accepted is closed as it is found, so it
	 * reconnects onto this code: one accepted before sockets kept who they are for is never sent a
	 * change otherwise.
	 */
	#byPrincipal(): Map<string, Set<WebSocket>> {
		if (this.#inboxes !== undefined) {
			return this.#inboxes;
		}

		const inboxes = new Map<string, Set<WebSocket>>();
		this.#inboxes = inboxes;

		for (const socket of this.#ctx.getWebSockets(INBOX_TAG)) {
			if (socket.readyState !== WebSocket.READY_STATE_OPEN) {
				continue;
			}

			const attached = attachmentOf(socket);
			const inbox = isInbox(attached) ? attached : undefined;

			if (inbox === undefined || this.#acceptedByOther(attached)) {
				this.#reconnect(socket);
				continue;
			}

			this.#hold(inboxes, socket, inbox.principals);
		}

		return inboxes;
	}

	/** Keeps an inbox socket under each of its principals. */
	#hold(
		inboxes: Map<string, Set<WebSocket>>,
		socket: WebSocket,
		principals: ReadonlyArray<string>,
	) {
		for (const principal of principals) {
			const held = inboxes.get(principal);

			if (held === undefined) {
				inboxes.set(principal, new Set([socket]));
			} else {
				held.add(socket);
			}
		}
	}

	/**
	 * Lets go of an inbox socket under each of its principals, or under every principal when what
	 * it keeps no longer says which.
	 */
	#release(
		inboxes: Map<string, Set<WebSocket>>,
		socket: WebSocket,
		principals: ReadonlyArray<string> = [...inboxes.keys()],
	) {
		for (const principal of principals) {
			const held = inboxes.get(principal);
			held?.delete(socket);

			if (held?.size === 0) {
				inboxes.delete(principal);
			}
		}
	}

	/**
	 * Closes an inbox socket that other code accepted: it reconnects, onto this code. One closing or
	 * closed already is left as it is, as `close` leaves it.
	 */
	#reconnect(socket: WebSocket) {
		socket.close(RECONNECT_ONTO_NEW_CODE, "Loopback was updated.");
	}

	/**
	 * What an inbox socket keeps, if it may be sent a frame now. One that other code accepted is
	 * closed instead, as it is found, and reconnects onto this code; so is one that has ended
	 * (`SocketEnd`), with `SOCKET_ENDED_CODE`. Everything sent a held socket asks this first.
	 */
	#standing(inboxes: Map<string, Set<WebSocket>>, socket: WebSocket): Inbox | undefined {
		const attached = attachmentOf(socket);
		const inbox = isInbox(attached) ? attached : undefined;

		if (inbox === undefined || this.#acceptedByOther(attached)) {
			this.#release(inboxes, socket, inbox?.principals);
			this.#reconnect(socket);

			return undefined;
		}

		if (hasEnded(inbox.until, this.#now())) {
			this.#close(inboxes, socket, inbox.principals, SOCKET_ENDED_CODE, SOCKET_ENDED);

			return undefined;
		}

		return inbox;
	}

	/** When the store's alarm next must close a socket that ends (`closedAt`), or null for none held. */
	nextEnd(): number | null {
		let next: number | null = null;

		for (const socket of this.#held()) {
			const attached = attachmentOf(socket);
			const until = isInbox(attached) ? attached.until : null;
			next = earlier(next, until === null ? null : closedAt(until));
		}

		return next;
	}

	/** Closes every inbox socket that has ended, and says when the next must be (`nextEnd`). */
	closeEnded(): number | null {
		const inboxes = this.#byPrincipal();

		for (const socket of this.#held()) {
			this.#standing(inboxes, socket);
		}

		return this.nextEnd();
	}

	/**
	 * Whether a socket was accepted by other code than this, by what it keeps. A hibernated socket
	 * stays open while its space moves onto new code, so an inbox could go on hearing frames its page
	 * can't read, and never learn that Loopback was updated.
	 */
	#acceptedByOther(attached: Accepted | null): boolean {
		return attached?.revision !== REVISION || attached.build !== this.#build;
	}

	/**
	 * Sends each inbox socket held under one of `principals`, once, what `heard` says its reader
	 * hears, and keeps it for each such socket being accepted (`#keep`): nothing, for a reader
	 * `heard` gives nothing, as one who may not see the ask a change is to. A change to an ask goes
	 * to the sockets under its principals (`principalsOf`), each hearing it as its reader reads it,
	 * with what they may do with it (`heardBy`), so who hears it is what their own copy says they may
	 * see. Each event `heard` answers is written once, so the readers it gives the one event, those
	 * with the same permissions and no marks of their own, share one frame. One whose socket other
	 * code accepted, or has ended, is closed instead (`#standing`).
	 */
	broadcast(
		principals: ReadonlyArray<string>,
		heard: (reader: Me) => ServerEvent | undefined,
	): Effect.Effect<void> {
		return Effect.sync(() => {
			const frames = new Map<ServerEvent, string>();

			const written = (event: ServerEvent) => {
				let frame = frames.get(event);

				if (frame === undefined) {
					frame = JSON.stringify(event);
					frames.set(event, frame);
				}

				return { event, frame };
			};

			const inboxes = this.#byPrincipal();
			const reached = new Set<WebSocket>();

			for (const principal of principals) {
				for (const socket of inboxes.get(principal) ?? []) {
					if (reached.has(socket)) {
						continue;
					}

					reached.add(socket);
					const inbox = this.#standing(inboxes, socket);

					if (inbox === undefined) {
						continue;
					}

					const event = heard(readerOf(inbox));

					if (event !== undefined) {
						sendQuietly(socket, written(event).frame);
					}
				}
			}

			const wanted = new Set(principals);

			for (const accepting of this.#accepting) {
				if (!accepting.principals.some((principal) => wanted.has(principal))) {
					continue;
				}

				const event = heard(accepting.reader);

				if (event !== undefined) {
					this.#keep(accepting, written(event));
				}
			}
		});
	}

	/**
	 * Keeps a frame for a socket being accepted, to send once it is held; or, once what it keeps
	 * would pass `ACCEPTING_CHARS`, lets go of all of it, and marks it to start afresh.
	 */
	#keep(accepting: Accepting, kept: { readonly event: ServerEvent; readonly frame: string }) {
		if (accepting.overflowed) {
			return;
		}

		accepting.chars += kept.frame.length;

		if (accepting.chars > ACCEPTING_CHARS) {
			accepting.overflowed = true;
			accepting.frames.length = 0;

			return;
		}

		accepting.frames.push(kept);
	}

	/**
	 * Closes the inbox sockets opened for each of `people`, whose groups changed, with
	 * `START_AFRESH`, and lets go of them: each reconnects holding the groups its person is in now.
	 * One being accepted is closed by its accept, which counts the change (`#regroups`).
	 */
	regrouped(people: ReadonlyArray<string>): Effect.Effect<void> {
		return Effect.sync(() => {
			const inboxes = this.#byPrincipal();

			for (const person of new Set(people)) {
				this.#regroups.set(person, (this.#regroups.get(person) ?? 0) + 1);

				// A set lets go of what it has passed as it is iterated.
				for (const socket of inboxes.get(personPrincipal(person)) ?? []) {
					const attached = attachmentOf(socket);

					this.#closeAfresh(
						inboxes,
						socket,
						isInbox(attached) ? attached.principals : undefined,
						"Your groups changed.",
					);
				}
			}
		});
	}

	/**
	 * Lets go of an inbox socket that must start afresh, and closes it with `START_AFRESH`, saying
	 * why: it reconnects, and its first frame has everything as it now stands.
	 */
	#closeAfresh(
		inboxes: Map<string, Set<WebSocket>>,
		socket: WebSocket,
		principals: ReadonlyArray<string> | undefined,
		reason: string,
	) {
		this.#close(inboxes, socket, principals, START_AFRESH, reason);
	}

	/**
	 * Lets go of an inbox socket, and closes it with `code`, saying why. One closing or closed already
	 * is left as it is, as `close` leaves it.
	 */
	#close(
		inboxes: Map<string, Set<WebSocket>>,
		socket: WebSocket,
		principals: ReadonlyArray<string> | undefined,
		code: number,
		reason: string,
	) {
		this.#release(inboxes, socket, principals);
		socket.close(code, reason);
	}

	/**
	 * Sends the event to the inbox sockets opened for the person `reader` names, and to no other, and
	 * keeps it for each of theirs being accepted (`#keep`). One whose socket other code accepted, or
	 * has ended, is closed instead, as `broadcast` does.
	 */
	tell(reader: string, event: ServerEvent): Effect.Effect<void> {
		return Effect.sync(() => {
			const frame = JSON.stringify(event);
			const inboxes = this.#byPrincipal();

			for (const socket of inboxes.get(personPrincipal(reader)) ?? []) {
				if (this.#standing(inboxes, socket)?.actor === reader) {
					sendQuietly(socket, frame);
				}
			}

			for (const accepting of this.#accepting) {
				if (accepting.reader.id === reader) {
					this.#keep(accepting, { event, frame });
				}
			}
		});
	}
}
