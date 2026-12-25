import { storeCalls } from "@loopbacktools/server/restart";
import type { Calling, StubOptions } from "@loopbacktools/server/restart";
import { locationOf, storeStub } from "@loopbacktools/server/runtime";
import { Effect, Schema } from "effect";
import { boardName, decodeExit, RESTART_REASON, StoreUnanswered } from "./rpc.ts";
import type { BoardEnvelope, BoardOperation, StoreStub } from "./rpc.ts";
import { DIRECTORY_ANSWERS } from "./directory.ts";
import type { Directory, DirectoryArguments, DirectoryOperation } from "./directory.ts";

/**
 * How Messages' stores, its boards and its directories, are called, by the core and by a board
 * telling its directory of itself, as the server's stores are (`storeClient` in
 * packages/server/src/core/space/rpc.ts): each kind of store serves its operations through one
 * `call(operation, args, envelope)`, the envelope naming the code making it (`Calling` in
 * `@loopbacktools/server/restart`), and answers with its Exit, encoded (`encodeExit` in rpc.ts),
 * which the caller decodes. Every call is made by the server's own rule (`storeCalls`): one a store
 * never answered is made again where the store's operation is safe to run twice
 * (`BOARD_SAFE_TWICE`, `DIRECTORY_SAFE_TWICE`), and one it refused as `Outdated` until it is on the
 * new code. A call that was never answered dies of `StoreUnanswered`, whatever the platform rejected
 * it with (`unanswered`), as a call the server's core makes to a space dies of `SpaceUnreachable`.
 */

/**
 * The Worker's own `Board` and `Directory` classes, as the runtime binds every Durable Object class
 * a Worker exports: no binding names them, so a core deployed under any name reaches its own. Read
 * at every call: on a Worker created seconds ago they can be undefined at first. `Board` is that class,
 * which whoever reaches them names, as a board reaches its directory from here too.
 */
export interface StoreClasses<Board extends Rpc.DurableObjectBranded> {
	readonly Board?: DurableObjectNamespace<Board>;
	readonly Directory?: DurableObjectNamespace<Directory>;
}

/**
 * A store class the Worker exports, once the runtime has bound it. Until then no store of it can be
 * reached, which is `StoreUnanswered`, as for a call to one that never answered, as the server's
 * stores are (`bound` in packages/server/src/core/spaces.ts): read inside a call to a store, which
 * fails so.
 */
const bound = <A>(namespace: A | undefined): A => {
	if (namespace === undefined) {
		throw new StoreUnanswered({ cause: "The store's class isn't bound yet." });
	}

	return namespace;
};

/**
 * Messages' stores, as the core and a board telling its directory of itself reach them: a board by its
 * workspace's name and its own (`boardName`), and a workspace's directory by the workspace's name. Each
 * is made at the location the deployment's `env` names (`locationOf`), as the inbox's stores are, by the
 * server's own `storeStub`, and nothing else in Messages reaches a store (test/arch/architecture.test.ts).
 */
export const storesOf = <Board extends Rpc.DurableObjectBranded>(
	classes: StoreClasses<Board>,
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the env as the platform hands it, passed on for its location alone (`locationOf`), as the published board takes it
	env: unknown,
) => ({
	board: (space: string, board: string, options?: StubOptions): DurableObjectStub<Board> =>
		storeStub(bound(classes.Board), boardName(space, board), locationOf(env), options),
	directory: (space: string, options?: StubOptions): DurableObjectStub<Directory> =>
		storeStub(bound(classes.Directory), space, locationOf(env), options),
	/** Throws as a store's call does while the Worker hasn't bound its boards' class. */
	boardsBound: (): void => {
		bound(classes.Board);
	},
});

/**
 * What a call to one of Messages' stores dies of when the store never answered it, whatever the
 * platform last rejected it with, `cause`, as `storeCalls` takes it: `StoreUnanswered`, as the
 * server's stores' is `SpaceUnreachable` (`spaces` in packages/server/src/core/space/rpc.ts); or the
 * one a store's class not yet bound threw, as it is (`bound`).
 */
const unanswered = (cause: unknown): StoreUnanswered =>
	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances, as `bound` throws them
	cause instanceof StoreUnanswered ? cause : new StoreUnanswered({ cause });

/** How every call to one of Messages' stores is made: the server's stores' own rule. */
const calls = storeCalls(RESTART_REASON, unanswered);

/**
 * Makes one call `send` makes to a store, as `storeCalls` reaches one: what it rejects with is a
 * defect, `StoreUnanswered` (`unanswered`), unless `safeTwice` says running it again is safe, and the
 * refusal is one to try again: then it is made again, within the bound every call to a store keeps.
 * `send` reaches the store on a fresh stub each time it runs, made with the options it is handed.
 */
export const reach = calls.reach;

/** Opens a socket to a store, as `reach` makes a call that is safe to run twice (`storeCalls`). */
export const open = calls.open;

/**
 * What a board serves that is safe to run twice: a follower's read, which moves no name's cursor, the
 * head, a completed wait task's page, the same each time it is read, a person's removal, which finds
 * nothing left to do the second time, and the host's words, which say the same again. Every other
 * operation moves a name's cursor, or writes, so one the board may have run before its answer was lost
 * is the caller's to make again.
 */
const BOARD_SAFE_TWICE: ReadonlySet<BoardOperation> = new Set<BoardOperation>([
	"follow",
	"head",
	"waitResult",
	"removePerson",
	"keepWords",
]);

/**
 * What a directory serves that is safe to run twice: all of it. What it is told of a board the first
 * time stands; the host's words say the same again; a removal begun again answers the same boards;
 * and the rest reads.
 */
const DIRECTORY_SAFE_TWICE: ReadonlySet<DirectoryOperation> = new Set<DirectoryOperation>([
	"reachedWith",
	"keepWords",
	"opened",
	"boards",
	"known",
	"beginRemoval",
	"endRemoval",
]);

/**
 * Runs `operation` on `args` on the board `board` reaches, for the caller `envelope` names, and
 * answers as the board did: what it answered, the refusal it failed with, or what it died of
 * (`storeCalls`). `board` reaches it on a fresh stub each time the call is made, made with the options
 * it is handed.
 */
export const callBoard = (
	board: (options?: StubOptions) => StoreStub<BoardOperation, BoardEnvelope>,
	envelope: BoardEnvelope,
	operation: BoardOperation,
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- an operation's arguments cross the binding as they came, for the board to decode by the operation's own schema
	args: unknown,
) =>
	// What the board answers arrives as an RPC result, which carries a disposer for the board's call.
	// Handed on as it is, the core's own answer would hold that call until the garbage collector took
	// it, which the runtime warns of, so this keeps a copy of the JSON alone.
	calls.answer(
		async (options) => structuredClone(await board(options).call(operation, args, envelope)),
		BOARD_SAFE_TWICE.has(operation),
		decodeExit,
	);

/**
 * Runs `operation` on `args` in the workspace's directory `directory` reaches, for the code `calling`
 * names, and answers as the directory did, read as the operation answers (`DIRECTORY_ANSWERS`), as a
 * call to a board is. The directory answers no refusal, so what else the call fails with is a defect.
 * `directory` reaches it on a fresh stub each time the call is made, made with the options it is
 * handed. The core calls it so, and a board telling it of itself (`Listing`).
 */
export const callDirectory = <O extends DirectoryOperation>(
	directory: (options?: StubOptions) => StoreStub<DirectoryOperation, Calling>,
	calling: Calling,
	operation: O,
	args: DirectoryArguments<O>,
): Effect.Effect<(typeof DIRECTORY_ANSWERS)[O]["Type"]> =>
	// What the directory answers arrives as an RPC result, which carries a disposer for the call: a
	// copy of the JSON alone is kept, so nothing holds the call until the garbage collector takes it.
	calls
		.answer(
			async (options) => structuredClone(await directory(options).call(operation, args, calling)),
			DIRECTORY_SAFE_TWICE.has(operation),
			decodeExit,
		)
		.pipe(
			Effect.flatMap((answer) => Schema.decodeUnknownEffect(DIRECTORY_ANSWERS[operation])(answer)),
			Effect.orDie,
		);
