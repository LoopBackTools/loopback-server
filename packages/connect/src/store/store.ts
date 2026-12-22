import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-do";
import { loggerLayer } from "@loopbacktools/server/log";
import { buildOf, restarter } from "@loopbacktools/server/restart";
import type { Calling } from "@loopbacktools/server/restart";
import { answerClose } from "@loopbacktools/server/sockets";
import { DurableObject } from "cloudflare:workers";
import {
	Cause,
	Clock,
	Effect,
	Exit,
	Layer,
	ManagedRuntime,
	Predicate,
	Schema,
	Semaphore,
} from "effect";
import { Migrator } from "effect/sql";
import type { SqlClient } from "effect/sql";
import { PING, PONG } from "../contract/index.ts";
import type {
	AddressRequest,
	ProblemCode,
	Registration,
	RemovalRequest,
} from "../contract/index.ts";
import { REVISION } from "../contract/schema.ts";
import type { May } from "../domain/may.ts";
import { refuse, refuseFor } from "../domain/refusals.ts";
import type { Refusal } from "../domain/refusals.ts";
import { CONNECT, EVENTS } from "../log/index.ts";
import { clockHook, DIAL_HEADER, Dialling, REFUSED, RESTART_REASON } from "./calls.ts";
import type {
	Answer,
	BySignIn,
	Erased,
	MacRefuses,
	Registrar,
	SignedBy,
	StoreStub,
} from "./calls.ts";
import { checked, listed, otherMacs, register } from "./devices.ts";
import { nextDue, runDue } from "./due.ts";
import { isGoodAt } from "./ended.ts";
import { erase, isSpent } from "./erasure.ts";
import { hear, leftLive, openLive } from "./live.ts";
import { admitMac } from "./macs.ts";
import { MIGRATIONS } from "./migrations.ts";
import type { Phone, Tunnels } from "./ports.ts";
import { UnderWay } from "./outside.ts";
import { removalAnswer, remove } from "./removals.ts";
import { endSignIn } from "./sign-ins.ts";
import { carriedBy, giveUp, isClosedHere, macTag, Sockets, socketsOf } from "./sockets.ts";
import { change, storedCall } from "./storage.ts";
import {
	lift,
	moveTunnel,
	OurTunnels,
	removeTunnel,
	replaceTunnelKey,
	setAddress,
	startTunnel,
	stop,
	tunnelOf,
} from "./tunnels.ts";
import { needsPerson, PersonsPhone, settled } from "./waiting.ts";
import { leftWindow, openWindow, pair, passOn } from "./windows.ts";

/** What a deployment gives the store, each read from its environment once, or nothing where it has none. */
export interface ConnectPorts<Env> {
	readonly tunnels?: (env: Env) => Tunnels | undefined;
	readonly phone?: (env: Env) => Phone | undefined;
}

/** A store's ports, as its deployment has them. */
interface Ports {
	readonly tunnels: Tunnels | undefined;
	readonly phone: Phone | undefined;
}

/** Where the class a deployment makes gives the store its ports. */
const portsHook: unique symbol = Symbol("loopback/connect/ports");

type Services = SqlClient.SqlClient | Sockets | OurTunnels | PersonsPhone | UnderWay;

const NO_MAC = REFUSED(refuse("mac.unknown"));

const OVER = REFUSED(refuse("auth.unauthorized"));

/** How long after a failed alarm the store tries again. */
const ALARM_AGAIN_MS = 60_000;

/** What a store nobody has registered in answers, writing nothing. */
const EMPTY = { devices: [], windows: [], removals: [], machines: {} };

const NO_DEVICE = REFUSED(refuse("device.not_found"));

const NO_STORE = REFUSED(refuse("not_found"));

/**
 * A person's store: their devices and what is under way between them, in one Durable Object. It keeps no
 * permission to anything. It is made by the first device that registers, or for a while by the end of an
 * account or of a sign-in, and until then holds nothing, so asking about a person who never used Connect
 * leaves nothing behind.
 */
export class ConnectStore<Env = unknown> extends DurableObject<Env> implements StoreStub {
	#runtime: ManagedRuntime.ManagedRuntime<Services, never> | undefined;
	readonly #outdatedFor: (caller: Calling | undefined) => boolean;
	/** Messages are taken one at a time, in the order they came. */
	readonly #inOrder = Semaphore.makeUnsafe(1);
	/** The alarm is set for one call at a time, or one that looked earlier could set it later than another. */
	readonly #settingAlarm = Semaphore.makeUnsafe(1);
	/**
	 * How many calls, alarms and calls to a port are under way. The store is emptied only by the one thing that
	 * is, as anything else may be writing in it.
	 */
	#underWay = 0;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.#outdatedFor = restarter({ revision: REVISION, build: buildOf(env) }, () =>
			this.ctx.abort(RESTART_REASON),
		);
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));

		const made = ctx.storage.sql
			.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'person'")
			.toArray();

		if (made.length > 0) {
			void ctx.blockConcurrencyWhile(async () => this.#open());
		}
	}

	protected [clockHook](): Clock.Clock {
		return Clock.Clock.defaultValue();
	}

	protected [portsHook](): Ports {
		return { tunnels: undefined, phone: undefined };
	}

	/** Makes the store's tables, or brings them up to date, before it takes another call. */
	async #open(): Promise<ManagedRuntime.ManagedRuntime<Services, never>> {
		const runtime: ManagedRuntime.ManagedRuntime<Services, never> = ManagedRuntime.make(
			SqliteMigrator.layer({ loader: Migrator.fromRecord(MIGRATIONS) }).pipe(
				Layer.provideMerge(SqliteClient.layer({ storage: this.ctx.storage })),
				Layer.merge(Layer.succeed(Sockets, socketsOf(this.ctx))),
				Layer.merge(
					Layer.succeed(OurTunnels, { port: this[portsHook]().tunnels, changing: new Map() }),
				),
				Layer.merge(Layer.succeed(PersonsPhone, { port: this[portsHook]().phone })),
				Layer.merge(
					Layer.succeed(UnderWay, {
						names: new Set<string>(),
						start: (work) => {
							this.ctx.waitUntil(this.#byItself(runtime, work));
						},
					}),
				),
				Layer.merge(loggerLayer(CONNECT)),
				Layer.orDie,
			),
		);

		// What is owed is due again even where the last instance stopped before it set its alarm, or where
		// this code finds work in an old store that the code before it never had.
		await runtime.runPromise(
			this.#setAlarm().pipe(Effect.provideService(Clock.Clock, this[clockHook]())),
		);
		this.#runtime = runtime;

		return runtime;
	}

	/** The store, made now if it never was. */
	async #made(): Promise<ManagedRuntime.ManagedRuntime<Services, never>> {
		return (
			this.#runtime ?? this.ctx.blockConcurrencyWhile(async () => this.#runtime ?? this.#open())
		);
	}

	/**
	 * Leaves nothing at all, if nothing is needed any more. The store is then as one that was never made.
	 * Nothing is waited for between looking and emptying, as somebody may be registering in a store that
	 * is nobody's yet. Where a call is under way too, the alarm is still due, and comes to it again.
	 */
	async #emptyIfSpent(runtime: ManagedRuntime.ManagedRuntime<Services, never>): Promise<void> {
		if (
			this.#underWay > 1 ||
			!runtime.runSync(isSpent.pipe(Effect.provideService(Clock.Clock, this[clockHook]())))
		) {
			return;
		}

		this.#runtime = undefined;
		await Promise.all([this.ctx.storage.deleteAlarm(), this.ctx.storage.deleteAll()]);
		await runtime.dispose();
	}

	/**
	 * Runs `effect` in the store, which may still be being made, sets the alarm for what it left to do, and
	 * answers what it came to. One that is refused or dies may have left something too, in a change before.
	 */
	async #run<A, C extends ProblemCode>(
		call: string,
		made:
			| ManagedRuntime.ManagedRuntime<Services, never>
			| Promise<ManagedRuntime.ManagedRuntime<Services, never>>,
		effect: Effect.Effect<A, Refusal<C>, Services>,
	): Promise<Answer<A, C>> {
		this.#underWay += 1;

		try {
			const runtime = await made;

			const exit = await runtime.runPromiseExit(
				effect.pipe(
					Effect.map((value) => ({ value })),
					Effect.catchTag("Refusal", (refusal) => Effect.succeed(REFUSED(refusal))),
					Effect.ensuring(this.#setAlarm()),
					Effect.provideService(Clock.Clock, this[clockHook]()),
					Effect.catchCause((cause) => failed(call, cause)),
				),
			);

			return Exit.isSuccess(exit) ? exit.value : REFUSED(refuse("server.defect"));
		} finally {
			this.#underWay -= 1;
		}
	}

	/**
	 * Sets the alarm for what is due next. Where that can't be read, it comes a minute later at the latest.
	 * One that is set and due already stays as it is: the platform keeps no time in the past, so setting it
	 * again would have it come at once, without the waits the platform leaves between its tries.
	 */
	#setAlarm(): Effect.Effect<void, never, Services> {
		return this.#settingAlarm.withPermit(
			Effect.gen({ self: this }, function* () {
				const due = yield* nextDue();
				const set = yield* storedCall(async () => this.ctx.storage.getAlarm());
				const now = Date.now();

				if (due === undefined) {
					if (set !== null) {
						yield* storedCall(async () => this.ctx.storage.deleteAlarm());
					}
				} else if (set === null || (due > now ? set !== due : set > now)) {
					yield* storedCall(async () => this.ctx.storage.setAlarm(due));
				}
			}).pipe(Effect.catchCause((cause) => this.#inAMinute(cause))),
		);
	}

	/**
	 * Logs why the alarm couldn't do its work or be set for it, and has it come a minute later at the latest.
	 * All that was due is due still, and isn't tried again at once. It belongs under `#settingAlarm`.
	 */
	#inAMinute(cause: Cause.Cause<never>): Effect.Effect<void> {
		return Effect.gen({ self: this }, function* () {
			yield* Effect.logError("A store's alarm failed, and is set again", cause).pipe(
				Effect.annotateLogs({ event: EVENTS.alarmFailed }),
			);

			const again = Date.now() + ALARM_AGAIN_MS;
			const set = yield* storedCall(async () => this.ctx.storage.getAlarm());

			if ((set ?? Infinity) > again) {
				yield* storedCall(async () => this.ctx.storage.setAlarm(again));
			}
		});
	}

	/**
	 * Does something that nobody waits for, an alarm's work or a call to a port, and sets the alarm for what
	 * it left to do.
	 */
	async #byItself(
		runtime: ManagedRuntime.ManagedRuntime<Services, never>,
		work: Effect.Effect<void, never, Services>,
	): Promise<void> {
		this.#underWay += 1;

		try {
			const isDone = await runtime.runPromise(
				work.pipe(
					Effect.matchCauseEffect({
						onFailure: (cause) =>
							Effect.as(this.#settingAlarm.withPermit(this.#inAMinute(cause)), false),
						onSuccess: () => Effect.as(this.#setAlarm(), true),
					}),
					Effect.provideService(Clock.Clock, this[clockHook]()),
				),
			);

			if (isDone) {
				await this.#emptyIfSpent(runtime);
			}
		} finally {
			this.#underWay -= 1;
		}
	}

	/**
	 * Answers one call: `effect`, or `nobody` where the store was never made. A call from newer code runs
	 * nothing, and the store restarts onto that code.
	 */
	async #ifMade<A, C extends ProblemCode>(
		call: string,
		calling: Calling,
		nobody: Answer<A, C>,
		effect: Effect.Effect<A, Refusal<C>, Services>,
	): Promise<Answer<A, C>> {
		if (this.#outdatedFor(calling)) {
			return { outdated: true };
		}

		return this.#runtime === undefined ? nobody : this.#run(call, this.#runtime, effect);
	}

	/** Answers a person's call, as `#ifMade` does. Where there is no store, its time is all there is to judge. */
	async #servePerson<A, C extends ProblemCode>(
		call: string,
		calling: Calling,
		by: BySignIn,
		nobody: Answer<A, C>,
		effect: Effect.Effect<A, Refusal<C | "auth.unauthorized">, Services>,
	): Promise<Answer<A, C | "auth.unauthorized">> {
		return this.#ifMade<A, C | "auth.unauthorized">(
			call,
			calling,
			this.#isGood(by) ? nobody : OVER,
			effect,
		);
	}

	#isGood(by: BySignIn): boolean {
		return isGoodAt(by, this[clockHook]().currentTimeMillisUnsafe());
	}

	async devices(by: BySignIn, may: May, calling: Calling): ReturnType<StoreStub["devices"]> {
		const store = this.ctx.id.toString();

		return this.#servePerson(
			"devices",
			calling,
			by,
			{ value: { store, ...EMPTY } },
			change(listed(store, by, may)),
		);
	}

	/** Registers a device. The first whose signatures are good makes the store. */
	async register(
		by: Registrar,
		registration: Registration,
		calling: Calling,
	): ReturnType<StoreStub["register"]> {
		if (this.#outdatedFor(calling)) {
			return { outdated: true };
		}

		const store = this.ctx.id.toString();

		const read = await Effect.runPromise(
			checked(store, registration).pipe(
				Effect.map((device) => ({ device })),
				Effect.catchTag("Refusal", (refusal) => Effect.succeed(REFUSED(refusal))),
				// The store may not be made yet, and its logger with it.
				Effect.provide(loggerLayer(CONNECT)),
			),
		);

		if ("refused" in read) {
			return read;
		}

		// Judged again in the change itself. Here it keeps a call that came too late from making a store.
		if (!this.#isGood(by)) {
			return OVER;
		}

		return this.#run("register", this.#made(), register(store, by, read.device));
	}

	/**
	 * Erases the person, whose account was deleted. One who never used Connect is written down as erased
	 * too, or a token they still hold could begin a store that nobody would ever erase.
	 */
	async erase(goodFor: number, calling: Calling): Promise<Answer<Erased>> {
		return this.#outdatedFor(calling)
			? { outdated: true }
			: this.#run("erase", this.#made(), erase(goodFor));
	}

	/**
	 * Ends one of the person's sign-ins. One who never used Connect has that written down too, or a token
	 * it still has could register a device.
	 */
	async endSignIn(signIn: string, goodFor: number, calling: Calling): Promise<Answer<void>> {
		return this.#outdatedFor(calling)
			? { outdated: true }
			: this.#run("endSignIn", this.#made(), endSignIn(signIn, goodFor));
	}

	/** Stops the account, one that was deleted too: its tunnels may be waiting still. */
	async stop(saidAt: number, calling: Calling): ReturnType<StoreStub["stop"]> {
		return this.#ifMade("stop", calling, NO_STORE, stop(saidAt));
	}

	async lift(saidAt: number, calling: Calling): ReturnType<StoreStub["lift"]> {
		return this.#ifMade("lift", calling, NO_STORE, lift(saidAt));
	}

	async remove(
		by: BySignIn,
		removal: RemovalRequest,
		may: May,
		calling: Calling,
	): ReturnType<StoreStub["remove"]> {
		const noMac = may === "everything" ? NO_DEVICE : REFUSED(refuse("auth.not_allowed"));

		const nobody =
			removal.mac === undefined ? { value: { orders: [], wasRegistered: false } } : noMac;

		return this.#servePerson("remove", calling, by, nobody, remove(by, removal, may));
	}

	async removal(
		by: BySignIn,
		order: string,
		may: May,
		calling: Calling,
	): ReturnType<StoreStub["removal"]> {
		return this.#servePerson(
			"removal",
			calling,
			by,
			REFUSED(refuse("removal.not_found")),
			change(removalAnswer(by, order, may)),
		);
	}

	async openWindow(
		by: BySignIn,
		holder: string,
		calling: Calling,
	): ReturnType<StoreStub["openWindow"]> {
		return this.#servePerson("openWindow", calling, by, NO_DEVICE, openWindow(by, holder));
	}

	/** Answers one call of a Mac's, which it signed: `effect`, of the Mac whose key that was. */
	async #serveMac<A, C extends ProblemCode>(
		call: string,
		calling: Calling,
		by: SignedBy,
		effect: (mac: string) => Effect.Effect<A, Refusal<C>, Services>,
	): Promise<Answer<A, C | MacRefuses>> {
		return this.#ifMade<A, C | MacRefuses>(
			call,
			calling,
			NO_MAC,
			Effect.flatMap(admitMac(by), effect),
		);
	}

	async setAddress(
		by: SignedBy,
		address: AddressRequest,
		calling: Calling,
	): ReturnType<StoreStub["setAddress"]> {
		return this.#serveMac("setAddress", calling, by, (mac) => setAddress(mac, address));
	}

	async macs(by: SignedBy, calling: Calling): ReturnType<StoreStub["macs"]> {
		return this.#serveMac("macs", calling, by, (mac) => change(otherMacs(mac)));
	}

	async makeTunnel(by: SignedBy, calling: Calling): ReturnType<StoreStub["makeTunnel"]> {
		return this.#serveMac("makeTunnel", calling, by, startTunnel);
	}

	async tunnel(by: SignedBy, calling: Calling): ReturnType<StoreStub["tunnel"]> {
		return this.#serveMac("tunnel", calling, by, tunnelOf);
	}

	async replaceTunnelKey(
		by: SignedBy,
		calling: Calling,
	): ReturnType<StoreStub["replaceTunnelKey"]> {
		return this.#serveMac("replaceTunnelKey", calling, by, replaceTunnelKey);
	}

	async moveTunnel(by: SignedBy, calling: Calling): ReturnType<StoreStub["moveTunnel"]> {
		return this.#serveMac("moveTunnel", calling, by, moveTunnel);
	}

	async removeTunnel(by: SignedBy, calling: Calling): ReturnType<StoreStub["removeTunnel"]> {
		return this.#serveMac("removeTunnel", calling, by, removeTunnel);
	}

	async waiting(by: SignedBy, id: string, calling: Calling): ReturnType<StoreStub["waiting"]> {
		return this.#serveMac("waiting", calling, by, (mac) => needsPerson(mac, id));
	}

	async settled(by: SignedBy, id: string, calling: Calling): ReturnType<StoreStub["settled"]> {
		return this.#serveMac("settled", calling, by, (mac) => settled(mac, id));
	}

	/** Opens a WebSocket: the only request a store is ever sent, and only by the edge (`storeOf`). */
	override async fetch(request: Request): Promise<Response> {
		const { dial, calling } = Schema.decodeUnknownSync(Dialling)(request.headers.get(DIAL_HEADER));

		const answer =
			dial.to === "window"
				? await this.#servePerson(
						"pair",
						calling,
						dial.by,
						REFUSED(refuse("not_found")),
						pair(dial.by, dial.window, dial.seat),
					)
				: await this.#serveMac("live", calling, dial.by, (mac) =>
						openLive(mac, dial.by, dial.taken, dial.pass),
					);

		return "value" in answer
			? new Response(null, { status: 101, webSocket: answer.value })
			: Response.json(answer);
	}

	override async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
		const tag = carriedBy(socket)?.tag;

		if (tag === undefined) {
			giveUp(socket);

			return;
		}

		if (this.#runtime === undefined) {
			return;
		}

		const answer = await this.#run(
			"message",
			this.#runtime,
			this.#inOrder.withPermit(
				Effect.suspend(() => {
					// One closed here, as when its Mac was removed, has nothing more to say. It may have been only
					// now, by a message before this one.
					if (isClosedHere(socket)) {
						return Effect.void;
					}

					return tag.startsWith(macTag(""))
						? hear(socket, tag, message)
						: passOn(socket, tag, message);
				}),
			),
		);

		// It failed here, not there: the Mac connects again and says it again.
		if ("refused" in answer) {
			giveUp(socket);
		}
	}

	override async webSocketClose(socket: WebSocket, code: number, reason: string): Promise<void> {
		const tag = carriedBy(socket)?.tag;
		const pinged = this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime();

		if (this.#runtime !== undefined && tag !== undefined) {
			await this.#run(
				"left",
				this.#runtime,
				this.#inOrder.withPermit(
					tag.startsWith(macTag("")) ? leftLive(tag, pinged) : leftWindow(tag),
				),
			);
		}

		answerClose(socket, code, reason);
	}

	override async webSocketError(socket: WebSocket): Promise<void> {
		await this.webSocketClose(socket, 1011, "The connection failed.");
	}

	override async alarm(): Promise<void> {
		const runtime = this.#runtime;

		if (runtime === undefined) {
			return;
		}

		await this.#byItself(runtime, runDue());
	}
}

/** A call that died: logged once, here, and answered with fixed text. */
const failed = (call: string, cause: Cause.Cause<never>) => {
	const defect = cause.reasons.find(Cause.isDieReason)?.defect;

	return Effect.logError("A call died", cause).pipe(
		Effect.annotateLogs({ event: EVENTS.callFailed, "loopback.call": call }),
		Effect.as(
			REFUSED(
				Predicate.isTagged(defect, "StorageFailed") &&
					Predicate.hasProperty(defect, "retryable") &&
					defect.retryable === true
					? refuseFor("retry_later", 1)
					: refuse("server.defect"),
			),
		),
	);
};

/** The store's class for a deployment, with whichever of its two ports the deployment has. */
export const connectStore = <Env>({
	tunnels,
	phone,
}: ConnectPorts<Env> = {}): typeof ConnectStore<Env> =>
	class extends ConnectStore<Env> {
		protected override [portsHook]() {
			return { tunnels: tunnels?.(this.env), phone: phone?.(this.env) };
		}
	};
