import { SqliteClient } from "@effect/sql-sqlite-do";
import { BUILD_HEADER, REVISION_HEADER, type ServerEvent } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { DurableObject } from "cloudflare:workers";
import { Cause, Effect, Exit, Layer, Logger, ManagedRuntime } from "effect";
import type { SqlClient } from "effect/sql";
import { readArguments } from "./arguments.ts";
import { migrations } from "./migrations.ts";
import { Alarm, type AlarmJob } from "./alarm.ts";
import { PeopleStore } from "./groups-store.ts";
import { callCancelled, followsJob, snapshot, startWaiting, stopWaiting } from "./operations.ts";
import { IdentityStore } from "./outbox-store.ts";
import {
	buildOf,
	type CallEnvelope,
	encodeExit,
	type ExitJson,
	isLater,
	LEFT_FRAME,
	type OperationName,
	Outdated,
	REPLY_FRAME,
	RESTART_REASON,
	type SpaceFailure,
} from "./rpc.ts";
import { Host } from "./services.ts";
import { AskStore, TicketStore, UploadStore } from "./store.ts";
import { spaceOperations } from "./tables.ts";

/** The subprotocol an inbox speaks on the event socket. */
export const EVENTS_PROTOCOL = "loopback.v1";

/** How long a space that has refused newer code waits before restarting: long enough to answer. */
const RESTART_DELAY_MS = 100;

/**
 * What a socket is, kept with it through hibernation: an inbox's event socket, or an agent's wait on
 * one ask, and the code that accepted it. A socket accepted before sockets were told apart has no
 * `kind`, and is an inbox's.
 */
type Accepted =
	| { readonly kind?: "inbox"; readonly revision: number; readonly build: string | null }
	| {
			readonly kind: "wait";
			readonly askId: string;
			readonly revision: number;
			readonly build: string | null;
	  };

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

/** What every store's operations need: its tables, its identity, and the object hosting them. */
export type StoreServices = AskStore | UploadStore | TicketStore | IdentityStore | Host;

/** The operations a store serves, by name, each needing every store's services and its own `R`. */
export type OperationTable<R> = Readonly<
	Record<string, (...args: never[]) => Effect.Effect<unknown, SpaceFailure, StoreServices | R>>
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
	#alarm: Alarm<StoreServices>;
	/** The deploy this object's code is from. */
	readonly #ownBuild: string | undefined;
	/** Set once newer code has called: from then on everything is refused until the restart. */
	#restarting = false;

	constructor(ctx: DurableObjectState, env: unknown, kind: StoreKind<R>) {
		super(ctx, env as never);
		this.#kind = kind;
		this.#ownBuild = buildOf(env);
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
		this.#runtime = this.#build();
		this.#alarm = this.#newAlarm();
		// Build the runtime, migrations included, before the object takes any request.
		void ctx.blockConcurrencyWhile(() => this.#runtime.runPromise(Effect.void));
	}

	/** The jobs this store's alarm runs. */
	protected jobs(): readonly AlarmJob<StoreServices>[] {
		return [followsJob];
	}

	/**
	 * What the store must know before it serves a call, told the store the call was meant for; a
	 * defect thrown here fails the call, running nothing. Every call waits for it.
	 */
	protected async admit(_store: CallEnvelope["store"]): Promise<void> {}

	/** What the store must know before it accepts a socket or runs its alarm. */
	protected async ready(): Promise<void> {}

	/** Forgets what the store knew of itself, once it is erased. */
	protected forget(): void {}

	/** Runs an effect in the store's runtime; one that fails or dies rejects with why. */
	protected run<A, E>(effect: Effect.Effect<A, E, StoreServices | R>): Promise<A> {
		return this.#runtime.runPromise(effect);
	}

	#newAlarm(): Alarm<StoreServices> {
		return new Alarm(
			this.ctx.storage,
			() => this.jobs(),
			(effect) => this.#runtime.runPromiseExit(effect),
		);
	}

	#build(): ManagedRuntime.ManagedRuntime<StoreServices | R, never> {
		const sql = SqliteClient.layer({ storage: this.ctx.storage });
		const leases = new Map<string, number>();
		const host = Layer.succeed(
			Host,
			Host.of({
				broadcast: (event) => this.#broadcast(event),
				wake: (askId) => this.#wake(askId),
				leave: (call) => this.#leave(call),
				waiters: (askId) => this.#waiters(askId).length,
				due: (job, at) => Effect.promise(() => this.#alarm.due(job, at)),
				leases,
				ref: this.#kind.ref,
				owner: this.#kind.owner,
			}),
		);
		return ManagedRuntime.make(
			Layer.mergeAll(
				AskStore.layer,
				UploadStore.layer,
				TicketStore.layer,
				IdentityStore.layer,
				this.#kind.layer,
				migrations,
			).pipe(
				Layer.provide(sql),
				Layer.merge(host),
				Layer.merge(Logger.layer([Logger.consoleJson])),
				Layer.orDie,
			),
		);
	}

	/**
	 * Deletes everything the store holds and closes the inboxes watching it. It carries on as an
	 * empty store, knowing nothing of itself: its schema is applied afresh before it takes another
	 * request. An agent waiting on an ask it held has its wait socket closed, and finds the ask gone
	 * when it reconnects.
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
	 * newer space carries on, as does code from before callers named their version, which passes
	 * nothing; an operation the newer space no longer has (as `awaitReply`, before waits moved into
	 * the Worker) fails, and its call ends with an incident.
	 */
	#outdatedFor(
		caller:
			| { readonly revision?: number | undefined; readonly build?: string | undefined }
			| undefined,
	): boolean {
		const newer =
			(caller?.revision ?? REVISION) > REVISION || isLater(caller?.build, this.#ownBuild);
		if (!this.#restarting && !newer) return false;
		if (!this.#restarting) {
			this.#restarting = true;
			setTimeout(() => this.ctx.abort(RESTART_REASON), RESTART_DELAY_MS);
		}
		return true;
	}

	/**
	 * Runs one of the store's operations on the arguments it decodes them to, and answers with its
	 * Exit, encoded for the trip back. Code from before calls carried an envelope passes only its
	 * version, or nothing.
	 */
	async call(
		method: OperationName,
		args: readonly unknown[],
		envelope?: CallEnvelope,
	): Promise<ExitJson> {
		if (this.#outdatedFor(envelope)) return encodeExit(Exit.fail(new Outdated()));
		const operations = this.#kind.operations;
		if (!Object.hasOwn(operations, method)) {
			return encodeExit(Exit.die(new Error(`No operation ${method}`)));
		}
		try {
			await this.admit(envelope?.store);
		} catch (refused) {
			return encodeExit(Exit.die(refused));
		}
		const operation = operations[method] as (
			...args: readonly unknown[]
		) => Effect.Effect<unknown, SpaceFailure, StoreServices | R>;
		return encodeExit(
			await this.#runtime.runPromiseExit(
				Effect.flatMap(readArguments(method, args), (read) => operation(...read)),
			),
		);
	}

	/**
	 * Accepts a WebSocket: an inbox's event socket, sent the space as it stands, or an agent's wait on
	 * one turn of an ask (`/wait/<askId>/<afterSeq>`), which is only ever sent the reply frame.
	 */
	override async fetch(request: Request): Promise<Response> {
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
			return new Response("This space is restarting onto newer code.", {
				status: 503,
				headers: { "Retry-After": "1" },
			});
		}
		await this.ready();
		const url = new URL(request.url);
		const waiting = WAIT_PATH.exec(url.pathname);
		return waiting === null
			? this.#acceptInbox(request)
			: this.#acceptWait(
					decodeURIComponent(waiting[1] ?? ""),
					Number(waiting[2]),
					url.searchParams.get("call") ?? undefined,
				);
	}

	async #acceptInbox(request: Request): Promise<Response> {
		// Read the space first: a socket is only accepted once there is something to send it.
		const current = await this.#runtime.runPromise(snapshot);
		const { 0: client, 1: server } = new WebSocketPair();
		this.ctx.acceptWebSocket(server);
		const accepted: Accepted = { kind: "inbox", revision: REVISION, build: this.#ownBuild ?? null };
		server.serializeAttachment(accepted);
		const first: ServerEvent = { type: "snapshot", snapshot: current };
		server.send(JSON.stringify(first));
		const offered = (request.headers.get("Sec-WebSocket-Protocol") ?? "")
			.split(",")
			.map((protocol) => protocol.trim());
		return new Response(null, {
			status: 101,
			webSocket: client,
			...(offered.includes(EVENTS_PROTOCOL)
				? { headers: { "Sec-WebSocket-Protocol": EVENTS_PROTOCOL } }
				: {}),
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
	 * finds it either way.
	 */
	async #acceptWait(askId: string, afterSeq: number, call?: string): Promise<Response> {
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
		const started = await this.#runtime.runPromiseExit(
			startWaiting(askId, afterSeq).pipe(
				Effect.catchTag("AskNotFound", () => Effect.succeed("missing" as const)),
			),
		);
		if (Exit.isFailure(started) || started.value === "missing") {
			// Never handed over, so never counted as an agent waiting.
			server.close(1000, "No wait was started.");
			if (Exit.isFailure(started)) throw Cause.squash(started.cause);
			return new Response("No such ask.", { status: 404 });
		}
		if (call !== undefined && (await this.#runtime.runPromise(callCancelled(call)))) {
			server.send(LEFT_FRAME);
		} else if (started.value) {
			server.send(REPLY_FRAME);
		}
		return new Response(null, { status: 101, webSocket: client });
	}

	/** Wakes for the earliest of its jobs, and runs each that is due. */
	override async alarm(): Promise<void> {
		await this.ready();
		await this.#alarm.fire();
	}

	/**
	 * Inboxes and waiting Workers only send keep-alive pings, which the auto-response answers without
	 * waking us.
	 */
	override async webSocketMessage(): Promise<void> {}

	/** A socket closed. A wait's closing is what tells inboxes its agent has stopped waiting. */
	override async webSocketClose(socket: WebSocket, code: number, reason: string): Promise<void> {
		// Completes the close on compatibility dates before automatic replies to a close (2026-04-07).
		try {
			socket.close(code, reason);
		} catch {
			// Already closed.
		}
		const accepted = socket.deserializeAttachment() as Accepted | null;
		if (accepted?.kind !== "wait") return;
		await this.ready();
		await this.#runtime.runPromise(stopWaiting(accepted.askId));
	}

	/** The wait sockets open on an ask. One closing is no longer counted. */
	#waiters(askId: string): WebSocket[] {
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
	 * Whether a socket was accepted by other code than this. A hibernated socket stays open while its
	 * space moves onto new code, so an inbox could go on hearing frames its page can't read, and never
	 * learn that Loopback was updated.
	 */
	#acceptedByOther(socket: WebSocket): boolean {
		const by = socket.deserializeAttachment() as Accepted | null;
		return by?.revision !== REVISION || by.build !== (this.#ownBuild ?? null);
	}

	/**
	 * Sends every inbox the event. One whose socket other code accepted is closed instead: it
	 * reconnects onto this code, and hears from the server that it is newer. Wait sockets hear only
	 * the reply frame.
	 */
	#broadcast(event: ServerEvent): Effect.Effect<void> {
		return Effect.sync(() => {
			const frame = JSON.stringify(event);
			for (const socket of this.ctx.getWebSockets()) {
				const accepted = socket.deserializeAttachment() as Accepted | null;
				if (accepted?.kind === "wait") continue;
				try {
					if (this.#acceptedByOther(socket)) {
						socket.close(RECONNECT_ONTO_NEW_CODE, "Loopback was updated.");
					} else {
						socket.send(frame);
					}
				} catch {
					// A socket that is closing misses the frame; it gets a fresh snapshot on reconnect.
				}
			}
		});
	}
}

/**
 * A workspace's own store, named by the workspace: the asks from before people had stores of
 * their own, which everyone in it sees, and the registry of its people's stores. Its ref is its
 * object id.
 */
export class Space extends Store<PeopleStore> {
	constructor(ctx: DurableObjectState, env: unknown) {
		super(ctx, env, {
			operations: spaceOperations,
			layer: PeopleStore.layer,
			ref: ctx.id.toString(),
			owner: () => undefined,
		});
	}
}
