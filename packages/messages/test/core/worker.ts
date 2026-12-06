// The Board as the core exports it, reading the clock a test holds for its workspace (`clock.ts`),
// the Directory as the core exports it, running the calls a test lands inside its own (`landing.ts`),
// a test-only entrypoint that calls a board by its name, the workspace's and the board's, through the
// Worker's own exports, and the core's entrypoint as a deployment declares it, which reaches this
// Worker's own Board and Directory.
import { WorkerEntrypoint } from "cloudflare:workers";
import { Predicate } from "effect";
import type { Clock } from "effect";
import { clockHook } from "../../src/core/board/object.ts";
import { Board as CoreBoard, Directory as CoreDirectory } from "../../src/core/index.ts";
import { boardName } from "../../src/rpc.ts";
import type { BoardEnvelope, BoardOperation, ExitJson } from "../../src/rpc.ts";
import { boardClock } from "./clock.ts";
import { reach } from "./landing.ts";

export { MessagesCore } from "../../src/core/index.ts";

/**
 * The Board as the core exports it, reading, for its workspace, the clock the test holds it at
 * (`holdWorkspace`), and the system's while it isn't held.
 */
export class Board extends CoreBoard {
	protected override [clockHook](): Clock.Clock {
		return boardClock(this.ctx);
	}
}

/**
 * The Directory as the core exports it, running what a test landed (`landAt`) before a wait says
 * which board it waits on, and after the directory answers whether its call was cancelled: the two
 * steps a cancel can come between. And, as a board tells it of itself, after it answers that the
 * board may hold something of a person's, and before it keeps that the board opened: so a test holds
 * a board's call to its directory in flight, as a slow directory would.
 */
export class Directory extends CoreDirectory {
	override async waitingOn(call: string, board: string): Promise<void> {
		await reach(this.ctx.id.name, "before waitingOn");
		await super.waitingOn(call, board);
	}

	override async cancelled(call: string): Promise<boolean> {
		const answer = await super.cancelled(call);
		await reach(this.ctx.id.name, "after cancelled");

		return answer;
	}

	override async reached(board: string, person: string): Promise<boolean> {
		const answer = await super.reached(board, person);
		await reach(this.ctx.id.name, "after reached");

		return answer;
	}

	override async opened(board: string, at: number): Promise<void> {
		await reach(this.ctx.id.name, "before opened");
		await super.opened(board, at);
	}
}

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

/** Calls the board an envelope names, as the core's entrypoint will, and answers what it answered. */
export class BoardCaller extends WorkerEntrypoint {
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the operation's input crosses as it came, for the Board to decode by the operation's own schema, as the Board's `call` takes it
	async call(envelope: BoardEnvelope, operation: BoardOperation, args: unknown): Promise<ExitJson> {
		const board = this.ctx.exports.Board.getByName(boardName(envelope.space, envelope.board));

		// What the Board answers arrives as an RPC result, which carries a disposer for the Board's call.
		// Handed on as it is, the caller's own result would hold that call until the garbage collector
		// took it, which the runtime warns of, so this answers with a copy of the JSON alone.
		return structuredClone(await board.call(envelope, operation, args));
	}
}
