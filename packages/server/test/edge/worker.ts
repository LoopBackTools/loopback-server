// The edge's tests run against the edge as a deployment exports it, beside the core it calls, its
// stores reading the clock a test holds for its workspace (`../core/clock.ts`).
import type { Me } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import type { AskChange } from "@loopbacktools/contract/schema";
import { DurableObject, exports, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { Cause, Effect, Layer, Predicate } from "effect";
import type { Clock } from "effect";
import {
	AskEvents,
	AskEventsUnavailable,
	Attention,
	AttentionUnavailable,
	Core,
	coreReadyHook,
	Space as CoreSpace,
	withPorts,
} from "../../src/core/index.ts";
import {
	jobsHook,
	readyHook,
	refusesInboxHook,
	readingHook,
	clockHook,
	Store,
} from "../../src/core/space/object.ts";
import type { CallEnvelope, OperationName } from "../../src/core/space/rpc.ts";
import { SpaceUnreachable } from "../../src/core/space/services.ts";
import type { StoreNamespaces } from "../../src/core/spaces.ts";
import { createEdge, rpcOf } from "../../src/edge/index.ts";
import { Room as SharedRoom, roomNowHook } from "../../src/core/space/room.ts";
import { roomSocketNow } from "../core/room-clock.ts";
import { CallFailed, CODE_TEXT, isCallFailed } from "../../src/log/service.ts";
import { coreCalls } from "../../src/rpc/calls.ts";
import { eventsUpgrade } from "../../src/rpc/index.ts";
import type { Caller, PauseWord } from "../../src/rpc/index.ts";
import type { CoreRpc } from "../../src/rpc/wire.ts";
import { storeClock } from "../core/clock.ts";
import { flaky } from "../core/r2.ts";
import { PORTS } from "./deployment.ts";
import { fixture } from "./fixture-mount.ts";

export default createEdge(PORTS);

export { Core } from "../../src/core/index.ts";

/** The edge with a mount, which answers how the request it was handed came: its method and its body. */
const mounted = createEdge(PORTS, [
	fixture(undefined, async (request) => {
		const hasBody = request.body !== null;

		return Response.json({
			method: request.method,
			hasBody,
			length: request.headers.get("Content-Length"),
			pieces: request.headers.get("Transfer-Encoding"),
			text: await request.text(),
		});
	}).mount,
]);

/** The edge with a mount, as another Worker reaches it. */
export class MountedEdge extends WorkerEntrypoint<Env> {
	override async fetch(request: Request) {
		return mounted.fetch(request, this.env, this.ctx);
	}
}

/** A thread's room, counting each socket's frames by the moment a test holds it at (`./room-clock.ts`). */
export class Room extends SharedRoom {
	protected override [roomNowHook](socket: { readonly client: string }): number {
		return roomSocketNow(socket.client);
	}
}

/**
 * What a store a test steers unreachable rejects a call with, as the platform rejects a call to an
 * object it can't reach: an error quoting the test's words, which the platform marks as nothing it
 * may try again.
 */
const unreached = (words: string) => new Error(`internal error; reference = ${words}`);

/**
 * The workspace's store, as the core exports it, reading the clock its workspace is held at. While
 * `unreachable` holds words, this store rejects every call, and every socket's upgrade (`unreached`).
 */
export class Space extends CoreSpace {
	unreachable: string | undefined = undefined;

	override async call(method: OperationName, args: ReadonlyArray<unknown>, envelope: CallEnvelope) {
		if (this.unreachable !== undefined) {
			throw unreached(this.unreachable);
		}

		return super.call(method, args, envelope);
	}

	override async fetch(request: Request) {
		if (this.unreachable !== undefined) {
			throw unreached(this.unreachable);
		}

		return super.fetch(request);
	}

	protected override [clockHook](): Clock.Clock {
		return storeClock(this.ctx);
	}
}

/**
 * How a person's store fails as it gets ready, with an error quoting a test's words that carries the
 * marks the test gives it: of that error itself (`defect`); of that error thrown by its storage as
 * it reads whose store it is, as the platform throws one, which SQLite on a Durable Object wraps in a
 * `SqlError` (`sql`); or twice at once, of an error quoting the words and, beside it, the marked one
 * (`twice`).
 */
export type Unready = "defect" | "sql" | "twice";

/** What the test Worker records, and how a test steers every person's store. */
interface Recording {
	readonly published: Array<Array<AskChange>>;
	accepting: boolean;
	unready: string | undefined;
	unreadyMarks: Readonly<Record<string, boolean>> | undefined;
	unreadyThrough: Unready;
	/** Whether the attention port takes the next batch of people. */
	hinting: boolean;
}

/**
 * Every batch the deployment's ask-events port has taken, in order, from every store, and whether it
 * takes the next: read each time the port is called, so a test turns it off and on between calls.
 * While `unready` holds words, a person's store fails as it gets ready, as `unreadyThrough` says,
 * with an error quoting them, which carries the marks `unreadyMarks` holds, as the platform marks a
 * reset it says may be tried again.
 */
const recording: Recording = {
	published: [],
	accepting: true,
	unready: undefined,
	unreadyMarks: undefined,
	unreadyThrough: "defect",
	hinting: true,
};

/** An ask-events port that keeps each batch it is handed, or refuses it while it isn't accepting. */
const recorder = Layer.succeed(
	AskEvents,
	AskEvents.of({
		publish: (changes) =>
			Effect.suspend(() =>
				recording.accepting
					? Effect.sync(() => {
							recording.published.push([...changes]);
						})
					: Effect.fail(new AskEventsUnavailable({ reason: "The recording port is refusing." })),
			),
	}),
);

/** An attention port that takes each batch, or refuses it while it isn't hinting. */
const hints = Layer.succeed(
	Attention,
	Attention.of({
		publish: () =>
			Effect.suspend(() =>
				recording.hinting
					? Effect.succeed({ untaken: [] })
					: Effect.fail(new AttentionUnavailable({ reason: "The recording port is refusing." })),
			),
	}),
);

/**
 * What a reply's words begin with when its store is to fail as it reads them, as a store fails on a
 * foreign error: it reads them with `JSON.parse`, whose `SyntaxError` quotes them.
 */
export const GARBLED = "garbled ";

/** The words of a reply among a call's arguments that begin with `GARBLED`, if any do. */
const garbledIn = (args: ReadonlyArray<unknown>): string | undefined => {
	const found = new RegExp(String.raw`"(${GARBLED}[^"\\]*)"`).exec(JSON.stringify(args));

	return found?.[1];
};

/**
 * A person's store as a host that takes the changes to its asks exports it: `withPorts`, given an
 * ask-events port that records what it takes, for a test to read and steer through the store. A reply whose
 * words begin with `GARBLED` dies as the store reads it, with the `SyntaxError` that `JSON.parse` of
 * the words throws, which quotes them: a foreign error holding what someone wrote, deep in a store.
 *
 * Each store is steered on its own as well. While `unreachable` holds words, it rejects every call
 * (`unreached`). While `dying` holds words, every call it runs dies twice at once, as an operation
 * that reached a store that never answered might while another part of it died: of
 * `SpaceUnreachable`, and beside it of an error quoting them. Once `erasesOnAccept` is set, the
 * next inbox socket it accepts erases it as it asks whether to refuse the socket's person
 * (`[refusesInboxHook]`), and waits on the erasure, which interrupts it. Once `holdAlarm` is
 * called, the next run of its alarm holds at its last job until `letAlarmGo`, as a job waiting on
 * something slow holds it, and `alarmHeld` resolves once it holds there. It keeps the headers of
 * every socket upgrade it is handed (`upgrades`), so a test can read what reached the store.
 */
export class Person extends withPorts(() => Layer.merge(recorder, hints)).Person {
	readonly recording = recording;
	/** The arming of `DyingSocketsCore`'s people's binding, reached through any store, as it is one per runtime. */
	readonly dyingIds = dyingIds;
	/** The headers of each socket upgrade this store was handed, as it was handed them, in order. */
	readonly upgrades: Array<Readonly<Record<string, string>>> = [];
	unreachable: string | undefined = undefined;
	dying: string | undefined = undefined;
	erasesOnAccept = false;
	#garbled: string | undefined;
	/** What the alarm's last job waits on, while a test holds the alarm. */
	#hold: PromiseWithResolvers<void> | undefined;
	#held = Promise.withResolvers<void>();

	/** Holds the next run of the store's alarm at its last job, until `letAlarmGo`. */
	holdAlarm(): void {
		this.#hold = Promise.withResolvers();
		this.#held = Promise.withResolvers();
	}

	/** Resolves once the alarm holds at its last job. */
	get alarmHeld(): Promise<void> {
		return this.#held.promise;
	}

	/** Lets the alarm go on past its last job, if it holds there. */
	letAlarmGo(): void {
		this.#hold?.resolve();
		this.#hold = undefined;
	}

	protected override [jobsHook]() {
		const held = {
			name: "held",
			run: Effect.suspend(() => {
				const hold = this.#hold;

				if (hold === undefined) {
					return Effect.succeed(null);
				}

				this.#held.resolve();

				return Effect.as(
					Effect.promise(() => hold.promise),
					null,
				);
			}),
		};

		return [...super[jobsHook](), held];
	}

	override async fetch(request: Request) {
		this.upgrades.push(Object.fromEntries(request.headers));

		return super.fetch(request);
	}

	override async call(method: OperationName, args: ReadonlyArray<unknown>, envelope: CallEnvelope) {
		if (this.unreachable !== undefined) {
			throw unreached(this.unreachable);
		}

		this.#garbled = method === "reply" ? garbledIn(args) : undefined;

		return super.call(method, args, envelope);
	}

	protected override [readyHook]() {
		return Effect.suspend(() => {
			const { unready, unreadyMarks, unreadyThrough } = recording;

			if (unready === undefined) {
				return super[readyHook]();
			}

			const failure = Object.assign(new Error(`The store isn't ready: ${unready}`), unreadyMarks);

			switch (unreadyThrough) {
				case "defect":
					return Effect.die(failure);
				case "sql":
					return Effect.acquireUseRelease(
						Effect.sync(() => {
							const { sql } = this.ctx.storage;

							Object.assign(sql, {
								exec: () => {
									throw failure;
								},
							});

							return sql;
						}),
						() => super[readyHook](),
						(sql) =>
							Effect.sync(() => {
								Reflect.deleteProperty(sql, "exec");
							}),
					);
				case "twice":
					return Effect.failCause(
						Cause.fromReasons<never>([
							Cause.makeDieReason(new Error(`The store failed beside it: ${unready}`)),
							Cause.makeDieReason(failure),
						]),
					);
			}
		});
	}

	protected override [refusesInboxHook](person: string) {
		if (!this.erasesOnAccept) {
			return super[refusesInboxHook](person);
		}

		this.erasesOnAccept = false;

		return Effect.andThen(
			Effect.promise(() => this.erase()),
			Effect.never,
		);
	}

	protected override [readingHook](reader: Me) {
		const garbled = this.#garbled;
		this.#garbled = undefined;
		const { dying } = this;

		if (dying !== undefined) {
			return Effect.failCause(
				Cause.fromReasons<never>([
					Cause.makeDieReason(new SpaceUnreachable({ cause: unreached(dying) })),
					Cause.makeDieReason(new Error(`The store died beside it: ${dying}`)),
				]),
			);
		}

		return garbled === undefined
			? super[readingHook](reader)
			: Effect.sync(
					// SAFETY: a test garbles the reader on purpose, as the JSON of a reader the store reads
					// as a Me, to see what the store does with it.
					// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the garbled reader is handed on unchecked, which is the point: checking it would refuse what the test means the store to meet
					() => JSON.parse(garbled) as Me,
				);
	}

	protected override [clockHook](): Clock.Clock {
		return storeClock(this.ctx);
	}
}

/**
 * A core whose deployment runs a readiness of its own after the core's (`coreReadyHook`), as a host
 * whose cores serve Messages waits on Messages' readiness: one that isn't ready yet, as Messages'
 * directory isn't while a new core's stores don't answer, so the hook dies with what Messages'
 * adapter raises for it, `CallFailed` of `StoreUnreachable`, which Messages logged as a warning.
 */
export class HookedCore extends Core {
	protected override [coreReadyHook](space: string) {
		return Effect.logWarning("A store didn't answer a call to Messages' core").pipe(
			Effect.annotateLogs({ event: "messages.store_unreachable", "loopback.call": "ready" }),
			Effect.andThen(
				Effect.die(
					new CallFailed({
						error: { code: "StoreUnreachable", message: CODE_TEXT.StoreUnreachable },
						call: "ready",
						space,
					}),
				),
			),
		);
	}
}

/** A core one revision behind the edge, as one is until its own deploy lands. */
export class OldCore extends Core {
	override async revision() {
		return REVISION - 1;
	}
}

/**
 * A core made moments ago, as it is for its first seconds: its Worker's `Person` class isn't bound
 * yet, and its `Space` is.
 */
export class UnboundCore extends Core {
	protected static override readonly stores: StoreNamespaces = {
		space: () => exports.Space,
		person: () => undefined,
	};
}

/** What a misplaced core's `LOOPBACK_STORE_LOCATION` is set to: no location at all. */
export const MISPLACED = "the-moon";

/** A core deployed with a `LOOPBACK_STORE_LOCATION` that is no location (`MISPLACED`). */
export class MisplacedCore extends Core {
	constructor(ctx: ExecutionContext, env: Env) {
		super(ctx, { ...env, LOOPBACK_STORE_LOCATION: MISPLACED });
	}
}

/**
 * A core over R2 as it is now and then under load (`flaky`): the first read and the first delete
 * each of its calls asks R2 for fail, and R2 answers the rest.
 */
export class FlakyFilesCore extends Core {
	constructor(ctx: ExecutionContext, env: Env) {
		super(ctx, { ...env, FILES: flaky(env.FILES, 1) });
	}
}

/**
 * A core that answers an event socket's upgrade with the headers the edge forwarded it, as JSON, so a
 * test can read what the edge passed on.
 */
export class EchoCore extends Core {
	override async fetch(request: Request) {
		return Response.json(Object.fromEntries(request.headers));
	}
}

/**
 * What the unencodable store answers a ticket's issue with: the words a test sets, beside a number
 * JSON has no form for. One for every such store in this runtime, read at each call, so a test sets
 * it through the store.
 */
interface Unencodable {
	words: string;
}

const unencodable: Unencodable = { words: "" };

/**
 * A person's store whose one operation, the issue of a ticket onto its feed, answers what no typed
 * operation does: an object holding the test's words (`unencodable`) and `NaN`, which JSON can't
 * carry. Nothing else of a person's store is there: it knows no one, and admits every call.
 */
export class UnencodablePerson extends Store {
	readonly unencodable = unencodable;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env, {
			operations: {
				issueTicket: () => Effect.sync(() => ({ text: unencodable.words, n: Number.NaN })),
			},
			layer: Layer.empty,
			ref: `p${ctx.id.toString()}`,
			owner: () => undefined,
			page: () => Effect.die(new Error("The unencodable store lists nothing.")),
			paused: Effect.succeed([]),
		});
	}
}

/**
 * Whether `DyingSocketsCore`'s people's binding fails, and how many ids it has been asked for since it
 * was armed: one for every such core in this runtime, so a test arms it through a store.
 */
interface DyingIds {
	armed: boolean;
	asked: number;
}

const dyingIds: DyingIds = { armed: false, asked: 0 };

/**
 * The people's stores' binding as `DyingSocketsCore` reaches it: the Worker's own, but that once armed
 * (`dyingIds`), the second id it is asked for throws, as a binding the platform let go of mid-call
 * might. A socket's upgrade asks for its store's id twice, once to check its ticket and once to reach
 * the store, so it dies between the two: a defect in the core, of no store's answer.
 */
const dyingPeople = (people: DurableObjectNamespace<Person>): DurableObjectNamespace<Person> =>
	new Proxy(people, {
		get(target, name) {
			if (name !== "idFromString") {
				// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as a namespace answers its own
				const value: unknown = Reflect.get(target, name);

				if (Predicate.isFunction(value)) {
					const own: unknown = value.bind(target);

					return own;
				}

				return value;
			}

			return (id: string) => {
				if (dyingIds.armed) {
					dyingIds.asked += 1;

					if (dyingIds.asked === 2) {
						throw new Error("The people's stores' binding went away mid-call.");
					}
				}

				return target.idFromString(id);
			};
		},
	});

/** A core whose people's stores' binding dies between a socket's two asks for its store (`dyingPeople`). */
export class DyingSocketsCore extends Core {
	protected static override readonly stores: StoreNamespaces = {
		space: () => exports.Space,
		person: () => dyingPeople(exports.Person),
	};
}

/** A core whose people's stores are the unencodable store (`UnencodablePerson`). */
export class UnencodableCore extends Core {
	protected static override readonly stores: StoreNamespaces = {
		space: () => exports.Space,
		person: () => exports.UnencodablePerson,
	};
}

/**
 * A handle on the core, as a router hands one back over RPC: what it serves, `whoami`, it serves
 * through the core.
 */
class CoreHandle extends RpcTarget {
	readonly #core: CoreRpc;

	constructor(core: CoreRpc) {
		super();
		this.#core = core;
	}

	Session_whoami(caller: Caller, input: Record<string, never>) {
		return this.#core.Session_whoami(caller, input);
	}
}

/**
 * A router a deployment could reach its workspaces' cores through over RPC, which hands back a
 * handle on the core: an RPC stub, which its caller lets go of once done with it (`using`), as
 * Workers asks of a stub it is handed.
 */
export class CoreRouter extends WorkerEntrypoint<Env> {
	core() {
		return new CoreHandle(rpcOf(this.env.CORE));
	}
}

/**
 * A host that takes the core's answer a moment after the core gave it, as hosted's control plane and
 * edge do: they reach each workspace's core through a Workers for Platforms dispatch namespace, from
 * Workers of their own, so a core's answer reaches them only after it has left the core. In this one
 * runtime a caller takes an answer as soon as it is given, so this caller is a Durable Object that
 * closes its input gate for `takesMs` once it has made the call: the core's answer waits that long
 * to be taken, as it does on its way to another Worker. It calls the core as the edge does, over a
 * binding to the core's entrypoint, read through the core's adapter (`coreCalls`), and answers what
 * it was told: `answered`, the code of the failure the core answered, the name of the error the call
 * rejected with, or an upgrade's status.
 */
export class LateCaller extends DurableObject<Env> {
	/** The core behind `binding`, read as every caller reads it. */
	#core(binding: Fetcher) {
		return coreCalls(rpcOf(binding), {
			service: { name: "late-caller" },
			event: "test.core_failed",
		});
	}

	/** The core's `ready(space)`, its answer taken `takesMs` after the core gave it. */
	ready(space: string, takesMs: number): Promise<string> {
		return this.#late(this.#core(this.env.CORE).ready(space), takesMs);
	}

	/** The core's `pause(space, said, revision)`, its answer taken `takesMs` after the core gave it. */
	pause(
		space: string,
		said: ReadonlyArray<PauseWord>,
		revision: number,
		takesMs: number,
	): Promise<string> {
		return this.#late(this.#core(this.env.CORE).pause(space, said, revision), takesMs);
	}

	/** The hooked core's `ready(space)` (`HookedCore`), its answer taken `takesMs` late. */
	hookedReady(space: string, takesMs: number): Promise<string> {
		return this.#late(this.#core(this.env.HOOKED_CORE).ready(space), takesMs);
	}

	/**
	 * An inbox's socket upgrade with `ticket`, to the core or the misplaced one, its answer taken
	 * `takesMs` late: answered with the upgrade's status.
	 */
	upgrade(ticket: string, core: "core" | "misplaced" | "dying", takesMs: number): Promise<string> {
		const binding = {
			core: this.env.CORE,
			misplaced: this.env.MISPLACED_CORE,
			dying: this.env.DYING_SOCKETS_CORE,
		}[core];

		return this.#late(
			this.#core(binding).fetch(
				eventsUpgrade(ticket, { Upgrade: "websocket", "Sec-WebSocket-Protocol": "loopback.v1" }),
			),
			takesMs,
		);
	}

	async #late(call: Promise<unknown>, takesMs: number): Promise<string> {
		// An upgrade's answer is read to its end, as an edge hands it on to its client: one left
		// unread holds its call open, and its call never ends.
		const taken = call.then(
			async (answer) => {
				// oxlint-disable-next-line @nkzw/no-instanceof -- a raw call answers a Response, and every other call its value
				if (!(answer instanceof Response)) {
					return "answered";
				}

				await answer.text();

				return `status ${answer.status}`;
			},
			// oxlint-disable-next-line anti-slop/no-unknown-parameters -- conflict: use-unknown-in-catch-callback-variable has a rejection's callback take unknown
			(error: unknown) =>
				isCallFailed(error) ? error.code : error instanceof Error ? error.name : String(error),
		);

		if (takesMs > 0) {
			// The gate is closed until the wait ends, and nothing the core answered is taken before then.
			void this.ctx.blockConcurrencyWhile(() => scheduler.wait(takesMs));
		}

		return taken;
	}
}
