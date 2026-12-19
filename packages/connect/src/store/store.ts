import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-do";
import { loggerLayer } from "@loopbacktools/server/log";
import { buildOf, restarter } from "@loopbacktools/server/restart";
import type { Calling } from "@loopbacktools/server/restart";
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
	Devices,
	ProblemCode,
	Registered,
	Registration,
	RemovalRequest,
	Removals,
	WindowOpened,
} from "../contract/index.ts";
import { REVISION } from "../contract/schema.ts";
import { refuse, refuseFor } from "../domain/refusals.ts";
import type { Refusal } from "../domain/refusals.ts";
import { CONNECT, EVENTS } from "../log/index.ts";
import { DIAL_HEADER, Dialling, REFUSED, RESTART_REASON } from "./calls.ts";
import type { Answer, StoreStub } from "./calls.ts";
import { checked, listed, register } from "./devices.ts";
import { nextDue, runDue } from "./due.ts";
import { hear, leftLive, openLive } from "./live.ts";
import { MIGRATIONS } from "./migrations.ts";
import type { Phone, Tunnels } from "./ports.ts";
import { remove } from "./removals.ts";
import { macTag, Sockets, socketsOf } from "./sockets.ts";
import { storedCall } from "./storage.ts";
import { leftWindow, openWindow, pair, passOn } from "./windows.ts";

/** What a deployment gives the store, each read from its environment once. */
export interface ConnectPorts<Env> {
	readonly tunnels?: (env: Env) => Tunnels;
	readonly phone?: (env: Env) => Phone;
}

/** Where a test gives the store a clock of its own. */
export const clockHook: unique symbol = Symbol("loopback/connect/clock");

type Services = SqlClient.SqlClient | Sockets;

/** How long after a failed alarm the store tries again. */
const ALARM_AGAIN_MS = 60_000;

/** What a store nobody has registered in answers, writing nothing. */
const EMPTY = { devices: [], windows: [], removals: [] };

const NO_DEVICE = REFUSED(refuse("device.not_found"));

/**
 * A person's store: their devices and what is under way between them, in one Durable Object. It keeps no
 * permission to anything. It is made by the first device that registers, and until then holds nothing,
 * so asking about a person who never used Connect leaves nothing behind.
 */
export class ConnectStore<Env = unknown> extends DurableObject<Env> implements StoreStub {
	#runtime: ManagedRuntime.ManagedRuntime<Services, never> | undefined;
	readonly #outdatedFor: (caller: Calling | undefined) => boolean;
	/** Messages are taken one at a time, in the order they came. */
	readonly #inOrder = Semaphore.makeUnsafe(1);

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

	/** Makes the store's tables, or brings them up to date, before it takes another call. */
	async #open(): Promise<ManagedRuntime.ManagedRuntime<Services, never>> {
		const runtime = ManagedRuntime.make(
			SqliteMigrator.layer({ loader: Migrator.fromRecord(MIGRATIONS) }).pipe(
				Layer.provideMerge(SqliteClient.layer({ storage: this.ctx.storage })),
				Layer.merge(Layer.succeed(Sockets, socketsOf(this.ctx))),
				Layer.merge(loggerLayer(CONNECT)),
				Layer.orDie,
			),
		);

		await runtime.runPromise(Effect.void);
		this.#runtime = runtime;

		return runtime;
	}

	/** Runs `effect`, sets the alarm for what it left to do, and answers what it came to. */
	async #run<A, C extends ProblemCode>(
		call: string,
		runtime: ManagedRuntime.ManagedRuntime<Services, never>,
		effect: Effect.Effect<A, Refusal<C>, Services>,
	): Promise<Answer<A>> {
		const exit = await runtime.runPromiseExit(
			effect.pipe(
				Effect.tap(() => this.#setAlarm()),
				Effect.provideService(Clock.Clock, this[clockHook]()),
				Effect.map((value) => ({ value })),
				Effect.catchTag("Refusal", (refusal) => Effect.succeed(REFUSED(refusal))),
				Effect.catchCause((cause) => failed(call, cause)),
			),
		);

		return Exit.isSuccess(exit) ? exit.value : REFUSED(refuse("server.defect"));
	}

	#setAlarm(): Effect.Effect<void, never, Services> {
		return Effect.gen({ self: this }, function* () {
			const due = yield* nextDue();
			const set = yield* storedCall(async () => this.ctx.storage.getAlarm());

			if (due === undefined) {
				if (set !== null) {
					yield* storedCall(async () => this.ctx.storage.deleteAlarm());
				}
			} else if (set !== due) {
				yield* storedCall(async () => this.ctx.storage.setAlarm(due));
			}
		});
	}

	/**
	 * Answers one call: `effect`, or `nobody` where no device was ever registered. A call from newer code
	 * runs nothing, and the store restarts onto that code.
	 */
	async #serve<A, C extends ProblemCode>(
		call: string,
		calling: Calling,
		nobody: Answer<A>,
		effect: () => Effect.Effect<A, Refusal<C>, Services>,
	): Promise<Answer<A>> {
		if (this.#outdatedFor(calling)) {
			return { outdated: true };
		}

		return this.#runtime === undefined ? nobody : this.#run(call, this.#runtime, effect());
	}

	async devices(calling: Calling): Promise<Answer<Devices>> {
		const store = this.ctx.id.toString();

		return this.#serve("devices", calling, { value: { store, ...EMPTY } }, () => listed(store));
	}

	/** Registers a device. The first whose signatures are good makes the store. */
	async register(
		person: string,
		registration: Registration,
		calling: Calling,
	): Promise<Answer<Registered>> {
		if (this.#outdatedFor(calling)) {
			return { outdated: true };
		}

		const store = this.ctx.id.toString();

		const read = await Effect.runPromise(
			checked(store, registration).pipe(
				Effect.map((device) => ({ device })),
				Effect.catchTag("Refusal", (refusal) => Effect.succeed(REFUSED(refusal))),
			),
		);

		if ("refused" in read) {
			return read;
		}

		const runtime =
			this.#runtime ??
			(await this.ctx.blockConcurrencyWhile(async () => this.#runtime ?? this.#open()));

		return this.#run("register", runtime, register(store, person, read.device));
	}

	async remove(removal: RemovalRequest, calling: Calling): Promise<Answer<Removals>> {
		return this.#serve(
			"remove",
			calling,
			removal.device === undefined ? NO_DEVICE : { value: { orders: [] } },
			() => remove(removal),
		);
	}

	async openWindow(holder: string, calling: Calling): Promise<Answer<WindowOpened>> {
		return this.#serve("openWindow", calling, NO_DEVICE, () => openWindow(holder));
	}

	/** Opens a WebSocket: the only request a store is ever sent, and only by the edge (`storeOf`). */
	override async fetch(request: Request): Promise<Response> {
		const { dial, calling } = Schema.decodeUnknownSync(Dialling)(request.headers.get(DIAL_HEADER));

		const answer =
			dial.to === "window"
				? await this.#serve("pair", calling, REFUSED(refuse("not_found")), () =>
						pair(dial.window, dial.seat),
					)
				: await this.#serve("live", calling, REFUSED(refuse("signature.invalid")), () =>
						openLive(dial.by),
					);

		return "value" in answer
			? new Response(null, { status: 101, webSocket: answer.value })
			: Response.json(answer);
	}

	override async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
		const tag = this.ctx.getTags(socket)[0];

		if (this.#runtime === undefined || tag === undefined) {
			return;
		}

		const answer = await this.#run(
			"message",
			this.#runtime,
			this.#inOrder.withPermit(
				tag.startsWith(macTag("")) ? hear(socket, tag, message) : passOn(socket, tag, message),
			),
		);

		// It failed here, not there: the Mac connects again and says it again.
		if ("refused" in answer) {
			socket.close(1011, "Something went wrong here. Connect again.");
		}
	}

	override async webSocketClose(socket: WebSocket, code: number, reason: string): Promise<void> {
		const tag = this.ctx.getTags(socket)[0];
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

		try {
			socket.close(code, reason);
		} catch {
			// Already closed, as it is on compatibility dates that answer a close by themselves.
		}
	}

	override async webSocketError(socket: WebSocket): Promise<void> {
		await this.webSocketClose(socket, 1011, "The connection failed.");
	}

	override async alarm(): Promise<void> {
		const runtime = this.#runtime;

		if (runtime === undefined) {
			return;
		}

		const exit = await runtime.runPromiseExit(
			runDue().pipe(
				Effect.andThen(this.#setAlarm()),
				Effect.provideService(Clock.Clock, this[clockHook]()),
				Effect.tapCause((cause) =>
					Effect.logError("A store's alarm failed, and is set again", cause).pipe(
						Effect.annotateLogs({ event: EVENTS.alarmFailed }),
					),
				),
			),
		);

		if (Exit.isFailure(exit)) {
			await this.ctx.storage.setAlarm(Date.now() + ALARM_AGAIN_MS);
		}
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
export const connectStore = <Env>(_ports: ConnectPorts<Env> = {}): typeof ConnectStore<Env> =>
	class extends ConnectStore<Env> {};
