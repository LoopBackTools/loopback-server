// The core's test Worker (test/core/worker.ts) with the published 0.9.1 beside it: 0.9.1's Board and
// Directory, which find each other and are found by 0.9.1's core through the Worker's exports, so
// each is handed exports that name 0.9.1's own (`withStores`); and 0.9.1's core twice, over its own
// stores and over this code's.
import {
	Board as Board091Code,
	Directory as Directory091Code,
	MessagesCore as MessagesCore091Code,
} from "@loopbacktools/messages-091/core";

import { Schema } from "effect";
import type { BoardEnvelope, BoardOperation } from "../../src/core/rpc.ts";
import { record } from "./recorded.ts";

export { Board, BoardCaller, Directory, MessagesCore } from "../core/worker.ts";

/**
 * Names 0.9.1's stores as `Board` and `Directory` in `ctx`'s exports, which is where 0.9.1's core and
 * boards read them (`dist/src/core/core.js:466-473`, `dist/src/core/board/object.js:116` in the
 * package), on this one object's context alone: the runtime refuses a Durable Object any context but
 * its own, so the context is the one it handed over, with an `exports` of its own.
 */
const withStores = <Context extends { readonly exports: Cloudflare.Exports }>(
	ctx: Context,
): Context =>
	Object.defineProperty(ctx, "exports", {
		value: { Board: ctx.exports.Board091, Directory: ctx.exports.Directory091 },
	});

/** 0.9.1's Board, telling 0.9.1's Directory of itself. */
export class Board091 extends Board091Code {
	constructor(ctx: DurableObjectState, env: Env) {
		super(withStores(ctx), env);
	}
}

/** 0.9.1's Directory, as it ships. */
export class Directory091 extends Directory091Code {}

/** 0.9.1's core over 0.9.1's stores (`Board091`, `Directory091`), as a rolled-back deployment runs. */
export class MessagesCore091 extends MessagesCore091Code {
	constructor(ctx: ExecutionContext, env: Env) {
		super(withStores(ctx), env);
	}
}

/** The workspace and the board a board's name says it is (`boardName`). */
const decodeBoardName = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])),
);

/**
 * 0.9.1's core over this code's stores, which the Worker exports as `Board` and `Directory`: each call
 * it makes to a board is made as it makes it, and the board's answer kept (`record`), so a test holds
 * every answer to 0.9.1's own schemas.
 */
export class MessagesCore091Over010 extends MessagesCore091Code {
	constructor(ctx: ExecutionContext, env: Env) {
		const boards = ctx.exports.Board;

		super(
			Object.defineProperty(ctx, "exports", {
				value: {
					Directory: ctx.exports.Directory,
					Board: {
						getByName: (name: string) => {
							const board = boards.getByName(name);
							const [space] = decodeBoardName(name);

							return {
								call: async (
									operation: BoardOperation,
									// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the operation's arguments cross the binding as they came, for the board to decode
									args: unknown,
									envelope: BoardEnvelope,
								) => {
									const answer = structuredClone(await board.call(operation, args, envelope));
									record(space, { operation, answer });

									return answer;
								},
								fetch: async (request: Request) => board.fetch(request),
							};
						},
					},
				},
			}),
			env,
		);
	}
}
