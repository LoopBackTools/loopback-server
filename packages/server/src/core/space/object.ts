import { SqliteClient } from "@effect/sql-sqlite-do";
import { BUILD_HEADER, problem, readRevision, REVISION_HEADER } from "@loopbacktools/contract";
import type { Ask, List, Me, Paused, Position } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { DurableObject } from "cloudflare:workers";
import { Cause, Clock, Effect, Exit, Layer, ManagedRuntime, Option, Predicate } from "effect";
import type { Context } from "effect";
import type { SqlClient } from "effect/sql";
import { EVENTS } from "../../log/events.ts";
import type { Event } from "../../log/events.ts";
import { log, loggerLayer, SafeMessage } from "../../log/index.ts";
import { CORE } from "../../log/server.ts";
import type { Attention } from "../domain/attention.ts";
import { closedAt } from "../domain/ends.ts";
import type { SocketEnd } from "../domain/ends.ts";
import type { AskEvents } from "../domain/events.ts";
import type { Paged } from "../domain/pages.ts";
import { Reader, StoreOwner } from "../domain/reader.ts";
import type { Reading } from "../domain/reader.ts";
import { readArguments } from "./arguments.ts";
import { sharedPage } from "./audience.ts";
import { migrations } from "./migrations.ts";
import { Alarm } from "./alarm.ts";
import type { AlarmJob } from "./alarm.ts";
import { GroupStore, PeopleStore, RoomLeaves } from "./groups-store.ts";
import { snapshot } from "./operations.ts";
import { AttentionStore, attentionJob, DRAIN_BUDGET_MS, drainAttention } from "./attention.ts";
import { IdentityStore } from "./outbox-store.ts";
import { pausedShared } from "./paused-feed.ts";
import { PauseWords } from "./pauses.ts";
import { leavesJob } from "./rooms.ts";
import { buildOf, isOlder, Outdated, platformRetryable, restarter } from "../../restart.ts";
import type { Calling } from "../../restart.ts";
import { locationOf, StoreRuntime, storeStub } from "../../runtime.ts";
import { answerClose } from "../../sockets.ts";
import {
	encodeExit,
	ERASING_STATUS,
	personClient,
	personName,
	RESTART_REASON,
	STORE_HEADER,
} from "./rpc.ts";
import type { CallEnvelope, ExitJson, OperationName, SpaceFailure, StoreRpc } from "./rpc.ts";
import { AskNotFound, SpaceErasing, UploadNotFound } from "../domain/errors.ts";
import { Host, Owners } from "./services.ts";
import { SharedMarkStore, SharedStore } from "./shared-store.ts";
import { attachmentOf, Inboxes, spendTicket, ticketRefused } from "./sockets.ts";
import { Transactions } from "./storage.ts";
import { TicketStore } from "./store.ts";
import type { RoomPass } from "./store.ts";
import { spaceOperations } from "./tables.ts";
import { WAIT_PATH } from "./waits.ts";

/** The store's writer, for what it logs outside Effect, at its entry points. */
const write = log(CORE);

/** The name of the store's alarm job that closes its inbox sockets that have ended. */
const SOCKETS_JOB = "sockets";

/**
 * What a store's alarm that failed, and couldn't be set again, throws to the runtime, which tries it
 * again: fixed text alone, with no cause, so what the runtime records of it holds nothing of what
 * failed, which the store logged, why it couldn't be set again included.
 */
class AlarmFailed extends Error {
	static readonly [SafeMessage] = "A store's alarm failed. The store logged why.";
	override readonly name = "AlarmFailed";
	constructor() {
		super(AlarmFailed[SafeMessage]);
	}
}

/**
 * What a call dies of when the store can't encode its answer, as an operation that answered with
 * something JSON can't carry: fixed text, so nothing the answer held crosses the store's RPC, in
 * the defect the core logs or the error its caller is told. The store logged why, where it
 * happened.
 */
class AnswerUnencodable extends Error {
	static readonly [SafeMessage] = "A store couldn't encode its answer. The store logged why.";
	override readonly name = "AnswerUnencodable";
	constructor() {
		super(AnswerUnencodable[SafeMessage]);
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
	Response.json(problem("server.defect", "The store couldn't open the socket."), { status: 500 });

/**
 * What `call` answers with: the Exit of the operation `method`, encoded for the trip back. One the
 * store can't encode, as an answer holding something JSON can't carry, is logged here, where it
 * happened, with what failed and never the encoder's message, whatever that says, so no content of
 * the answer reaches a log (the encoder in use doesn't quote it, but that is its choice), and the
 * call dies of `AnswerUnencodable` instead, which the core reads as a call that died. It never
 * leaves the store as a rejection, which the core would take for a store that never answered.
 */
const answerOf = (method: OperationName, exit: Exit.Exit<unknown, Outdated | SpaceFailure>) => {
	try {
		return encodeExit(exit);
	} catch (error) {
		write.error(
			EVENTS.answerUnencodable,
			"A store couldn't encode its answer to a call, so the call died",
			{ "loopback.operation": method },
			error,
		);

		return encodeExit(Exit.die(new AnswerUnencodable()));
	}
};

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

/** No one in particular: the workspace's store's own reader, as it reads itself. */
const NO_ONE: Me = { id: "", groups: [] };

/**
 * What both kinds of store run with: the passes onto their event sockets, whose store they are, the
 * people their moves owe the attention port, their storage transactions, and the object hosting
 * them. What only a person's store holds, its asks and all that goes with them, is its kind's own
 * (`StoreKind.layer`), which the workspace's store never has.
 */
export type StoreServices = TicketStore | IdentityStore | AttentionStore | Transactions | Host;

/** What a store's effects run in: its services, built over its storage. */
type Runtime<R> = ManagedRuntime.ManagedRuntime<StoreServices | R, never>;

/**
 * The ports a host gives a store (`withPorts`): a layer serving the ask-events port, the attention
 * port, or both, and nothing that needs anything. A store reads each as it may be there
 * (`Effect.serviceOption`), and one given none writes nothing down for either.
 */
export type HostPorts =
	| Layer.Layer<AskEvents>
	| Layer.Layer<Attention>
	| Layer.Layer<AskEvents | Attention>;

/**
 * The ports as a store's layers merge them: a layer serving either port or both is one serving
 * nothing more than its kind's own, as a layer serving more serves less.
 */
export const portsLayer = (ports: HostPorts): Layer.Layer<never> => ports;

/**
 * What everything a store runs needs: every store's services, its kind's own `R`, and who reads its
 * asks, in the store of which person, which each run provides.
 */
export type Runs<R> = StoreServices | R | Reader | StoreOwner;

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
	/**
	 * Whose of the asks an inbox socket follows are paused, as its first frame says to its reader: in
	 * a person's store, its own person's; in the workspace's, those of whoever shares asks with the
	 * reader.
	 */
	readonly paused: Effect.Effect<
		ReadonlyArray<Paused>,
		never,
		StoreServices | R | Reader | StoreOwner
	>;
	/**
	 * How it takes an agent's wait on one of its asks, and hears that wait close, each run as the
	 * store's own person: a person's store does (`Waits`). The workspace's store, which holds no
	 * asks, has none, and answers a wait as it answers one on an ask it doesn't hold.
	 */
	readonly waits?: WaitSockets<R>;
	/**
	 * How it admits a socket to one of its threads' rooms, each a facet of it, and ends them as it is
	 * erased: a person's store does (`rooms.ts`). The workspace's store, which holds no threads,
	 * issues no pass onto a room, and refuses one as it refuses any pass it didn't issue.
	 */
	readonly rooms?: RoomSockets<R>;
}

/** How a kind of store keeps its threads' rooms (`StoreKind.rooms`). */
export interface RoomSockets<R> {
	/**
	 * Admits a socket to the room a pass the store issued and has spent is onto, for `person`, whom
	 * it was issued to, until it ends at `until`, as the store's own person: the room's answer, or
	 * none for a pass that admits no one now, which the store refuses.
	 */
	readonly admit: (
		request: Request,
		person: string,
		pass: RoomPass,
		until: SocketEnd,
	) => Effect.Effect<Response | undefined, never, Runs<R>>;
	/**
	 * Deletes the rooms that are finished and owed it, as the store's erasure begins, while it still
	 * takes calls: however many there are, they don't hold it up. Never fails: what it leaves is
	 * `erase`'s.
	 */
	readonly beforeErase: Effect.Effect<void, never, StoreServices | R>;
	/**
	 * Deletes every room still live or owed, before the store's storage is erased, calling none: one
	 * it can't delete fails it. The store takes no other call meanwhile.
	 */
	readonly erase: Effect.Effect<void, never, StoreServices | R>;
}

/** How a kind of store keeps the waits of the agents blocked on its asks (`StoreKind.waits`). */
export interface WaitSockets<R> {
	/** Accepts a wait on turn `afterSeq` of an ask, for the named blocking call `call`, if any. */
	readonly accept: (
		askId: string,
		afterSeq: number,
		call: string | undefined,
	) => Effect.Effect<Response, never, Runs<R>>;
	/** A wait on the ask closed. */
	readonly closed: (askId: string) => Effect.Effect<void, never, Runs<R>>;
}

/**
 * The hooks a store's kind overrides, and the runner they use, each named by a symbol rather than
 * by text: a binding names a call by text, so no holder of a store's stub can call one, as it can
 * call a method TypeScript calls protected, which is a method on the prototype like any other
 * (SC-RPC-4). A kind overrides one as `protected override [readyHook]()`, and reaches the one it
 * overrides as `super[readyHook]()`.
 */
export const jobsHook: unique symbol = Symbol("Store.jobs");
export const admitHook: unique symbol = Symbol("Store.admit");
export const readyHook: unique symbol = Symbol("Store.ready");
export const forgetHook: unique symbol = Symbol("Store.forget");
export const groupsOfHook: unique symbol = Symbol("Store.groupsOf");
export const refusesInboxHook: unique symbol = Symbol("Store.refusesInbox");
export const readingHook: unique symbol = Symbol("Store.reading");
export const runInStore: unique symbol = Symbol("Store.run");
export const aloneInStore: unique symbol = Symbol("Store.alone");
export const erasingHook: unique symbol = Symbol("Store.erasing");
export const clockHook: unique symbol = Symbol("Store.clock");

/** How long the store hands its hints over as it erases itself, in ms (`drainAttention`). */
export const drainBudgetHook: unique symbol = Symbol("Store.drainBudget");

/**
 * A store: what its kind keeps, the passes onto its event socket, and the inboxes watching it.
 * Everything it does is an operation of its kind, served through `call`; `fetch` only accepts
 * WebSockets: an inbox's (`Inboxes`), or a Worker's wait for the reply to an agent's turn, in a
 * kind that takes waits (`StoreKind.waits`). It has one alarm, which runs the jobs its kind names.
 * Each kind, a person's store and the workspace's, runs the whole schema and leaves empty the
 * tables only the other uses.
 */
export abstract class Store<R = never> extends DurableObject implements StoreRpc {
	readonly #kind: StoreKind<R>;
	readonly #runtime: StoreRuntime<StoreServices | R>;
	#alarm: Alarm<Runs<R>>;
	/** The deploy this object's code is from. */
	readonly #ownBuild: string | undefined;
	/**
	 * Whether to refuse a call, or a socket's upgrade, from the code it names, running nothing: called
	 * by newer code, the store restarts onto it (`restarter`).
	 */
	readonly #outdatedFor: (caller: Calling | undefined) => boolean;
	/** The inbox sockets open on this store, and those being accepted. */
	readonly #inboxes: Inboxes;

	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- published: a deployment's env is the deployment's to type, and its own subclass may pass it on as unknown, which a narrower type here would refuse
	constructor(ctx: DurableObjectState, env: unknown, kind: StoreKind<R>) {
		// SAFETY: the env is the one the platform hands this store's class, which DurableObject keeps
		// as it came; the store reads it only through checks of its own (`buildOf`, `locationOf`).
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- published: DurableObject types its env as the Cloudflare.Env a deployment's subclass reads, and taking it so, or DurableObject<unknown>, would change the published stores' types
		super(ctx, env as never);
		this.#kind = kind;
		this.#ownBuild = buildOf(env);
		// For a while after a deploy, an active space can go on running the code it started with while
		// a newer Worker calls it. Called by newer code, it refuses, running nothing, and restarts onto
		// that code a moment later, refusing everything until it has; a caller retries what was refused.
		// A call that reaches it as it restarts is rejected with `RESTART_REASON`, and may have run, so
		// a caller retries that only where running it twice is safe.
		this.#outdatedFor = restarter({ revision: REVISION, build: this.#ownBuild }, () =>
			this.ctx.abort(RESTART_REASON),
		);
		this.#inboxes = new Inboxes(ctx, this.#ownBuild, () => this.#now());
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
		this.#alarm = this.#newAlarm();
		// Built, migrations included, before the object takes any request.
		this.#runtime = new StoreRuntime(
			ctx,
			() => this.#build(),
			(runtime) => runtime.runPromise(Effect.void),
		);
	}

	/**
	 * The jobs this store's alarm runs, as the store's own person (`#asItsOwn`), before the hints its
	 * moves owe the attention port, which the alarm runs last (`#newAlarm`). A store has none of its
	 * own: a person's store names its asks' jobs, and the workspace's its groups'.
	 */
	protected [jobsHook](): ReadonlyArray<AlarmJob<Runs<R>>> {
		return [];
	}

	/** How long the store hands its hints over as it erases itself, at most (`DRAIN_BUDGET_MS`). */
	protected [drainBudgetHook](): number {
		return DRAIN_BUDGET_MS;
	}

	/**
	 * What the store must know before it serves a call, told the store the call was meant for, and
	 * whether the call may make the store learn whose it is (`learns`); a defect thrown here fails the
	 * call, running nothing. Every call waits for it, and so does an agent's wait.
	 */
	protected async [admitHook](_store: CallEnvelope["store"], _learns: boolean): Promise<void> {}

	/**
	 * What the store must know before it accepts a socket or runs its alarm, run in the fiber of
	 * whatever needs it: `fetch` and `webSocketClose` run it with the rest of what they do, so what it
	 * fails with is in their Cause, whole.
	 */
	protected [readyHook](): Effect.Effect<void, never, StoreServices | R> {
		return Effect.void;
	}

	/** Forgets what the store knew of itself, once it is erased. */
	protected [forgetHook](): void {}

	/**
	 * The groups a person is in, which an inbox socket opened for them holds as principals: none in
	 * a person's store, whose sockets are its person's alone. The workspace's store keeps its groups.
	 */
	protected [groupsOfHook](
		_person: string,
	): Effect.Effect<ReadonlyArray<string>, never, StoreServices | R> {
		return Effect.succeed([]);
	}

	/**
	 * Whether an inbox socket must be refused its person, though their ticket was good: never in a
	 * person's store, which a removal erases. The workspace's store refuses someone whose removal has
	 * begun, whose ticket may have been issued before.
	 */
	protected [refusesInboxHook](_person: string): Effect.Effect<boolean, never, StoreServices | R> {
		return Effect.succeed(false);
	}

	/**
	 * Who a call's reader is, as this store reads their asks: as the call says, in a person's store,
	 * where the workspace's store says which groups a sharee is in and how many times they have left
	 * the workspace. The workspace's store keeps its groups, and finds the reader's itself.
	 */
	protected [readingHook](reader: Reading): Effect.Effect<Reading, never, StoreServices | R> {
		return Effect.succeed(reader);
	}

	/**
	 * Runs an effect in the store's runtime; one that fails or dies rejects with why, and so does any
	 * on a store being erased, running nothing.
	 */
	protected async [runInStore]<A, E>(effect: Effect.Effect<A, E, StoreServices | R>): Promise<A> {
		const running = this.#runtime.current;

		if (running === undefined) {
			throw new SpaceErasing();
		}

		return running.runPromise(effect);
	}

	/** Runs `work` while the store takes no calls, in services of its own (`StoreRuntime.alone`). */
	protected [aloneInStore]<A>(work: (runtime: Runtime<R>) => Promise<A>): Promise<A> {
		return this.#runtime.alone(work);
	}

	/**
	 * What a call that reaches the store while it is being erased is refused with, having run nothing:
	 * `Outdated`, so its caller makes it again. A person's store says it is being erased.
	 */
	protected [erasingHook](): Outdated | SpaceErasing {
		return new Outdated();
	}

	/**
	 * The clock the store's runtime and its alarm read, when it isn't the system's: none, so a
	 * deployed store reads the system's clock as it always has. A test's store holds one of its own,
	 * which nothing outside that store moves. Asked each time the runtime and the alarm are built.
	 */
	protected [clockHook](): Clock.Clock | undefined {
		return undefined;
	}

	/** The time by the clock the store's runtime reads, for what runs outside it. */
	#now(): number {
		return this[clockHook]()?.currentTimeMillisUnsafe() ?? Date.now();
	}

	/**
	 * The job that closes the inbox sockets that have ended (`Inboxes.closeEnded`), due as the first of
	 * those held does. A store that wakes reads its sockets' ends from what each keeps.
	 */
	readonly #socketsJob: AlarmJob<never> = {
		name: SOCKETS_JOB,
		run: Effect.sync(() => this.#inboxes.closeEnded()),
		next: Effect.sync(() => this.#inboxes.nextEnd()),
	};

	#newAlarm(): Alarm<Runs<R>> {
		return new Alarm(
			this.ctx.storage,
			// The hints last, which either kind of store writes (`attentionJob`): a job that closes an ask
			// makes its people due, and the same run hands them over.
			() => [...this[jobsHook](), this.#socketsJob, attentionJob],
			// In the fiber running it, as a change's transaction, whose reads go through the
			// transaction: as the store's own person, with the services of the runtime that fiber runs
			// in, which it holds already.
			(effect) =>
				Effect.flatMap(Effect.context<never>(), (held) =>
					Effect.provideContext(
						this.#asItsOwn(effect),
						// SAFETY: the alarm is only ever told a job, or fired, by a fiber of a runtime the store
						// built (`#build`), which holds all of these.
						// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- naming them in the alarm's type would have every caller of `Host.arm` need the whole store
						held as Context.Context<StoreServices | R>,
					),
				),
			() => this.#now(),
		);
	}

	/**
	 * Runs `effect` as `reader` reads this store: the store's person, once it knows them, owns every
	 * ask it holds, and the workspace's store has none.
	 */
	#readAs<A, E>(
		effect: Effect.Effect<A, E, Runs<R>>,
		reader: Reading,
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

	#build(): Runtime<R> {
		const sql = SqliteClient.layer({ storage: this.ctx.storage });

		const host = Layer.succeed(
			Host,
			Host.of({
				broadcast: (principals, heard) => this.#inboxes.broadcast(principals, heard),
				tell: (reader, event) => this.#inboxes.tell(reader, event),
				regrouped: (people) => this.#inboxes.regrouped(people),
				meetEdge: (build) => Effect.sync(() => this.#inboxes.meet(build)),
				due: (job, at) => this.#alarm.due(job, at),
				arm: (job, at) => this.#alarm.arm(job, at),
				rolledBack: Effect.sync(() => this.#alarm.rolledBack()),
				ref: this.#kind.ref,
				owner: this.#kind.owner,
			}),
		);

		const services = Layer.mergeAll(
			TicketStore.layer,
			IdentityStore.layer,
			AttentionStore.layer,
			Transactions.layer,
			this.#kind.layer,
			migrations,
		).pipe(Layer.provide(sql), Layer.merge(host), Layer.merge(loggerLayer(CORE)), Layer.orDie);

		const clock = this[clockHook]();

		return ManagedRuntime.make(
			clock === undefined
				? services
				: services.pipe(Layer.provideMerge(Layer.succeed(Clock.Clock, clock))),
		);
	}

	/**
	 * Hands the store's attention hints to the port before it is erased, best effort: they would go
	 * with its storage, and the people they name would learn that their Your turn here ended only at
	 * their port's own next read. A port that refuses, or a budget spent, never holds the erasure up.
	 * The store takes calls meanwhile, so nothing waits for the port. Answers how it came out.
	 */
	async #drain(): Promise<Exit.Exit<boolean, unknown>> {
		return (
			this.#runtime.current?.runPromiseExit(drainAttention(this[drainBudgetHook]())) ??
			Exit.succeed(true)
		);
	}

	/**
	 * The hints the store still holds once it takes no calls: those the port didn't take (`drained`),
	 * and any that came since. Answers nothing when none is left, and otherwise what writes the line that
	 * they were dropped, for once they are: at error where the port died, a fault of its own to fix, and
	 * at warn where it refused, the time ran out or they came too late.
	 */
	async #undrained(
		runtime: Runtime<R>,
		drained: Exit.Exit<boolean, unknown>,
	): Promise<(() => void) | undefined> {
		const { space, dropped } = await runtime.runPromise(
			Effect.gen(function* () {
				return {
					space: Option.getOrUndefined(yield* (yield* IdentityStore).read)?.space ?? "",
					dropped: yield* (yield* AttentionStore).count,
				};
			}),
		);

		if (dropped === 0) {
			return undefined;
		}

		const cause = Exit.isFailure(drained) ? drained.cause : undefined;
		const level = cause !== undefined && Cause.hasDies(cause) ? "error" : "warn";
		const ref = this.#kind.ref;

		return () => {
			write[level](
				EVENTS.attentionDropped,
				"A store couldn't hand all its attention hints to the port as it was erased, so it erased them with the rest",
				{
					"loopback.store.ref": ref,
					"loopback.space.id": space,
					"loopback.attention.dropped": dropped,
				},
				...(cause === undefined ? [] : [cause]),
			);
		};
	}

	/**
	 * Deletes everything the store holds and closes the inboxes watching it. First it deletes its
	 * threads' rooms its operation `finishRooms` finished in the call before, and hands its attention
	 * hints to the port, best effort within its budget, while it still takes calls. Then it ends
	 * whatever it is doing, refusing what reaches it from then on, and only then takes no calls at all
	 * (`StoreRuntime.empty`), so nothing it was doing writes into the emptied store: it deletes each
	 * room still live or owed. A room it can't end, as its storage or the room's deletion can fail,
	 * fails the erasure, which is logged and erases nothing: no room outlives its store's storage, the
	 * store carries on with all it holds, and running the erasure again finishes it. Hints the port
	 * didn't take, and any that came after, go with the rest, counted in one line once they have (`core.attention_dropped`).
	 *
	 * Erased, it carries on as an empty store, knowing nothing of itself: its schema is applied afresh
	 * before it takes another request. An agent waiting on an ask it held has its wait socket closed,
	 * and when it reconnects is refused as `SpaceErasing` while the store can't learn whose it is, as
	 * while its person's removal is under way, or finds the ask gone.
	 *
	 * With the number of its person's removal (`removal`), a store that noted it or a higher is left as
	 * it is (`IdentityStore.goesWith`): that run of the removal is late, and they are back. It
	 * is asked twice. First while it serves, so nothing of theirs is cut short; and again once nothing
	 * else runs in it, as another run may have erased it meanwhile, and they have come back.
	 */
	async erase(removal?: number): Promise<void> {
		const { rooms } = this.#kind;
		const goes = Effect.flatMap(IdentityStore, (identity) => identity.goesWith(removal));
		const asked = await this.#runtime.current?.runPromiseExit(goes);

		// One that couldn't tell, as another erasure ended what it ran in, is asked again below.
		if (asked !== undefined && Exit.isSuccess(asked) && !asked.value) {
			return;
		}

		if (rooms !== undefined) {
			await this.#runtime.current?.runPromiseExit(rooms.beforeErase);
		}

		const drained = await this.#drain();
		let undrained: (() => void) | undefined;

		const came = await this.#runtime.empty({
			stuck: (cause) => {
				write.error(
					EVENTS.eraseStuck,
					"What a store was doing didn't end as it was erased, so it resets itself, and the erasure will run again",
					{ "loopback.store.ref": this.#kind.ref, "loopback.erasure.retries": true },
					cause,
				);
			},
			first: async (runtime) => {
				if (!(await runtime.runPromise(goes))) {
					return "left";
				}

				undrained = await this.#undrained(runtime, drained);

				// Its rooms' sockets and storage are theirs, which its own deletion is not sure to end.
				const ended = rooms === undefined ? Exit.void : await runtime.runPromiseExit(rooms.erase);

				if (Exit.isFailure(ended)) {
					write.error(
						EVENTS.roomsUnfinished,
						"A store couldn't end its rooms as it was erased, so it erased nothing, and the erasure will run again",
						{ "loopback.store.ref": this.#kind.ref, "loopback.erasure.retries": true },
						ended.cause,
					);

					return "failed";
				}

				// One closing or closed already is left as it is, as `close` leaves it.
				for (const socket of this.ctx.getWebSockets()) {
					socket.close(1000, "The space was erased.");
				}

				this.#inboxes.forget();

				return "go";
			},
			emptied: () => {
				// Only now are they dropped: an erasure that fails before this keeps them for its next run.
				undrained?.();
				this[forgetHook]();
				this.#alarm = this.#newAlarm();
			},
		});

		if (came === "emptied") {
			return;
		}

		// What it was doing was cut short, so its alarm runs soon, whatever that was to set it for.
		this.#alarm = this.#newAlarm();
		await Effect.runPromise(this.#alarm.retry());

		// Thrown once the store takes calls again, so the failure leaves it as it was, and running.
		if (came === "failed") {
			throw new Error("This store couldn't be erased whole, so it erased nothing. Try again.");
		}

		// Left by the steps of the erasure that ran, which may have been another's, with a lower number:
		// this one asks for itself.
		await this.erase(removal);
	}

	/**
	 * Runs one of the store's operations on the arguments it decodes them to, and answers with its
	 * Exit, encoded for the trip back. The operation runs as the envelope's reader reads this store.
	 * Arguments from older code than its own that it can't read, it refuses as `Outdated`, as that
	 * code makes the call again once it is newer (`readArguments`).
	 * The store first meets the build of the edge whose call it is, when the envelope names one: a later
	 * one than any it has met is told to its inbox sockets that heard an earlier one (`Inboxes.meet`).
	 */
	async call(
		method: OperationName,
		args: ReadonlyArray<unknown>,
		envelope: CallEnvelope,
	): Promise<ExitJson> {
		if (this.#outdatedFor(envelope)) {
			return answerOf(method, Exit.fail(new Outdated()));
		}

		// Read as the store reads anything a call says of itself: a build that isn't text is none.
		if (Predicate.isString(envelope.edgeBuild)) {
			this.#inboxes.meet(envelope.edgeBuild);
		}

		const running = this.#runtime.current;

		if (running === undefined) {
			return answerOf(method, Exit.fail(this[erasingHook]()));
		}

		const operations = this.#kind.operations;

		if (!Object.hasOwn(operations, method)) {
			return answerOf(method, Exit.die(new Error(`No operation ${method}`)));
		}

		try {
			await this[admitHook](envelope.store, envelope.learns !== false);
		} catch (error) {
			// Erased as the call waited to be admitted, which cut short what it waited for.
			if (this.#runtime.current !== running) {
				return answerOf(method, Exit.fail(this[erasingHook]()));
			}

			// A store that can't join the registry, while its workspace is erased or its person
			// removed, refuses as itself, so the caller can tell that refusal from a fault.
			// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
			return answerOf(method, error instanceof SpaceErasing ? Exit.fail(error) : Exit.die(error));
		}

		// Erased as the call was admitted: what it was admitted to is gone, and it must write nothing into
		// the empty store.
		if (this.#runtime.current !== running) {
			return answerOf(method, Exit.fail(this[erasingHook]()));
		}

		// SAFETY: `method` is an operation the table holds (`Object.hasOwn` above), and the arguments
		// it runs on are the ones `readArguments` decoded for that operation, by its own schema.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- an operation found by name runs on the arguments read for that name, a pairing the table's string index loses; typing the table by name would change the published Store constructor's type
		const operation = operations[method] as (
			...args: ReadonlyArray<unknown>
		) => Effect.Effect<unknown, SpaceFailure, Runs<R>>;

		return answerOf(
			method,
			await running.runPromiseExit(
				// The store's first entry on a wake sets the alarm its jobs need (`Alarm.wake`).
				Effect.andThen(
					this.#alarm.wake(),
					Effect.flatMap(this[readingHook](envelope.reader), (reader) =>
						this.#readAs(
							Effect.flatMap(
								readArguments(
									method,
									args,
									isOlder(envelope, { revision: REVISION, build: this.#ownBuild }),
								),
								(read) => operation(...read),
							),
							reader,
						),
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
		const running = this.#runtime.current;

		// Refused as one the store's erasure interrupts, a moment later.
		if (running === undefined) {
			return { ended: "interrupted" };
		}

		const exit = await running.runPromiseExit(effect);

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
	 * the store as its reader sees it (`Inboxes`); or, in a person's store, a socket onto one of its
	 * threads' rooms, opened with a pass onto it this store issued, and handed to the room
	 * (`StoreKind.rooms`), or an agent's wait on one turn of an ask (`/wait/<askId>/<afterSeq>`),
	 * which is only ever sent the reply frame (`Waits`).
	 * Nothing it fails with leaves it: it runs as one of the store's entry points (`#enter`), which
	 * logs what failed, once, and answers with what says nothing of it, which the core hands on as it
	 * hands on any refusal of a socket. A failure the platform says may be tried again
	 * (`platformRetryable`), as a reset of the store by a storage operation that ran past its
	 * timeout, whether it surfaced as itself or through the store's SQL (`StorageFailed`), is a
	 * warning, answered with a 503 asking for a retry; anything else an error, answered with a 500.
	 * One the store's erasure interrupted is answered with a 503 too, unlogged: tried again, it
	 * reaches the store as the erasure left it.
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

			const url = new URL(request.url);
			const waiting = WAIT_PATH.exec(url.pathname);
			// An inbox's ticket is spent first, before the store asks whether it is on the caller's code
			// or ready: one it then refuses, as it refuses every socket while it restarts onto newer
			// code, is spent all the same, so a copy of it, as a log of the refused upgrade may hold,
			// opens nothing. The inbox reconnects with a fresh ticket either way.
			const redeemed = waiting === null ? yield* spendTicket(request) : undefined;

			// The revision as the contract reads one (`readRevision`): one written as no code writes it,
			// as `05`, `5.0` or `0x5`, is none, so never taken for newer code.
			const handedBy = {
				revision: readRevision(request.headers.get(REVISION_HEADER)),
				build: request.headers.get(BUILD_HEADER) ?? undefined,
			};

			// The inbox or the Worker reconnects, by then to the space on the new code.
			if (this.#outdatedFor(handedBy)) {
				return retrySoon(
					waiting === null
						? "This space is restarting onto newer code. Reconnect with a new ticket."
						: "This space is restarting onto newer code.",
				);
			}

			yield* this[readyHook]();
			yield* this.#alarm.wake();
			// A wait names its store as a call does, and is admitted as one is, but never makes the store
			// learn whose it is: it waits on an ask the store holds, which only a store that knows does.
			// One that doesn't, erased with its person or its workspace, refuses it, registering no one.
			const store = request.headers.get(STORE_HEADER);

			if (waiting !== null && store !== null && (yield* this.#refusesWait(store))) {
				return new Response("This store is being erased.", { status: ERASING_STATUS });
			}

			// A pass onto one of its threads' rooms opens that room, as the store's own person reads it.
			if (waiting === null && redeemed?.room !== undefined) {
				const rooms = this.#kind.rooms;

				if (rooms === undefined) {
					return ticketRefused();
				}

				return (
					(yield* this.#asItsOwn(
						rooms.admit(request, redeemed.actorId, redeemed.room, redeemed.until),
					)) ?? ticketRefused()
				);
			}

			if (waiting === null) {
				const answered = yield* this.#inboxes.accept(request, redeemed, {
					refuses: (person) => this[refusesInboxHook](person),
					groupsOf: (person) => this[groupsOfHook](person),
					// Read as the socket's reader, in the groups the store found them in.
					firstFrame: (reader) => this.#readAs(snapshot(this.#kind.page), reader),
					paused: (reader) => this.#readAs(this.#kind.paused, reader),
				});

				if (answered.status === 101 && redeemed !== undefined && redeemed.until !== null) {
					yield* this.#alarm.arm(SOCKETS_JOB, closedAt(redeemed.until));
				}

				return answered;
			}

			const waits = this.#kind.waits;

			// A store that takes no waits holds no asks to wait on.
			if (waits === undefined) {
				return new Response("No such ask.", { status: 404 });
			}

			return yield* this.#asItsOwn(
				waits.accept(
					decodeURIComponent(waiting[1] ?? ""),
					Number(waiting[2]),
					url.searchParams.get("call") ?? undefined,
				),
			);
		});
	}

	/**
	 * Admits a wait as a call is admitted (`[admitHook]`), for the store its request names, `store`,
	 * as the core's client wrote it, never making the store learn whose it is: true when the store
	 * refuses it as `SpaceErasing`. Anything else that fails is a defect of the socket's.
	 */
	#refusesWait(store: string): Effect.Effect<boolean> {
		return Effect.promise(async () => {
			// SAFETY: the header is the store as the core's client wrote it into the wait's request, a
			// call envelope's store, as JSON.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the wait's store is read as the core wrote it: decoding it would refuse, in words of its own, a header `[admitHook]` reads as it came today
			await this[admitHook](JSON.parse(store) as CallEnvelope["store"], false);

			return false;
		}).pipe(
			Effect.catchDefect((defect) =>
				// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
				defect instanceof SpaceErasing ? Effect.succeed(true) : Effect.die(defect),
			),
		);
	}

	/**
	 * Wakes for the earliest of its jobs, and runs each that is due, as one fiber of the store's
	 * runtime. A job that dies is logged and due again (`Alarm`). Anything else that fails, as its
	 * storage, is logged here, once, with its whole Cause, so the line counts every failure it holds
	 * (`loopback.failures`), and the alarm set again for a while later (`Alarm.retry`), as a job that
	 * died is, unless a change set it for sooner meanwhile, rather than thrown: the runtime records a
	 * throw as an uncaught exception, and stops trying after a few. One only interrupted is set again
	 * the same way, and not logged. One the store's erasure ends, or meets, waits for what comes of
	 * that: an erased store sets no alarm, and one that couldn't be erased sets it again. Only an alarm
	 * that can't be set again, its storage failing that too, is thrown, as `AlarmFailed`, which says
	 * nothing of it, for the runtime to try again: the one line logs why it couldn't be set again
	 * first, beside whatever else failed. The alarm is told it fired before anything that may fail
	 * (`Alarm.fired`).
	 */
	override async alarm(): Promise<void> {
		this.#alarm.fired();

		// On a store being erased it runs nothing, as one its erasure interrupts.
		const exit = await (this.#runtime.current?.runPromiseExit(
			Effect.andThen(this[readyHook](), () => this.#alarm.fire()),
		) ?? Promise.resolve(Exit.interrupt()));

		if (Exit.isSuccess(exit) || (await this.#runtime.emptying) === "emptied") {
			return;
		}

		// Why it couldn't be set again, logged and never thrown: the runtime is handed fixed text alone.
		let unset: { readonly why: unknown } | undefined;

		try {
			// Outside the store's runtime, which may be what failed: setting it needs nothing of it.
			await Effect.runPromise(this.#alarm.retry());
		} catch (error) {
			unset = { why: error };
		}

		if (unset !== undefined || !Cause.hasInterruptsOnly(exit.cause)) {
			write.error(
				EVENTS.alarmFailed,
				"A store's alarm failed, and is tried again",
				{},
				unset === undefined ? exit.cause : Cause.combine(Cause.die(unset.why), exit.cause),
			);
		}

		if (unset !== undefined) {
			throw new AlarmFailed();
		}
	}

	/**
	 * Inboxes and waiting Workers only send keep-alive pings, which the auto-response answers without
	 * waking us.
	 */
	override async webSocketMessage(): Promise<void> {}

	/**
	 * A socket closed. Its Close is answered with the store's own (`answerClose`), so the client's
	 * socket closes now, and with it the calls it came through. An inbox's is no longer sent changes.
	 * A wait's closing is what tells inboxes its agent has stopped waiting, as the store's own person,
	 * whose agent it was. It runs as one of the store's entry points (`#enter`): what fails is logged
	 * once, and nothing is thrown to the runtime, which would record it as an uncaught exception.
	 */
	override async webSocketClose(socket: WebSocket, code: number, reason: string): Promise<void> {
		try {
			answerClose(socket, code, reason);
		} catch (error) {
			write.error(EVENTS.socketAnswerFailed, "A store couldn't answer a socket's Close", {}, error);
		}

		const accepted = attachmentOf(socket);

		if (accepted?.kind !== "wait") {
			this.#inboxes.closed(socket, accepted);

			return;
		}

		const { askId } = accepted;
		const waits = this.#kind.waits;

		if (waits === undefined) {
			return;
		}

		await this.#enter(
			// As the store's own person, whom `[readyHook]` finds: `#asItsOwn` reads them as it's called. Then,
			// on a store this close woke, the alarm its jobs need is set (`Alarm.wake`).
			Effect.andThen(this[readyHook](), () =>
				Effect.andThen(this.#asItsOwn(waits.closed(askId)), this.#alarm.wake()),
			),
			CLOSING,
		);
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
					(options) => {
						if (space === undefined) {
							throw new Error(
								"The workspace's store reached a person's store before it knew its own name.",
							);
						}

						return storeStub(namespace, personName(space, person), locationOf(env), options);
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
					pausedOn: (askId) =>
						owner
							.pausedOn(askId)
							.pipe(Effect.catchTag("SpaceErasing", () => Effect.fail(new AskNotFound({ askId })))),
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
					roomTicket: (askId, name, hz, until) =>
						owner
							.roomTicket(askId, name, hz, until)
							.pipe(Effect.catchTag("SpaceErasing", () => Effect.fail(new AskNotFound({ askId })))),
					// A store that doesn't know whose it is holds no room.
					leaveRooms: (people, askIds) =>
						owner
							.leaveRooms(people, askIds)
							.pipe(Effect.catchTag("SpaceErasing", () => Effect.succeed(null))),
				};
			},
		}),
	);

/**
 * A workspace's own store, named by the workspace: the registry of its people's stores, its groups,
 * and the pointers to the asks its people share, by which it lists them for each reader and reaches
 * them in their stores. It holds no asks of its own, so it runs with every store's services and its
 * own alone, none of a person's store's (`PersonServices`): it takes no agent's wait, and its alarm
 * runs one job, which delivers the leaves its group changes owe the owners' stores (`leavesJob`).
 * Its ref is its object id.
 *
 * Its host may give it the attention port (`ports`, which `withPorts` passes): then each of its moves
 * that may change people's Your turn, a share, a group's members, a sharee's snooze, a removal,
 * writes those people down with the move and hands them to the port.
 *
 * It learns its name from its first call by name, as a person's store does, and records it, which
 * every later wake reads: its sockets, opened by ref, need it to reach its people's stores. It
 * takes calls that name no store, by ref, as well. A call naming another store is a defect, and
 * runs nothing. It finds each call's reader's groups itself (RV-28).
 */
export class Space extends Store<
	PeopleStore | PauseWords | GroupStore | SharedStore | SharedMarkStore | RoomLeaves | Owners
> {
	readonly #known: KnownSpace;

	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- published: a deployment's env is the deployment's to type, and its own subclass may pass it on as unknown, which a narrower type here would refuse
	constructor(ctx: DurableObjectState, env: unknown, ports?: HostPorts) {
		const known: KnownSpace = { space: undefined };

		const own = Layer.mergeAll(
			PeopleStore.layer,
			PauseWords.layer,
			GroupStore.layer,
			SharedStore.layer,
			SharedMarkStore.layer,
			RoomLeaves.layer,
			ownersOf(ctx, env, known),
		);

		super(ctx, env, {
			operations: spaceOperations,
			layer: ports === undefined ? own : Layer.merge(own, portsLayer(ports)),
			ref: ctx.id.toString(),
			owner: () => undefined,
			page: sharedPage,
			paused: pausedShared,
		});
		this.#known = known;
	}

	/** What its groups need of the alarm: the leaves their changes owe the owners' stores. */
	protected override [jobsHook](): ReadonlyArray<
		AlarmJob<
			Runs<
				PeopleStore | PauseWords | GroupStore | SharedStore | SharedMarkStore | RoomLeaves | Owners
			>
		>
	> {
		return [...super[jobsHook](), leavesJob];
	}

	/** Reads which workspace's store this is, once a wake, when it has been recorded. */
	protected override [readyHook](): Effect.Effect<void, never, IdentityStore> {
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
	protected override async [admitHook](
		store: CallEnvelope["store"],
		_learns: boolean,
	): Promise<void> {
		await this[runInStore](this[readyHook]());

		if (store === undefined) {
			return;
		}

		if (this.#known.space === undefined && store.person === undefined) {
			const { space } = store;
			await this[runInStore](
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

	protected override [forgetHook](): void {
		this.#known.space = undefined;
	}

	protected override [groupsOfHook](
		person: string,
	): Effect.Effect<ReadonlyArray<string>, never, GroupStore> {
		return groupsIn(person);
	}

	/** Someone whose removal has begun is refused, as their reconnect is at the gate. */
	protected override [refusesInboxHook](
		person: string,
	): Effect.Effect<boolean, never, PeopleStore> {
		return Effect.gen(function* () {
			return yield* (yield* PeopleStore).removing(person);
		});
	}

	/**
	 * The call's reader, in the groups this store finds them in now, whatever the call said, read
	 * from its groups as a socket's accept reads them (`[groupsOfHook]`). How many times they have
	 * left the workspace is read where an owner's store is reached for them (`Sharee`).
	 */
	protected override [readingHook](reader: Reading): Effect.Effect<Reading, never, GroupStore> {
		return Effect.map(groupsIn(reader.id), (groups) => ({ id: reader.id, groups }));
	}
}

/** The groups a person is in, as the workspace's store keeps them. */
const groupsIn = (person: string) =>
	Effect.gen(function* () {
		return yield* (yield* GroupStore).groupsOf(person);
	});
