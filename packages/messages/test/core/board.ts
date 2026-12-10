import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect, Predicate, Schema } from "effect";
import type { Person, PostInput, ReadInput } from "../../src/contract/index.ts";
import {
	Claimed,
	Page,
	Posted,
	Released,
	REVISION,
	ThreadClaimed,
} from "../../src/contract/schema.ts";
import { boardName, decodeExit } from "../../src/core/rpc.ts";
import type { BoardEnvelope, BoardOperation, ExitJson } from "../../src/core/rpc.ts";
import type { BoardCaller } from "./worker.ts";

/**
 * The Board as the core reaches it: `BOARD_CALLER`, a service binding to this Worker's own
 * `BoardCaller` entrypoint, which calls the Board by name, so every call crosses a real binding into
 * the entrypoint and another into the Board. A binding that names its Worker by string is typed as a
 * plain `Fetcher`, so it is named here as the entrypoint it binds.
 */
// SAFETY: the test project binds BOARD_CALLER to this Worker's own BoardCaller entrypoint.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a binding the config names by its Worker's name is typed as the plain Fetcher; typing it by the Worker's config would have the test project's config refer to itself
const caller = () => env.BOARD_CALLER as Service<BoardCaller>;

export const ADA: Person = { id: "ada", name: "Ada" };

/** A person the gate names with no name to show. */
export const BO: Person = { id: "bo" };

/** A board no test has touched, in a workspace of its own, called for Ada. */
export const freshBoard = (board = "auth-migration"): BoardEnvelope => ({
	space: `space-${crypto.randomUUID()}`,
	board,
	person: ADA,
	revision: REVISION,
	reads: REVISION,
});

/** The Board an envelope names, as a stub, for a test to reach inside it or evict it. */
export const stubOf = (envelope: BoardEnvelope) =>
	exports.Board.getByName(boardName(envelope.space, envelope.board));

/**
 * Calls `operation` on the board `envelope` names, through the binding, and answers as the Board
 * did: its refusal as itself, a defect as one, and what it answered decoded by `schema`, never cast.
 */
export const call = <A>(
	envelope: BoardEnvelope,
	operation: BoardOperation,
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- what an operation takes crosses as it came, for the Board to decode, so a test can hand it what no caller should
	args: unknown,
	schema: Schema.Codec<A, unknown>,
) =>
	Effect.promise((): Promise<ExitJson> => caller().call(operation, args, envelope)).pipe(
		Effect.flatMap((json) => decodeExit(json)),
		Effect.flatMap((value) => Schema.decodeUnknownEffect(schema)(value).pipe(Effect.orDie)),
	);

/** Takes the name `name` on the board for one of the envelope's person's agents. */
export const claim = (envelope: BoardEnvelope, name: string, take?: boolean) =>
	call(envelope, "claimName", take === undefined ? { name } : { name, take }, Claimed);

/** Takes the name `name` on the board, as `claim` does, and answers the token alone. */
export const agent = (envelope: BoardEnvelope, name: string) =>
	Effect.map(claim(envelope, name), ({ token }) => token);

/**
 * Takes `count` names on the board, `writer-1` on, and answers whose token the post numbered `index`
 * is written under: each name in turn, so no name writes more in a minute than a name may.
 */
export const writers = (envelope: BoardEnvelope, count: number) =>
	Effect.map(
		Effect.forEach(
			Array.from({ length: count }, (_, index) => `writer-${index + 1}`),
			(name) => agent(envelope, name),
		),
		// Never out of range, as the index is taken modulo the count: an empty token would be refused.
		(tokens) => (index: number) => tokens[index % count] ?? "",
	);

/** Claims the thread `thread` for the name the token `token` holds. */
export const claimThread = (envelope: BoardEnvelope, token: string, thread: string) =>
	call(envelope, "claimThread", { token, thread }, ThreadClaimed);

/** Lets go of the name the token holds, or with `thread`, of that thread, replying `text` first. */
export const release = (
	envelope: BoardEnvelope,
	input: {
		readonly token: string;
		readonly thread?: string;
		readonly text?: string;
		readonly leave?: boolean;
		readonly ack?: string;
	},
) => call(envelope, "release", input, Released);

/** A post or a reply on the board, under the token `as`. */
export const post = (envelope: BoardEnvelope, input: PostInput) =>
	call(envelope, "post", input, Posted);

/** A read of the board. */
export const read = (envelope: BoardEnvelope, input: ReadInput = {}) =>
	call(envelope, "read", input, Page);

/** The seq of the board's newest entry. */
export const head = (envelope: BoardEnvelope) => call(envelope, "head", undefined, Schema.Number);

/** Every row of `table` in the board's own SQLite, read inside its object. */
export const rowsOf = (envelope: BoardEnvelope, table: string) =>
	Effect.promise(() =>
		runInDurableObject(stubOf(envelope), (_board, state) =>
			state.storage.sql.exec(`SELECT * FROM ${table}`).toArray(),
		),
	);

/**
 * Every row the object's own SQLite holds, by table, in the tables' order, read inside it: all a
 * store keeps, as `state` gives it, but the platform's own tables.
 */
export const everyRowIn = (state: DurableObjectState) =>
	Object.fromEntries(
		state.storage.sql
			.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
			.toArray()
			.filter(({ name }) => !name.startsWith("_cf_") && !name.startsWith("sqlite_"))
			.map(({ name }) => [name, state.storage.sql.exec(`SELECT * FROM "${name}"`).toArray()]),
	);

/** Every row of every table the board keeps, by table (`everyRowIn`), read inside its object. */
export const everyBoardRow = (envelope: BoardEnvelope) =>
	Effect.promise(() => runInDurableObject(stubOf(envelope), (_board, state) => everyRowIn(state)));

const encoder = new TextEncoder();

/** Whether the bytes `within` hold the bytes `bytes`, in a row. */
const holds = (within: Uint8Array, bytes: Uint8Array) => {
	for (let at = 0; at + bytes.length <= within.length; at++) {
		if (bytes.every((byte, offset) => within[at + offset] === byte)) {
			return true;
		}
	}

	return false;
};

/** The bytes of a value the board's SQLite stores, for a blob; none for any other value. */
export const bytesOf = (value: SqlStorageValue | undefined): Uint8Array | undefined =>
	value === undefined || value === null || Predicate.isString(value) || Predicate.isNumber(value)
		? undefined
		: new Uint8Array(value);

/** Whether a stored value, text or bytes, holds `text` in the clear. */
const shows = (value: SqlStorageValue, text: string) => {
	const bytes = bytesOf(value);

	return Predicate.isString(value)
		? value.includes(text)
		: bytes !== undefined && holds(bytes, encoder.encode(text));
};

/**
 * Where any row, in any of the board's own tables, holds any of `texts` in the clear, as text or as
 * the UTF-8 bytes of a blob: `"<table>.<column>"`, once for each. The platform's own tables, and
 * SQLite's, are left out.
 */
export const readable = (board: BoardEnvelope, texts: ReadonlyArray<string>) =>
	Effect.promise(() =>
		runInDurableObject(stubOf(board), (_board, state) => {
			const tables = state.storage.sql
				.exec<{ name: string }>(
					String.raw`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\_cf\_%' ESCAPE '\' AND name NOT LIKE 'sqlite\_%' ESCAPE '\'`,
				)
				.toArray()
				.map(({ name }) => name);

			const found = new Set<string>();

			for (const table of tables) {
				for (const row of state.storage.sql.exec(`SELECT * FROM "${table}"`).toArray()) {
					for (const [column, value] of Object.entries(row)) {
						if (texts.some((text) => shows(value, text))) {
							found.add(`${table}.${column}`);
						}
					}
				}
			}

			return { tables, found: [...found] };
		}),
	);

/**
 * Opens a value the board sealed, as the board stores it, with a person's key, `wrapped` as the board
 * keeps it, unwrapped by the test Worker's `MESSAGES_KEY`: a version byte, a 12-byte IV, then
 * AES-GCM's output, whose additional data names the board, the table and column, and the row. Its
 * text, or none when it doesn't open, or there is no key or value. The format is written out here,
 * apart from the board's, so a test of it reads what the board stored, not what the board's own code
 * says it stored.
 */
export const openWith = async (
	wrapped: Uint8Array | undefined,
	where: {
		readonly board: BoardEnvelope;
		readonly column: string;
		readonly row: ReadonlyArray<number | string>;
	},
	sealed: Uint8Array | undefined,
): Promise<string | undefined> => {
	if (wrapped === undefined || sealed === undefined) {
		return undefined;
	}

	const master = await crypto.subtle.importKey(
		"raw",
		Uint8Array.fromBase64(env.MESSAGES_KEY),
		"AES-KW",
		false,
		["unwrapKey"],
	);

	try {
		const key = await crypto.subtle.unwrapKey("raw", wrapped, master, "AES-KW", "AES-GCM", false, [
			"decrypt",
		]);

		const additionalData = encoder.encode(
			JSON.stringify([sealed[0], where.board.space, where.board.board, where.column, ...where.row]),
		);

		const plain = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: sealed.subarray(1, 13), additionalData },
			key,
			sealed.subarray(13),
		);

		// A leading byte order mark is kept, as the board keeps it.
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(plain);
	} catch {
		return undefined;
	}
};
