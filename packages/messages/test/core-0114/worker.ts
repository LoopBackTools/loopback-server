// The core's test Worker (test/core/worker.ts) with the published 0.11.4 beside it: 0.11.4's Board,
// Directory and core, each handed exports that name 0.11.4's own stores (`withStores`), as a
// deployment rolled back to it runs them.
import {
	Board as Board0114Code,
	Directory as Directory0114Code,
	MessagesCore as MessagesCore0114Code,
} from "@loopbacktools/messages-0114/core";

export { Board, BoardCaller, Directory, MessagesCore } from "../core/worker.ts";

/**
 * Names 0.11.4's stores as `Board` and `Directory` in `ctx`'s exports, where its core and its boards
 * read them, on this one object's context alone: the runtime refuses a Durable Object any context but
 * its own, so the context is the one it handed over, with an `exports` of its own.
 */
const withStores = <Context extends { readonly exports: Cloudflare.Exports }>(
	ctx: Context,
): Context =>
	Object.defineProperty(ctx, "exports", {
		value: { Board: ctx.exports.Board0114, Directory: ctx.exports.Directory0114 },
	});

/** 0.11.4's Board, telling 0.11.4's Directory of itself. */
export class Board0114 extends Board0114Code {
	constructor(ctx: DurableObjectState, env: Env) {
		super(withStores(ctx), env);
	}
}

/** 0.11.4's Directory, as it ships. */
export class Directory0114 extends Directory0114Code {}

/** 0.11.4's core over 0.11.4's stores (`Board0114`, `Directory0114`), as a rolled-back deployment runs. */
export class MessagesCore0114 extends MessagesCore0114Code {
	constructor(ctx: ExecutionContext, env: Env) {
		super(withStores(ctx), env);
	}
}
