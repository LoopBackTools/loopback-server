import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { Effect, Schema } from "effect";
import type { Person, ReadInput, WaitInput } from "../../src/contract/index.ts";
import { Claimed, Page, Released, ThreadClaimed } from "../../src/contract/schema.ts";
import type { MessagesCaller } from "../../src/rpc/index.ts";
import type { BoardEnvelope } from "../../src/core/rpc.ts";
import { ADA, stubOf } from "./board.ts";
import { answered, boardIn, core, holding, recording, waited } from "./messages.ts";

/**
 * What the delivery tests share (recipients.test.ts, receipts.test.ts, upgrade.test.ts): callers at
 * each revision of Messages' contract, the calls an agent makes as the answers' moves name them, and
 * reads of the rows the board keeps for a name.
 */

/** `person` in `space`, as an edge on revision 2 of Messages' contract calls for them. */
export const r2In = (space: string, person: Person = ADA): MessagesCaller => ({
	space,
	person,
	revision: 2,
});

/** `person` in `space`, as a 0.9.1 edge calls for them: naming no revision, which reads as 1. */
export const r1In = (space: string, person: Person = ADA): MessagesCaller => ({ space, person });

/** A wait long enough that one that must answer at once never runs out first. */
export const AT_ONCE_MS = 10_000;

/** A held wait for a name that answers at once with what it has (`AT_ONCE_MS`). */
export const waitNow = (caller: MessagesCaller, input: WaitInput) =>
	waited(core().wait(caller, input, recording(AT_ONCE_MS, 10_000).wait));

/** A read through the core, decoded as a page. */
export const readNow = (caller: MessagesCaller, input: ReadInput) =>
	answered(core().read(caller, input), Page);

/** A claim of a name through the core. */
export const claimNow = (caller: MessagesCaller, board: string, name: string, take?: boolean) =>
	answered(
		core().claim(caller, take === undefined ? { board, name } : { board, name, take }),
		Claimed,
	);

/** A thread claimed for the name `as` holds. */
export const claimThreadNow = (caller: MessagesCaller, as: string, thread: string) =>
	answered(core().claim(caller, { as, thread }), ThreadClaimed);

/** A release through the core, decoded. */
export const releaseNow = (
	caller: MessagesCaller,
	input: {
		readonly as: string;
		readonly thread?: string;
		readonly text?: string;
		readonly leave?: boolean;
		readonly ack?: string;
	},
) => answered(core().release(caller, input), Released);

/**
 * A wait held open now, which a test answers by posting something that reaches the name: "this
 * wait holds" is checked by what it answers, never by time.
 */
export const heldOpen = (caller: MessagesCaller, input: WaitInput) => {
	const held = holding(caller, input);

	return { ...held, answer: waited(held.call) };
};

/** What an answer for a name showed: each post or reply, its seq, why it reached the name, and its mark. */
export const shownOf = (page: Page) =>
	page.entries.flatMap((entry) =>
		entry.kind === "post" || entry.kind === "reply"
			? [[entry.seq, entry.reached?.reason, entry.reached?.shownBefore] as const]
			: [],
	);

/**
 * The receipt an answer for a name gave, to pass as `ack`: an answer at revision 2 always gives one,
 * so one without it fails the test there.
 */
export const receiptOf = (answer: { readonly receipt?: string }): string => {
	if (answer.receipt === undefined) {
		throw new Error("The answer gave no receipt.");
	}

	return answer.receipt;
};

/** The seqs of the entries a page shows. */
export const seqsOf = (page: Page) => page.entries.map(({ seq }) => seq);

/** The rows of `table` in the board's own SQLite, read inside its object, by a query of its own. */
export const query = (board: BoardEnvelope, sql: string, ...bindings: Array<string | number>) =>
	Effect.promise(() =>
		runInDurableObject(stubOf(board), (_board, state) =>
			state.storage.sql.exec(sql, ...bindings).toArray(),
		),
	);

/** The owed rows of `name`, oldest first, as the board keeps them. */
export const owedRows = (board: BoardEnvelope, name: string) =>
	query(board, "SELECT * FROM owed WHERE name = ? ORDER BY seq", name);

/** The seqs owed to `name`, oldest first. */
export const owedSeqs = (board: BoardEnvelope, name: string) =>
	Effect.map(owedRows(board, name), (rows) => rows.map((row) => row["seq"]));

/** The board of `space` named `board`, as a test reaches inside it. */
export const boardOf = (space: string, board: string) => boardIn(space, board);

/** Runs the board's alarm now, if it is set, and answers whether it ran. */
export const runAlarm = (board: BoardEnvelope) =>
	Effect.promise(() => runDurableObjectAlarm(stubOf(board)));

/** When the board's alarm is set for, read inside its object; none while it isn't set. */
export const alarmOf = (board: BoardEnvelope) =>
	Effect.promise(() =>
		runInDurableObject(stubOf(board), (_board, state) => state.storage.getAlarm()),
	);

/** A statement the board ran, and how many values it bound. */
export interface Statement {
	readonly sql: string;
	readonly bound: number;
}

/**
 * Watches every statement the board runs from now on, inside its object, for a test to count them and
 * the values each binds: SQLite on a Durable Object binds at most 100 a statement.
 */
export const watchStatements = (board: BoardEnvelope) => {
	// Made here, and pushed to from inside the object, which runs in the test's isolate.
	const ran: Array<Statement> = [];

	return Effect.as(
		Effect.promise(() =>
			runInDurableObject(stubOf(board), (_board, state) => {
				const sql = state.storage.sql;
				const exec = sql.exec.bind(sql);

				sql.exec = <T extends Record<string, SqlStorageValue>>(
					statement: string,
					...bindings: Array<unknown>
				) => {
					ran.push({ sql: statement, bound: bindings.length });

					return exec<T>(statement, ...bindings);
				};
			}),
		),
		ran,
	);
};

/** What a refusal through the core answered: its status and its problem's code. */
export const refusedWith = (answer: { readonly status: number; readonly body: unknown }) => ({
	status: answer.status,
	code: Schema.decodeUnknownSync(Schema.Struct({ code: Schema.String }))(answer.body).code,
});
