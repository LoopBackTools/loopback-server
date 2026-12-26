// The Board as the core exports it, reading the clock a test holds for its workspace (`clock.ts`),
// the Directory as the core exports it, running the calls a test lands inside its own (`landing.ts`),
// a test-only entrypoint that calls a board by its name, the workspace's and the board's, through the
// Worker's own exports, and the core's entrypoint as a deployment declares it, which reaches this
// Worker's own Board and Directory.
import { exports, WorkerEntrypoint } from "cloudflare:workers";
import type { Calling } from "@loopbacktools/server/restart";
import { Effect, Layer, Predicate } from "effect";
import type { Clock } from "effect";
import { clockHook, migrationsHook } from "../../src/core/board/object.ts";
import {
	Board as CoreBoard,
	Directory as CoreDirectory,
	MessagesCore,
	ThreadCounts,
	withThreadCounts,
} from "../../src/core/index.ts";
import type { MessagesBindings } from "../../src/core/index.ts";
import type { DirectoryOperation } from "../../src/core/directory.ts";
import { boardName, RESTART_REASON } from "../../src/core/rpc.ts";
import type { BoardEnvelope, BoardOperation, ExitJson } from "../../src/core/rpc.ts";
import { boardClock, holdingAlarms } from "./clock.ts";
import { countsFor } from "./counts.ts";
import { heldMigration } from "./migrations.ts";
import { isSilenced, reach } from "./landing.ts";
import type { Moment } from "./landing.ts";

export { MessagesCore } from "../../src/core/index.ts";

/**
 * What the platform rejects a call to an object it reset with, as one updated to new code: marked
 * `durableObjectReset`, and the store never answered.
 */
export const reset = (): Error =>
	Object.assign(new Error("Durable Object reset because its code was updated."), {
		durableObjectReset: true,
	});

/**
 * `ctx` as a core's entrypoint is given it, but with stores that never answer: every call to a board
 * or a directory rejects with what `rejecting` makes, as the platform rejects one to a store that is
 * reset or overloaded; or, with no `rejecting`, a Worker that hasn't bound its stores' classes yet,
 * as one created seconds ago.
 */
export const unanswering = (ctx: ExecutionContext, rejecting?: () => Error): ExecutionContext => {
	// Every member of a store's stub is a call that rejects; but `then`, so the stub is no promise.
	const stub = new Proxy(
		{},
		{
			get: (_stub, member) =>
				member === "then" || rejecting === undefined
					? undefined
					: async () => {
							throw rejecting();
						},
		},
	);

	const namespace = { getByName: () => stub };
	const stores = rejecting === undefined ? {} : { Board: namespace, Directory: namespace };

	// SAFETY: the context is `ctx` in every member but its exports, which the core reads its stores off.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Object.create types what it makes as any
	return Object.create(ctx, { exports: { value: stores } }) as ExecutionContext;
};

/**
 * `ctx` as a core's entrypoint is given it, its stores the Worker's own, but with each call to one
 * rejected first with what `refusals` holds, in turn, while it holds anything, as the platform rejects
 * a call to a store it reset; and how many stubs the core has asked for, `stubs`.
 */
export const refusing = (ctx: ExecutionContext, refusals: Array<Error>) => {
	let stubs = 0;

	/** Throws what `refusals` holds next, if anything, as the platform rejects a call to a store. */
	const refuseNext = () => {
		const refusal = refusals.shift();

		if (refusal !== undefined) {
			throw refusal;
		}
	};

	const stores = {
		Board: {
			getByName: (name: string) => {
				stubs += 1;
				const board = exports.Board.getByName(name);

				return {
					call: async (
						operation: BoardOperation,
						// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the operation's arguments cross the binding as they came, for the board to decode
						args: unknown,
						envelope: BoardEnvelope,
					) => {
						refuseNext();

						return board.call(operation, args, envelope);
					},
				};
			},
		},
		Directory: {
			getByName: (name: string) => {
				stubs += 1;
				const directory = exports.Directory.getByName(name);

				return {
					call: async (
						operation: DirectoryOperation,
						// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the operation's arguments cross the binding as they came, for the directory to decode
						args: unknown,
						envelope: Calling,
					) => {
						refuseNext();

						return directory.call(operation, args, envelope);
					},
				};
			},
		},
	};

	return {
		// SAFETY: the context is `ctx` in every member but its exports, which the core reads its stores
		// off.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Object.create types what it makes as any
		ctx: Object.create(ctx, { exports: { value: stores } }) as ExecutionContext,
		stubs: () => stubs,
	};
};

/**
 * The core's entrypoint over stores that never answer (`unanswering`), each call rejected as one to
 * a store that was reset (`reset`): a test reaches it through a real binding, as an edge does.
 */
export class UnansweredCore extends MessagesCore {
	constructor(ctx: ExecutionContext, env: MessagesBindings) {
		super(unanswering(ctx, reset), env);
	}
}

/**
 * The Board as the core exports it, reading, for its workspace, the clock the test holds it at
 * (`holdWorkspace`), and the system's while it isn't held; and running its alarm only when the test
 * does, while its workspace's alarms are held (`holdAlarms`); and given a count port where the test
 * gave its workspace one (`countThreads`).
 */
export class Board extends CoreBoard {
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- passed on as the Core Board takes it: its subclasses here hand it settings of their own, which the Worker's Env doesn't declare
	constructor(ctx: DurableObjectState, env: unknown) {
		// Before the board starts, which may set its alarm.
		holdingAlarms(ctx);
		super(ctx, env, countsFor(workspaceNamed(ctx.id.name)));
	}

	protected override [clockHook](): Clock.Clock {
		return boardClock(this.ctx);
	}

	protected override [migrationsHook](): string | undefined {
		return heldMigration(workspaceNamed(this.ctx.id.name));
	}
}

/** The people whose threads `CountedBoard`s handed over, by the env their port was built from. */
export const COUNTED = new Map<string, Array<string>>();

/** The board a deployment exports to count its threads, its port built from the Worker's own env. */
export const CountedBoard = withThreadCounts((env: Env) =>
	Layer.succeed(
		ThreadCounts,
		ThreadCounts.of({
			publish: (threads) =>
				Effect.sync(() => {
					COUNTED.set(
						env.MESSAGES_KEY,
						threads.map(({ person }) => person),
					);
				}),
		}),
	),
);

/** The workspace a board's name says it is in: `[workspace, board]`; none for another name. */
const workspaceNamed = (name: string | undefined): string | undefined => {
	const named: unknown = JSON.parse(name ?? "[]");

	return Array.isArray(named) && Predicate.isString(named[0]) ? named[0] : undefined;
};

/**
 * The Directory as the core exports it, running what a test landed (`landAt`) before a wait says
 * which board it waits on, and after the directory answers whether its call was cancelled: the two
 * steps a cancel can come between. And, as a board tells it of itself, after it answers that the
 * board may hold something of a person's, and before it keeps that the board opened: so a test holds
 * a board's call to its directory in flight, as a slow directory would. And after it marked a person's
 * removal as begun, so a test holds a run of it that knows its boards and has reached none.
 */
export class Directory extends CoreDirectory {
	override async call(
		operation: DirectoryOperation,
		// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the operation's arguments cross the binding as they came, for the directory to decode
		args: unknown,
		envelope: Calling,
	): Promise<ExitJson> {
		if (isSilenced(this.ctx.id.name)) {
			throw new Error(RESTART_REASON);
		}

		const before = BEFORE[operation];
		const after = AFTER[operation];

		if (before !== undefined) {
			await reach(this.ctx.id.name, before);
		}

		const answer = await super.call(operation, args, envelope);

		if (after !== undefined) {
			await reach(this.ctx.id.name, after);
		}

		return answer;
	}
}

/** The moment a test may land at before each of the directory's operations, where it has one. */
const BEFORE: Partial<Record<DirectoryOperation, Moment>> = {
	opened: "before opened",
};

/** The moment a test may land at after each of the directory's operations, where it has one. */
const AFTER: Partial<Record<DirectoryOperation, Moment>> = {
	reachedWith: "after reached",
	beginRemoval: "after begun",
};

/**
 * A board whose deployment shortens its names' lease to two seconds (`MESSAGES_NAME_LEASE_MS`), as
 * an end-to-end run's config does, so a test sees the board read the setting.
 */
export class ShortLeaseBoard extends Board {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, { ...env, MESSAGES_NAME_LEASE_MS: "2000" });
	}
}

/**
 * A board whose deployment leases its names for the ms its name's board part gives after `lease-`
 * (`MESSAGES_NAME_LEASE_MS`), as `lease-999`, so a test sees a real board, started by the platform,
 * take the shortest lease it allows and refuse to start under it.
 */
export class LeasedBoard extends Board {
	constructor(ctx: DurableObjectState, env: Env) {
		const named: unknown = JSON.parse(ctx.id.name ?? "[]");
		const board = Array.isArray(named) && Predicate.isString(named[1]) ? named[1] : "";

		super(ctx, { ...env, MESSAGES_NAME_LEASE_MS: board.replace(/^lease-/u, "") });
	}
}

/**
 * The `MESSAGES_KEY` a deployment set wrong, by the name of the board given it: none, empty, not
 * base64, and the base64 of 16 bytes and of 33, where it takes 32.
 */
const MISKEYED = new Map([
	["unset", undefined],
	["empty", ""],
	["garbled", "not base64 at all!"],
	["short", "Z+mF+d6RwMo+YQl2zY/OnQ=="],
	["long", "KHFMu6ib6OJah0H4qOT0ZfuxEqOvs6u+pfDj7hd65Syq"],
]);

/**
 * A board whose deployment set `MESSAGES_KEY` wrong, as its name's board part says how
 * (`MISKEYED`), so a test sees a real board refuse to start.
 */
export class MiskeyedBoard extends Board {
	constructor(ctx: DurableObjectState, env: Env) {
		const named: unknown = JSON.parse(ctx.id.name ?? "[]");
		const board = Array.isArray(named) && Predicate.isString(named[1]) ? named[1] : "";

		super(ctx, { ...env, MESSAGES_KEY: MISKEYED.get(board) });
	}
}

/** How a store was asked for: which class's, by what name, and with what options, if any. */
interface AskedFor {
	readonly store: "Board" | "Directory";
	readonly name: string;
	readonly options: DurableObjectNamespaceGetDurableObjectOptions | undefined;
}

/** The Worker's own stores, noting in `seen` how each is asked for. */
const notedStores = (seen: Array<AskedFor>) => ({
	Board: {
		getByName: (name: string, options?: DurableObjectNamespaceGetDurableObjectOptions) => {
			seen.push({ store: "Board", name, options });

			return exports.Board.getByName(name, options);
		},
	},
	Directory: {
		getByName: (name: string, options?: DurableObjectNamespaceGetDurableObjectOptions) => {
			seen.push({ store: "Directory", name, options });

			return exports.Directory.getByName(name, options);
		},
	},
});

/**
 * The core's entrypoint of a deployment whose `LOOPBACK_STORE_LOCATION` is `location`, over the Worker's
 * own stores, and how it asked for each (`seen`).
 */
export const coreAt = (ctx: ExecutionContext, bindings: MessagesBindings, location?: string) => {
	const seen: Array<AskedFor> = [];

	// SAFETY: the context is `ctx` in every member but its exports, which the core reads its stores off.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Object.create types what it makes as any
	const noted = Object.create(ctx, { exports: { value: notedStores(seen) } }) as ExecutionContext;

	const core = new MessagesCore(noted, {
		...bindings,
		...(location !== undefined && { LOOPBACK_STORE_LOCATION: location }),
	});

	return { core, seen };
};

/** How each `PlacedBoard` asked for its workspace's directory, by the workspace. */
export const PLACED = new Map<string, Array<AskedFor>>();

/**
 * A board whose deployment has its stores made where its name's board part says after `placed-`
 * (`LOOPBACK_STORE_LOCATION`), as `placed-weur`, or nowhere in particular, as `placed-`. It notes how it
 * asks for its directory (`PLACED`), so a test sees where a real board, started by the platform, has it
 * made.
 */
export class PlacedBoard extends Board {
	constructor(ctx: DurableObjectState, env: Env) {
		const named: unknown = JSON.parse(ctx.id.name ?? "[]");
		const board = Array.isArray(named) && Predicate.isString(named[1]) ? named[1] : "";
		const seen: Array<AskedFor> = [];

		PLACED.set(workspaceNamed(ctx.id.name) ?? "", seen);
		Object.defineProperty(ctx, "exports", { value: notedStores(seen) });
		super(ctx, { ...env, LOOPBACK_STORE_LOCATION: board.replace(/^placed-/u, "") });
	}
}

/** Calls the board an envelope names, as the core's entrypoint will, and answers what it answered. */
export class BoardCaller extends WorkerEntrypoint {
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the operation's input crosses as it came, for the Board to decode by the operation's own schema, as the Board's `call` takes it
	async call(operation: BoardOperation, args: unknown, envelope: BoardEnvelope): Promise<ExitJson> {
		const board = this.ctx.exports.Board.getByName(boardName(envelope.space, envelope.board));

		// What the Board answers arrives as an RPC result, which carries a disposer for the Board's call.
		// Handed on as it is, the caller's own result would hold that call until the garbage collector
		// took it, which the runtime warns of, so this answers with a copy of the JSON alone.
		return structuredClone(await board.call(operation, args, envelope));
	}
}
