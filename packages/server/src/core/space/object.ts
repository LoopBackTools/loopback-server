import { SqliteClient } from "@effect/sql-sqlite-do";
import {
	askKey,
	BUILD_HEADER,
	groupPrincipal,
	permissionsOf,
	personPrincipal,
	principalsOf,
	readerPrincipals,
	REVISION_HEADER,
} from "@loopbacktools/contract";
import type { Ask, AskEvent, Me, Position, ServerEvent, Snapshot } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { DurableObject } from "cloudflare:workers";
import { Cause, Clock, Effect, Exit, Layer, ManagedRuntime, Option, Predicate } from "effect";
import type { SqlClient } from "effect/sql";
import { EVENTS } from "../../log/events.ts";
import type { Event } from "../../log/events.ts";
import { log, loggerLayer, SafeMessage } from "../../log/index.ts";
import { CORE } from "../../log/server.ts";
import type { List, Paged } from "../domain/pages.ts";
import { Reader, StoreOwner } from "../domain/reader.ts";
import { readArguments } from "./arguments.ts";
import { sharedPage } from "./audience.ts";
import { migrations } from "./migrations.ts";
import { Alarm } from "./alarm.ts";
import type { AlarmJob } from "./alarm.ts";
import { GroupStore, PeopleStore } from "./groups-store.ts";
import { hooksJob } from "./hooks.ts";
import {
	callCancelled,
	followsJob,
	redeemTicket,
	snapshot,
	startWaiting,
	stopWaiting,
} from "./operations.ts";
import { IdentityStore, OutboxStore, RelayStore } from "./outbox-store.ts";
import {
	buildOf,
	encodeExit,
	ERASING_STATUS,
	isLater,
	LEFT_FRAME,
	locationOf,
	Outdated,
	personClient,
	platformRetryable,
	personName,
	REPLY_FRAME,
	RESTART_REASON,
	STORE_HEADER,
	storeStub,
} from "./rpc.ts";
import type { CallEnvelope, ExitJson, OperationName, SpaceFailure } from "./rpc.ts";
import { AskNotFound, SpaceErasing, UploadNotFound } from "../domain/errors.ts";
import { Host, Owners } from "./services.ts";
import { SharedMarkStore, SharedStore } from "./shared-store.ts";
import { AskStore, MarkStore, TicketStore, UploadStore } from "./store.ts";
import { spaceOperations } from "./tables.ts";

/** The subprotocol an inbox speaks on the event socket. */
export const EVENTS_PROTOCOL = "loopback.v1";

/** How long a space that has refused newer code waits before restarting: long enough to answer. */
const RESTART_DELAY_MS = 100;

/**
 * What a socket is, kept with it through hibernation: an inbox's event socket, with who it is for
 * (`actor`) and the principals they hold, which a change is sent by; or an agent's wait on one ask;
 * and the code that accepted it. An inbox's socket that older code accepted holds less, and is
 * closed as soon as this code finds it, so it reconnects onto this code.
 */
type Accepted =
	| {
			readonly kind: "inbox";
			readonly revision: number;
			readonly build: string | null;
			readonly actor: string;
			readonly principals: ReadonlyArray<string>;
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
const attachmentOf = (socket: WebSocket) =>
	// SAFETY: a socket's attachment is what `#acceptInbox` or `#acceptWait` serialized, an
	// `Accepted`, or null for none; one older code wrote is told apart where it is read (`isInbox`).
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what a socket kept through hibernation is read as it was written, by this code or older code: decoding it would refuse an attachment each reader checks for itself today
	socket.deserializeAttachment() as Accepted | null;

/** Whether a socket's attachment is an inbox socket's, as this code writes one. */
const isInbox = (attached: Accepted | null): attached is Inbox =>
	attached?.kind === "inbox" &&
	Predicate.isString(attached.actor) &&
	Array.isArray(attached.principals);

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
 * The close code a socket that refused a frame while open is closed with: Message Too Big, as the
 * platform refuses a message larger than it takes.
 */
const SEND_REFUSED = 1009;

/** The store's writer, for what it logs outside Effect: at its entry points and its sockets. */
const write = log(CORE);

/**
 * What a store's alarm that failed, and couldn't be set again, throws to the runtime, which tries it
 * again: fixed text, so what the runtime records of it holds nothing of what failed, which the store
 * logged.
 */
class AlarmFailed extends Error {
	static readonly [SafeMessage] = "A store's alarm failed. The store logged why.";
	override readonly name = "AlarmFailed";
	constructor() {
		super(AlarmFailed[SafeMessage]);
	}
}

/**
 * What a store answers a socket it can't open just now but can in a moment, as while it restarts
 * onto newer code or once it was reset: a 503 asking for a retry in a second, which its inbox or the
 * Worker reconnects on.
 */
const retrySoon = (why: string) =>
	new Response(why, { status: 503, headers: { "Retry-After": "1" } });

/**
 * What a store answers a socket it couldn't open with, once it has logged why: a 500 that says
 * nothing of it, as the core's own answers say nothing of what died.
 */
const socketFailed = () =>
	Response.json(
		{ code: "server.defect", message: "The store couldn't open the socket." },
		{ status: 500 },
	);

/**
 * How one of a store's entry points other than `call` and `alarm` came out (`Store.#enter`): what it
 * ran answered; or it was only interrupted, as the store's erasure interrupts everything its runtime
 * runs; or it failed, in a way the platform says may be tried again (`retryable`), or not.
 */
type Entered<A> =
	| { readonly ended: "answered"; readonly value: A }
	| { readonly ended: "interrupted" | "retryable" | "failed" };

/**
 * What an entry point writes of a failure, an event and its fixed message: as a warning when the
 * platform says it may be tried again, and otherwise as an error.
 */
interface EntryLines {
	readonly retryable: readonly [event: Event, message: string];
	readonly failed: readonly [event: Event, message: string];
}

/** What `fetch` writes of a socket it couldn't open. */
const OPENING: EntryLines = {
	retryable: [EVENTS.socketReset, "A store was reset as it opened a socket, so it's asked again"],
	failed: [EVENTS.socketFailed, "A store couldn't open a socket"],
};

/** What `webSocketClose` writes of a wait's close it couldn't tell the store's inboxes of. */
const CLOSE_FAILED = [
	EVENTS.socketCloseFailed,
	"A store couldn't tell its inboxes that an agent's wait closed",
] as const;

/** One event for a close that failed, at the severity of how it failed. */
const CLOSING: EntryLines = { retryable: CLOSE_FAILED, failed: CLOSE_FAILED };

/**
 * Whether the platform says what failed may be tried again (`platformRetryable`), as a reset of the
 * store, by any defect a Cause holds. A Cause can hold several, as what ran beside the reset failed
 * with it, and the reset needn't be the first: `Cause.squash`, which keeps only the first, would
 * answer such a reset as a fault.
 */
const retryable = (cause: Cause.Cause<unknown>) =>
	cause.reasons.some((reason) => Cause.isDieReason(reason) && platformRetryable(reason.defect));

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

		try {
			socket.close(SEND_REFUSED, "A frame couldn't be sent.");
		} catch {
			// Closing already.
		}
	}
};

/** An inbox socket upgrade refused for its ticket: none, unknown here, spent or expired. */
const ticketRefused = () =>
	Response.json(
		{ code: "auth.unauthorized", message: "The event ticket is not valid, or was already used." },
		{ status: 401 },
	);

/** The tag a wait socket is accepted under, so a reply wakes only the agents waiting on its ask. */
const waitTag = (askId: string) => `wait:${askId}`;

/**
 * The tag a wait socket of a named blocking call is also accepted under, so the call's cancel
 * reaches only its waits: `call` is a hash of who called and the call's name, 64 hex characters.
 */
const callTag = (call: string) => `call:${call}`;

/** Where a Worker opens a wait on an ask. */
const WAIT_PATH = /^\/wait\/([^/]+)\/(\d+)$/;

/** The close code an inbox reconnects after when the space is now on other code: Service Restart. */
const RECONNECT_ONTO_NEW_CODE = 1012;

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
 * for, the principals it will hold, and each frame sent its person meanwhile, kept in order, with
 * the event it was written from. Past `ACCEPTING_CHARS` it keeps none, and says it overflowed.
 */
interface Accepting {
	readonly reader: Me;
	readonly principals: ReadonlyArray<string>;
	readonly frames: Array<{ readonly event: ServerEvent; readonly frame: string }>;
	chars: number;
	overflowed: boolean;
}

/** No one in particular: the workspace's store's own reader, as its alarm reads it. */
const NO_ONE: Me = { id: "", groups: [] };

/**
 * What every store's operations need: its tables, its identity, its relay to the workspace's store,
 * its outbox to its host's ask-events port, and the object hosting them. The workspace's store has a
 * relay and an outbox it never writes to, as `reply` and the follows job run in both kinds (RV-20).
 */
export type StoreServices =
	| AskStore
	| MarkStore
	| UploadStore
	| TicketStore
	| IdentityStore
	| RelayStore
	| OutboxStore
	| Host;

/**
 * What everything a store runs needs: every store's services, its kind's own `R`, and who reads its
 * asks, in the store of which person, which each run provides.
 */
type Runs<R> = StoreServices | R | Reader | StoreOwner;

/**
 * The operations a store serves, by name, each needing every store's services, its own `R`, and
 * the call's reader in the store's person's store.
 */
export type OperationTable<R> = Readonly<
	Record<string, (...args: Array<never>) => Effect.Effect<unknown, SpaceFailure, Runs<R>>>
>;

/** What a kind of store is: what it serves, what it serves with, and how it is named. */
export interface StoreKind<R> {
	/** What it serves through `call`. */
	readonly operations: OperationTable<R>;
	/** The services its operations need beyond every store's, built over its SQL. */
	readonly layer: Layer.Layer<R, never, SqlClient.SqlClient>;
	/** Its ref, which upload addresses and event tickets name it by. */
	readonly ref: string;
	/** The person whose store it is, once it knows; never, for the workspace's store. */
	readonly owner: () => string | undefined;
	/** Whether it keeps a search index of its asks, and runs that index's backfill (`Host.searched`). */
	readonly searched: boolean;
	/**
	 * A page of one of its lists for the call's reader: what its `page` operation serves, and what an
	 * inbox socket's first frame is made from. A person's store's own asks; the workspace's, those
	 * shared with the reader.
	 */
	readonly page: (
		list: List,
		before: Position | null,
		limit: number,
		reader?: string,
	) => Effect.Effect<Paged<Ask>, never, StoreServices | R | Reader | StoreOwner>;
}

/**
 * A store: asks, their threads, upload tickets, and the inboxes and waiting agents watching it.
 * Everything it does is an operation of its kind, served through `call`; `fetch` only accepts
 * WebSockets: an inbox's, or a Worker's wait for the reply to an agent's turn. It has one alarm,
 * which runs the jobs it names. Each kind, a person's store and the workspace's, runs the whole
 * schema and leaves empty the tables only the other uses.
 */
export abstract class Store<R = never> extends DurableObject {
	readonly #kind: StoreKind<R>;
	#runtime: ManagedRuntime.ManagedRuntime<StoreServices | R, never>;
	#alarm: Alarm<Runs<R>>;
	/** The deploy this object's code is from. */
	readonly #ownBuild: string | undefined;
	/** Set once newer code has called: from then on everything is refused until the restart. */
	#restarting = false;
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

	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- published: a deployment's env is the deployment's to type, and its own subclass may pass it on as unknown, which a narrower type here would refuse
	constructor(ctx: DurableObjectState, env: unknown, kind: StoreKind<R>) {
		// SAFETY: the env is the one the platform hands this store's class, which DurableObject keeps
		// as it came; the store reads it only through checks of its own (`buildOf`, `locationOf`).
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- published: DurableObject types its env as the Cloudflare.Env a deployment's subclass reads, and taking it so, or DurableObject<unknown>, would change the published stores' types
		super(ctx, env as never);
		this.#kind = kind;
		this.#ownBuild = buildOf(env);
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
		this.#runtime = this.#build();
		this.#alarm = this.#newAlarm();
		// Build the runtime, migrations included, before the object takes any request.
		void ctx.blockConcurrencyWhile(() => this.#runtime.runPromise(Effect.void));
	}

	/** The jobs this store's alarm runs, as the store's own person (`#asItsOwn`). */
	protected jobs(): ReadonlyArray<AlarmJob<Runs<R>>> {
		return [followsJob, hooksJob];
	}

	/**
	 * What the store must know before it serves a call, told the store the call was meant for, and
	 * whether the call may make the store learn whose it is (`learns`); a defect thrown here fails the
	 * call, running nothing. Every call waits for it, and so does an agent's wait.
	 */
	protected async admit(_store: CallEnvelope["store"], _learns: boolean): Promise<void> {}

	/**
	 * What the store must know before it accepts a socket or runs its alarm, run in the fiber of
	 * whatever needs it: `fetch` and `webSocketClose` run it with the rest of what they do, so what it
	 * fails with is in their Cause, whole.
	 */
	protected ready(): Effect.Effect<void, never, StoreServices | R> {
		return Effect.void;
	}

	/** Forgets what the store knew of itself, once it is erased. */
	protected forget(): void {}

	/**
	 * The groups a person is in, which an inbox socket opened for them holds as principals: none in
	 * a person's store, whose sockets are its person's alone. The workspace's store keeps its groups.
	 */
	protected groupsOf(
		_person: string,
	): Effect.Effect<ReadonlyArray<string>, never, StoreServices | R> {
		return Effect.succeed([]);
	}

	/**
	 * Whether an inbox socket must be refused its person, though their ticket was good: never in a
	 * person's store, which a removal erases. The workspace's store refuses someone whose removal has
	 * begun, whose ticket may have been issued before.
	 */
	protected refusesInbox(_person: string): Effect.Effect<boolean, never, StoreServices | R> {
		return Effect.succeed(false);
	}

	/**
	 * Who a call's reader is, as this store reads their asks: as the call says, in a person's store,
	 * where the workspace's store says which groups a sharee is in. The workspace's store keeps its
	 * groups, and finds the reader's itself.
	 */
	protected reading(reader: Me): Effect.Effect<Me, never, StoreServices | R> {
		return Effect.succeed(reader);
	}

	/** Runs an effect in the store's runtime; one that fails or dies rejects with why. */
	protected run<A, E>(effect: Effect.Effect<A, E, StoreServices | R>): Promise<A> {
		return this.#runtime.runPromise(effect);
	}

	/**
	 * The clock the store's runtime and its alarm read, when it isn't the system's: none, so a
	 * deployed store reads the system's clock as it always has. A test's store holds one of its own,
	 * which nothing outside that store moves. Asked each time the runtime and the alarm are built.
	 */
	protected clock(): Clock.Clock | undefined {
		return undefined;
	}

	#newAlarm(): Alarm<Runs<R>> {
		const clock = this.clock();

		return new Alarm(
			this.ctx.storage,
			() => this.jobs(),
			// In the fiber running it, as a change's transaction, whose reads go through the
			// transaction: as the store's own person, with the services the store's runtime built,
			// which that fiber holds already.
			(effect) =>
				Effect.flatMap(this.#runtime.contextEffect, (services) =>
					Effect.provideContext(this.#asItsOwn(effect), services),
				),
			clock === undefined ? undefined : () => clock.currentTimeMillisUnsafe(),
		);
	}

	/**
	 * Runs `effect` as `reader` reads this store: the store's person, once it knows them, owns every
	 * ask it holds, and the workspace's store has none.
	 */
	#readAs<A, E>(
		effect: Effect.Effect<A, E, Runs<R>>,
		reader: Me,
	): Effect.Effect<A, E, StoreServices | R> {
		return effect.pipe(
			Effect.provideService(Reader, reader),
			Effect.provideService(StoreOwner, { person: this.#kind.owner() ?? null }),
		);
	}

	/**
	 * Runs `effect` as the store's own person, who sees every ask it holds: what the store does of
	 * itself, as its alarm's jobs, and its agents' waits, which the core opens for the person whose
	 * store it is. The workspace's store, which holds no asks, reads as no one in particular.
	 */
	#asItsOwn<A, E>(effect: Effect.Effect<A, E, Runs<R>>): Effect.Effect<A, E, StoreServices | R> {
		const person = this.#kind.owner();

		return this.#readAs(effect, person === undefined ? NO_ONE : { id: person, groups: [] });
	}

	#build(): ManagedRuntime.ManagedRuntime<StoreServices | R, never> {
		const sql = SqliteClient.layer({ storage: this.ctx.storage });
		const leases = new Map<string, number>();

		const host = Layer.succeed(
			Host,
			Host.of({
				broadcast: (eventFor) => this.#broadcast(eventFor),
				broadcastTo: (principals, admits, eventFor) =>
					this.#broadcastTo(principals, admits, eventFor),
				tell: (reader, event) => this.#tell(reader, event),
				regrouped: (people) => this.#regrouped(people),
				wake: (askId) => this.#wake(askId),
				leave: (call) => this.#leave(call),
				waiters: (askId) => this.#waiters(askId).length,
				due: (job, at) => this.#alarm.due(job, at),
				arm: (job, at) => this.#alarm.arm(job, at),
				rolledBack: Effect.sync(() => this.#alarm.rolledBack()),
				leases,
				ref: this.#kind.ref,
				owner: this.#kind.owner,
				searched: this.#kind.searched,
			}),
		);

		const services = Layer.mergeAll(
			AskStore.layer,
			MarkStore.layer,
			UploadStore.layer,
			TicketStore.layer,
			IdentityStore.layer,
			RelayStore.layer,
			OutboxStore.layer,
			this.#kind.layer,
			migrations(this.#kind.searched),
		).pipe(Layer.provide(sql), Layer.merge(host), Layer.merge(loggerLayer(CORE)), Layer.orDie);

		const clock = this.clock();

		return ManagedRuntime.make(
			clock === undefined
				? services
				: services.pipe(Layer.provideMerge(Layer.succeed(Clock.Clock, clock))),
		);
	}

	/**
	 * Deletes everything the store holds and closes the inboxes watching it. It carries on as an
	 * empty store, knowing nothing of itself: its schema is applied afresh before it takes another
	 * request. An agent waiting on an ask it held has its wait socket closed, and when it reconnects is
	 * refused as `SpaceErasing` while the store can't learn whose it is, as while its person's
	 * removal is under way, or finds the ask gone.
	 */
	async erase(): Promise<void> {
		await this.ctx.blockConcurrencyWhile(async () => {
			for (const socket of this.ctx.getWebSockets()) {
				try {
					socket.close(1000, "The space was erased.");
				} catch {
					// Already closing.
				}
			}

			this.#inboxes = undefined;
			const erased = this.#runtime;
			await this.ctx.storage.deleteAll();
			this.forget();
			this.#runtime = this.#build();
			this.#alarm = this.#newAlarm();
			await this.#runtime.runPromise(Effect.void);
			await erased.dispose();
		});
	}

	/**
	 * For a while after a deploy, an active space can go on running the code it started with while a
	 * newer Worker calls it. Called by newer code, from a later build or writing a later revision of
	 * the contract, it refuses, running nothing, and restarts onto that code a moment later, once the
	 * refusal is on its way; whatever reaches it until then is refused the same way. A caller retries
	 * what was refused. A call that reaches it as it restarts is rejected with `RESTART_REASON`, and
	 * may have run, so a caller retries that only where running it twice is safe. Older code calling a
	 * newer space carries on, its arguments read as this code reads them.
	 */
	#outdatedFor(
		caller:
			| { readonly revision?: number | undefined; readonly build?: string | undefined }
			| undefined,
	): boolean {
		const newer =
			(caller?.revision ?? REVISION) > REVISION || isLater(caller?.build, this.#ownBuild);

		if (!this.#restarting && !newer) {
			return false;
		}

		if (!this.#restarting) {
			this.#restarting = true;
			setTimeout(() => this.ctx.abort(RESTART_REASON), RESTART_DELAY_MS);
		}

		return true;
	}

	/**
	 * Runs one of the store's operations on the arguments it decodes them to, and answers with its
	 * Exit, encoded for the trip back. The operation runs as the envelope's reader reads this store.
	 */
	async call(
		method: OperationName,
		args: ReadonlyArray<unknown>,
		envelope: CallEnvelope,
	): Promise<ExitJson> {
		if (this.#outdatedFor(envelope)) {
			return encodeExit(Exit.fail(new Outdated()));
		}

		const operations = this.#kind.operations;

		if (!Object.hasOwn(operations, method)) {
			return encodeExit(Exit.die(new Error(`No operation ${method}`)));
		}

		try {
			await this.admit(envelope.store, envelope.learns !== false);
		} catch (error) {
			// A store that can't join the registry, while its workspace is erased or its person
			// removed, refuses as itself, so the caller can tell that refusal from a fault.
			// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
			return encodeExit(error instanceof SpaceErasing ? Exit.fail(error) : Exit.die(error));
		}

		// SAFETY: `method` is an operation the table holds (`Object.hasOwn` above), and the arguments
		// it runs on are the ones `readArguments` decoded for that operation, by its own schema.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- an operation found by name runs on the arguments read for that name, a pairing the table's string index loses; typing the table by name would change the published Store constructor's type
		const operation = operations[method] as (
			...args: ReadonlyArray<unknown>
		) => Effect.Effect<unknown, SpaceFailure, Runs<R>>;

		return encodeExit(
			await this.#runtime.runPromiseExit(
				Effect.flatMap(this.reading(envelope.reader), (reader) =>
					this.#readAs(
						Effect.flatMap(readArguments(method, args), (read) => operation(...read)),
						reader,
					),
				),
			),
		);
	}

	/**
	 * Runs `effect`, all that one of the store's entry points other than `call` and `alarm` does, as
	 * one fiber, and says how it came out. Nothing it fails with leaves it: what failed is logged here,
	 * once, with its whole Cause, so the line counts every failure it holds (`loopback.failures`). A
	 * failure the platform says may be tried again, by any defect the Cause holds (`retryable`), is a
	 * warning, and anything else an error, each written as `lines` says. One only interrupted, as the
	 * store's erasure interrupts everything its old runtime runs, is not logged.
	 */
	async #enter<A, E>(
		effect: Effect.Effect<A, E, StoreServices | R>,
		lines: EntryLines,
	): Promise<Entered<A>> {
		const exit = await this.#runtime.runPromiseExit(effect);

		if (Exit.isSuccess(exit)) {
			return { ended: "answered", value: exit.value };
		}

		if (Cause.hasInterruptsOnly(exit.cause)) {
			return { ended: "interrupted" };
		}

		if (retryable(exit.cause)) {
			write.warn(...lines.retryable, {}, exit.cause);

			return { ended: "retryable" };
		}

		write.error(...lines.failed, {}, exit.cause);

		return { ended: "failed" };
	}

	/**
	 * Accepts a WebSocket: an inbox's event socket, opened with a ticket this store issued and sent
	 * the store as its reader sees it, or an agent's wait on one turn of an ask
	 * (`/wait/<askId>/<afterSeq>`), which is only ever sent the reply frame. Nothing it fails with
	 * leaves it: it runs as one of the store's entry points (`#enter`), which logs what failed, once,
	 * and answers with what says nothing of it, which the core hands on as it hands on any refusal of a
	 * socket. A failure the platform says may be tried again (`platformRetryable`), as a reset of the
	 * store by a storage operation that ran past its timeout, whether it surfaced as itself or through
	 * the store's SQL (`StorageFailed`), is a warning, answered with a 503 asking for a retry; anything
	 * else an error, answered with a 500.
	 * One the store's erasure interrupted is answered with a 503 too, unlogged: tried again, it reaches
	 * the store as the erasure left it.
	 */
	override async fetch(request: Request): Promise<Response> {
		const opened = await this.#enter(this.#open(request), OPENING);

		switch (opened.ended) {
			case "answered":
				return opened.value;
			case "interrupted":
				return retrySoon("This store was erased as it opened the socket. Try again.");
			case "retryable":
				return retrySoon("This store was reset. Try again.");
			case "failed":
				return socketFailed();
		}
	}

	/** Opens the socket `fetch` was asked for, or refuses it. */
	#open(request: Request): Effect.Effect<Response, never, StoreServices | R> {
		return Effect.gen({ self: this }, function* () {
			if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
				return new Response("Expected a WebSocket upgrade.", { status: 426 });
			}

			// The inbox or the Worker reconnects, by then to the space on the new code.
			const revision = request.headers.get(REVISION_HEADER);

			const handedBy = {
				revision: revision === null ? undefined : Number(revision),
				build: request.headers.get(BUILD_HEADER) ?? undefined,
			};

			if (this.#outdatedFor(handedBy)) {
				return retrySoon("This space is restarting onto newer code.");
			}

			yield* this.ready();
			const url = new URL(request.url);
			const waiting = WAIT_PATH.exec(url.pathname);
			// A wait names its store as a call does, and is admitted as one is, but never makes the store
			// learn whose it is: it waits on an ask the store holds, which only a store that knows does.
			// One that doesn't, erased with its person or its workspace, refuses it, registering no one.
			const store = request.headers.get(STORE_HEADER);

			if (waiting !== null && store !== null && (yield* this.#refusesWait(store))) {
				return new Response("This store is being erased.", { status: ERASING_STATUS });
			}

			if (waiting === null) {
				return yield* this.#acceptInbox(request);
			}

			return yield* this.#acceptWait(
				decodeURIComponent(waiting[1] ?? ""),
				Number(waiting[2]),
				url.searchParams.get("call") ?? undefined,
			);
		});
	}

	/**
	 * Admits a wait as a call is admitted (`admit`), for the store its request names, `store`, as the
	 * core's client wrote it, never making the store learn whose it is: true when the store refuses it
	 * as `SpaceErasing`. Anything else that fails is a defect of the socket's.
	 */
	#refusesWait(store: string): Effect.Effect<boolean> {
		return Effect.promise(async () => {
			// SAFETY: the header is the store as the core's client wrote it into the wait's request, a
			// call envelope's store, as JSON.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the wait's store is read as the core wrote it: decoding it would refuse, in words of its own, a header `admit` reads as it came today
			await this.admit(JSON.parse(store) as CallEnvelope["store"], false);

			return false;
		}).pipe(
			Effect.catchDefect((defect) =>
				// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
				defect instanceof SpaceErasing ? Effect.succeed(true) : Effect.die(defect),
			),
		);
	}

	/**
	 * Accepts an inbox's event socket for whoever its ticket, `?ticket=`, was issued to: this store
	 * spends it here, and refuses a ticket it did not issue, one already spent and one past its
	 * minute. The socket keeps who it is for and the principals they hold, the groups this store
	 * finds them in among them, so every change after its first frame, the store's page as they see
	 * it, read as them, reaches it only when they may see the ask.
	 *
	 * Reading that page waits on the people's stores, in the workspace's store, and what is sent its
	 * person meanwhile is kept for it (`#accepting`) and sent once it is held, after its first frame,
	 * but for a change to an ask the first frame has a later copy of (`coveredBy`). One whose
	 * person's groups changed meanwhile is closed instead, as an open socket would have been, and so
	 * is one sent more than it keeps: each reconnects and starts afresh.
	 */
	#acceptInbox(request: Request): Effect.Effect<Response, never, StoreServices | R> {
		return Effect.gen({ self: this }, function* () {
			const secret = new URL(request.url).searchParams.get("ticket");

			if (secret === null) {
				return ticketRefused();
			}

			const redeemed = yield* redeemTicket(secret).pipe(
				Effect.map(({ actorId }) => actorId),
				Effect.catchTag("TicketInvalid", () => Effect.succeed(undefined)),
			);

			if (redeemed === undefined) {
				return ticketRefused();
			}

			const regroups = this.#regroups.get(redeemed) ?? 0;

			// Counted before it is asked: a removal that begins after this is a regroup, which closes it.
			if (yield* this.refusesInbox(redeemed)) {
				return ticketRefused();
			}

			const reader: Me = { id: redeemed, groups: yield* this.groupsOf(redeemed) };

			const accepting: Accepting = {
				reader,
				principals: readerPrincipals(reader),
				frames: [],
				chars: 0,
				overflowed: false,
			};

			this.#accepting.add(accepting);

			return yield* this.#hand(request, accepting, regroups).pipe(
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
	 * reader sees it, with what was sent their person meanwhile after it (`#acceptInbox`). Their
	 * person's groups counted `regroups` changes as the accept began.
	 */
	#hand(
		request: Request,
		accepting: Accepting,
		regroups: number,
	): Effect.Effect<Response, never, StoreServices | R> {
		const { reader } = accepting;

		// Read the store first: a socket is only accepted once there is something to send it.
		return Effect.map(this.#readAs(snapshot(this.#kind.page), reader), (current) => {
			const inboxes = this.#byPrincipal();
			const { 0: client, 1: server } = new WebSocketPair();
			this.ctx.acceptWebSocket(server);

			const accepted: Inbox = {
				kind: "inbox",
				revision: REVISION,
				build: this.#ownBuild ?? null,
				actor: reader.id,
				principals: accepting.principals,
			};

			server.serializeAttachment(accepted);
			this.#hold(inboxes, server, accepted.principals);
			const first: ServerEvent = { type: "snapshot", snapshot: current };
			sendQuietly(server, JSON.stringify(first));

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

	/**
	 * Accepts an agent's wait on an ask, counted from then on as an agent waiting on it. A wait whose
	 * reply is already there is woken at once. While the space holds nothing but wait sockets it can
	 * hibernate: a reply wakes it, and it wakes the waiters.
	 *
	 * A wait for a named blocking call, `call` (a hash of who called and the name), is also tagged
	 * with it, so the call's cancel reaches it. One whose call was cancelled already, before its wait
	 * opened, is told so at once. It is tagged before it is checked, so a cancel that lands meanwhile
	 * finds it either way. The core opens a wait for the person whose store it is, as whom it runs.
	 */
	#acceptWait(
		askId: string,
		afterSeq: number,
		call?: string,
	): Effect.Effect<Response, never, StoreServices | R> {
		return Effect.gen({ self: this }, function* () {
			const { 0: client, 1: server } = new WebSocketPair();
			this.ctx.acceptWebSocket(server, [
				waitTag(askId),
				...(call === undefined ? [] : [callTag(call)]),
			]);

			const accepted: Accepted = {
				kind: "wait",
				askId,
				revision: REVISION,
				build: this.#ownBuild ?? null,
			};

			server.serializeAttachment(accepted);

			// Never handed over, so never counted as an agent waiting.
			const unstarted = Effect.sync(() => {
				try {
					server.close(1000, "No wait was started.");
				} catch {
					// Closing already, as the store's erasure closes every socket.
				}
			});

			const started = yield* this.#asItsOwn(
				startWaiting(askId, afterSeq).pipe(
					Effect.catchTag("AskNotFound", () => Effect.succeed("missing" as const)),
				),
			).pipe(Effect.onError(() => unstarted));

			if (started === "missing") {
				yield* unstarted;

				return new Response("No such ask.", { status: 404 });
			}

			if (call !== undefined && (yield* callCancelled(call))) {
				server.send(LEFT_FRAME);
			} else if (started) {
				server.send(REPLY_FRAME);
			}

			return new Response(null, { status: 101, webSocket: client });
		});
	}

	/**
	 * Wakes for the earliest of its jobs, and runs each that is due, as one fiber of the store's
	 * runtime. A job that dies is logged and due again (`Alarm`). Anything else that fails, as its
	 * storage, is logged here, once, with its whole Cause, so the line counts every failure it holds
	 * (`loopback.failures`), and the alarm set again for a while later (`Alarm.retry`), as a job that
	 * died is, rather than thrown: the runtime records a throw as an uncaught exception, and stops
	 * trying after a few. One only interrupted, as the store's erasure interrupts everything its old
	 * runtime runs, is set again the same way, and not logged. Only an alarm that can't be set again,
	 * its storage failing that too, is thrown, as `AlarmFailed`, which says nothing of it, for the
	 * runtime to try again.
	 */
	override async alarm(): Promise<void> {
		const exit = await this.#runtime.runPromiseExit(
			Effect.andThen(this.ready(), () => this.#alarm.fire()),
		);

		if (Exit.isSuccess(exit)) {
			return;
		}

		if (!Cause.hasInterruptsOnly(exit.cause)) {
			write.error(EVENTS.alarmFailed, "A store's alarm failed, and is tried again", {}, exit.cause);
		}

		try {
			// Outside the store's runtime, which may be what failed: setting it needs nothing of it.
			await Effect.runPromise(this.#alarm.retry());
		} catch {
			throw new AlarmFailed();
		}
	}

	/**
	 * Inboxes and waiting Workers only send keep-alive pings, which the auto-response answers without
	 * waking us.
	 */
	override async webSocketMessage(): Promise<void> {}

	/**
	 * A socket closed. An inbox's is no longer sent changes. A wait's closing is what tells inboxes
	 * its agent has stopped waiting, as the store's own person, whose agent it was. It runs as one of
	 * the store's entry points (`#enter`): what fails is logged once, and nothing is thrown to the
	 * runtime, which would record it as an uncaught exception.
	 */
	override async webSocketClose(socket: WebSocket, code: number, reason: string): Promise<void> {
		// Completes the close on compatibility dates before automatic replies to a close (2026-04-07).
		try {
			socket.close(code, reason);
		} catch {
			// Already closed.
		}

		const accepted = attachmentOf(socket);

		if (accepted?.kind !== "wait") {
			if (this.#inboxes !== undefined) {
				this.#release(this.#inboxes, socket, isInbox(accepted) ? accepted.principals : undefined);
			}

			return;
		}

		const { askId } = accepted;

		await this.#enter(
			// As the store's own person, whom `ready` finds: `#asItsOwn` reads them as it's called.
			Effect.andThen(this.ready(), () => this.#asItsOwn(stopWaiting(askId))),
			CLOSING,
		);
	}

	/**
	 * The inbox sockets open on this store, under each principal they hold: kept as they are
	 * accepted and closed, and built from the sockets' attachments on first use after a wake. An
	 * inbox socket that other code accepted is closed as it is found, so it reconnects onto this
	 * code: one accepted before sockets kept who they are for is never sent a change otherwise.
	 */
	#byPrincipal(): Map<string, Set<WebSocket>> {
		if (this.#inboxes !== undefined) {
			return this.#inboxes;
		}

		const inboxes = new Map<string, Set<WebSocket>>();
		this.#inboxes = inboxes;

		for (const socket of this.ctx.getWebSockets()) {
			const attached = attachmentOf(socket);

			if (attached?.kind === "wait" || socket.readyState !== WebSocket.READY_STATE_OPEN) {
				continue;
			}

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

	/** Closes an inbox socket that other code accepted: it reconnects, onto this code. */
	#reconnect(socket: WebSocket) {
		try {
			socket.close(RECONNECT_ONTO_NEW_CODE, "Loopback was updated.");
		} catch {
			// Already closing.
		}
	}

	/** The wait sockets open on an ask. One closing is no longer counted. */
	#waiters(askId: string): Array<WebSocket> {
		return this.ctx
			.getWebSockets(waitTag(askId))
			.filter((socket) => socket.readyState === WebSocket.READY_STATE_OPEN);
	}

	/** Sends every agent waiting on the ask the reply frame. */
	#wake(askId: string): Effect.Effect<void> {
		return Effect.sync(() => {
			for (const socket of this.#waiters(askId)) {
				try {
					socket.send(REPLY_FRAME);
				} catch {
					// A socket that is closing misses the frame; its agent's next wait finds the reply.
				}
			}
		});
	}

	/** Tells every wait of the named blocking call `call` that its caller cancelled it. */
	#leave(call: string): Effect.Effect<void> {
		return Effect.sync(() => {
			for (const socket of this.ctx.getWebSockets(callTag(call))) {
				try {
					socket.send(LEFT_FRAME);
				} catch {
					// A socket that is closing has stopped waiting already.
				}
			}
		});
	}

	/**
	 * Whether a socket was accepted by other code than this, by what it keeps. A hibernated socket
	 * stays open while its space moves onto new code, so an inbox could go on hearing frames its page
	 * can't read, and never learn that Loopback was updated.
	 */
	#acceptedByOther(attached: Accepted | null): boolean {
		return attached?.revision !== REVISION || attached.build !== (this.#ownBuild ?? null);
	}

	/**
	 * Sends an ask's change to the inbox sockets that may see the ask: those held under one of its
	 * principals (`principalsOf`) whose reader `permissionsOf` lets see it, as its own person is to
	 * hear it (`#broadcastTo`). Wait sockets hear only the reply frame.
	 */
	#broadcast(eventFor: (reader: string | undefined) => AskEvent): Effect.Effect<void> {
		return Effect.suspend(() => {
			const { ask } = eventFor(undefined);

			return this.#broadcastTo(
				principalsOf(ask),
				(reader) => permissionsOf(ask, reader).see,
				eventFor,
			);
		});
	}

	/**
	 * Sends `eventFor(actor)` to the inbox sockets held under one of `principals` whose reader
	 * `admits`, each once, and keeps it for each such socket being accepted (`#keep`). `eventFor` is
	 * asked once for each person, and each event it answers is written once, so the people it gives
	 * one event, those with no marks of their own, share one frame. One whose socket other code
	 * accepted is closed instead: it reconnects onto this code, and hears from the server that it is
	 * newer.
	 */
	#broadcastTo(
		principals: ReadonlyArray<string>,
		admits: (reader: Me) => boolean,
		eventFor: (actor: string) => ServerEvent,
	): Effect.Effect<void> {
		return Effect.sync(() => {
			const events = new Map<string, ServerEvent>();
			const frames = new Map<ServerEvent, string>();

			const written = (actor: string) => {
				let event = events.get(actor);

				if (event === undefined) {
					event = eventFor(actor);
					events.set(actor, event);
				}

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
					const attached = attachmentOf(socket);
					const inbox = isInbox(attached) ? attached : undefined;

					if (inbox === undefined || this.#acceptedByOther(attached)) {
						this.#release(inboxes, socket, inbox?.principals);
						this.#reconnect(socket);
						continue;
					}

					if (!admits(readerOf(inbox))) {
						continue;
					}

					sendQuietly(socket, written(inbox.actor).frame);
				}
			}

			const wanted = new Set(principals);

			for (const accepting of this.#accepting) {
				if (!accepting.principals.some((principal) => wanted.has(principal))) {
					continue;
				}

				if (admits(accepting.reader)) {
					this.#keep(accepting, written(accepting.reader.id));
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
	#regrouped(people: ReadonlyArray<string>): Effect.Effect<void> {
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
		this.#release(inboxes, socket, principals);

		try {
			socket.close(START_AFRESH, reason);
		} catch {
			// Already closing.
		}
	}

	/**
	 * Sends the event to the inbox sockets opened for the person `reader` names, and to no other, and
	 * keeps it for each of theirs being accepted (`#keep`). One whose socket other code accepted is
	 * closed instead, as `#broadcastTo` does.
	 */
	#tell(reader: string, event: ServerEvent): Effect.Effect<void> {
		return Effect.sync(() => {
			const frame = JSON.stringify(event);
			const inboxes = this.#byPrincipal();

			for (const socket of inboxes.get(personPrincipal(reader)) ?? []) {
				const attached = attachmentOf(socket);
				const inbox = isInbox(attached) ? attached : undefined;

				if (inbox === undefined || this.#acceptedByOther(attached)) {
					this.#release(inboxes, socket, inbox?.principals);
					this.#reconnect(socket);
					continue;
				}

				if (inbox.actor !== reader) {
					continue;
				}

				sendQuietly(socket, frame);
			}

			for (const accepting of this.#accepting) {
				if (accepting.reader.id === reader) {
					this.#keep(accepting, { event, frame });
				}
			}
		});
	}
}

/** The name of the workspace whose store this is, as far as the store knows on this wake. */
interface KnownSpace {
	space: string | undefined;
}

/**
 * How the workspace's store reaches its people's stores, for someone their asks are shared with: by
 * the workspace's name and the person, made at the deployment's location, called as this code,
 * reading as `reader`. A store that doesn't know its own name yet reaches none: a call needing one
 * dies.
 *
 * Each call names its person as the owner of an ask, or of an upload. One whose store refuses it as
 * `SpaceErasing`, as theirs can no longer be reached while their removal or the workspace's erasure
 * is under way, is answered as the person's asks are to anyone once they are gone: no ask, and no
 * upload, which the caller answers 404; and a page leaves their asks out.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the env the published stores take as unknown, handed on as it came: a narrower type here takes an assertion, or a check that would refuse an env the stores read today
const ownersOf = (ctx: DurableObjectState, env: unknown, known: KnownSpace) =>
	Layer.succeed(
		Owners,
		Owners.of({
			of: (person, reader) => {
				const space = known.space;

				// SAFETY: a deployment's Worker exports the people's stores as Person, as the core's does,
				// and the runtime binds each Durable Object class a Worker exports in its ctx.exports.
				const namespace = (
					ctx.exports as { readonly Person: DurableObjectNamespace<Store<unknown>> }
				).Person;

				const owner = personClient(
					() => {
						if (space === undefined) {
							throw new Error(
								"The workspace's store reached a person's store before it knew its own name.",
							);
						}

						return storeStub(namespace, personName(space, person), locationOf(env));
					},
					{
						revision: REVISION,
						build: buildOf(env),
						reader,
						store: { space: space ?? "", person },
						// An owner's store holds the asks shared from it only once it knows whose it is.
						learns: false,
					},
				);

				return {
					findMany: (ids) =>
						owner.findMany(ids).pipe(Effect.catchTag("SpaceErasing", () => Effect.succeed([]))),
					get: (askId) =>
						owner
							.get(askId)
							.pipe(Effect.catchTag("SpaceErasing", () => Effect.fail(new AskNotFound({ askId })))),
					reply: (askId, answer, by) =>
						owner
							.reply(askId, answer, by)
							.pipe(Effect.catchTag("SpaceErasing", () => Effect.fail(new AskNotFound({ askId })))),
					findUpload: (uploadId) =>
						owner
							.findUpload(uploadId)
							.pipe(Effect.catchTag("SpaceErasing", () => Effect.fail(new UploadNotFound()))),
				};
			},
		}),
	);

/**
 * A workspace's own store, named by the workspace: the registry of its people's stores, its groups,
 * and the pointers to the asks its people share, by which it lists them for each reader and reaches
 * them in their stores. It holds no asks of its own. Its ref is its object id.
 *
 * It learns its name from its first call by name, as a person's store does, and records it, which
 * every later wake reads: its sockets, opened by ref, need it to reach its people's stores. It
 * takes calls that name no store, by ref, as well. A call naming another store is a defect, and
 * runs nothing. It finds each call's reader's groups itself (RV-28).
 */
export class Space extends Store<
	PeopleStore | GroupStore | SharedStore | SharedMarkStore | Owners
> {
	readonly #known: KnownSpace;

	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- published: a deployment's env is the deployment's to type, and its own subclass may pass it on as unknown, which a narrower type here would refuse
	constructor(ctx: DurableObjectState, env: unknown) {
		const known: KnownSpace = { space: undefined };
		super(ctx, env, {
			operations: spaceOperations,
			layer: Layer.mergeAll(
				PeopleStore.layer,
				GroupStore.layer,
				SharedStore.layer,
				SharedMarkStore.layer,
				ownersOf(ctx, env, known),
			),
			ref: ctx.id.toString(),
			owner: () => undefined,
			searched: false,
			page: sharedPage,
		});
		this.#known = known;
	}

	/** Reads which workspace's store this is, once a wake, when it has been recorded. */
	protected override ready(): Effect.Effect<void, never, IdentityStore> {
		return Effect.gen({ self: this }, function* () {
			if (this.#known.space !== undefined) {
				return;
			}

			const recorded = yield* (yield* IdentityStore).read;

			if (Option.isSome(recorded) && recorded.value.person === undefined) {
				this.#known.space = recorded.value.space;
			}
		});
	}

	/**
	 * Learns which workspace's store this is from its first call by name, recording it, and refuses a
	 * call meant for another store. A call by ref, which names none, is served as it comes. It
	 * registers no one, so whether the call may make a person's store learn is no concern of it.
	 */
	protected override async admit(store: CallEnvelope["store"], _learns: boolean): Promise<void> {
		await this.run(this.ready());

		if (store === undefined) {
			return;
		}

		if (this.#known.space === undefined && store.person === undefined) {
			const { space } = store;
			await this.run(
				Effect.gen(function* () {
					yield* (yield* IdentityStore).record({ space });
				}),
			);
			this.#known.space = space;
		}

		if (store.space !== this.#known.space || store.person !== undefined) {
			const known = JSON.stringify({ space: this.#known.space });
			throw new Error(`A call meant for ${JSON.stringify(store)} reached the store of ${known}.`);
		}
	}

	protected override forget(): void {
		this.#known.space = undefined;
	}

	protected override groupsOf(
		person: string,
	): Effect.Effect<ReadonlyArray<string>, never, GroupStore> {
		return groupsIn(person);
	}

	/** Someone whose removal has begun is refused, as their reconnect is at the gate. */
	protected override refusesInbox(person: string): Effect.Effect<boolean, never, PeopleStore> {
		return Effect.gen(function* () {
			return yield* (yield* PeopleStore).removing(person);
		});
	}

	/**
	 * The call's reader, in the groups this store finds them in now, whatever the call said, read
	 * from its groups as a socket's accept reads them (`groupsOf`).
	 */
	protected override reading(reader: Me): Effect.Effect<Me, never, GroupStore> {
		return Effect.map(groupsIn(reader.id), (groups) => ({ id: reader.id, groups }));
	}
}

/** The groups a person is in, as the workspace's store keeps them. */
const groupsIn = (person: string) =>
	Effect.gen(function* () {
		return yield* (yield* GroupStore).groupsOf(person);
	});
