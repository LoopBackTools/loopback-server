import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-do";
import { log, loggerLayer } from "@loopbacktools/server/log";
import { buildOf, isOlder, Outdated, restarter } from "@loopbacktools/server/restart";
import type { Calling, Running } from "@loopbacktools/server/restart";
import { StoreRuntime } from "@loopbacktools/server/runtime";
import { DurableObject } from "cloudflare:workers";
import { Clock, Effect, Exit, Layer, ManagedRuntime, Option, Schema } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import { Boards, REVISION } from "../contract/schema.ts";
import { EVENTS, MESSAGES_CORE } from "../log/index.ts";
import { encodeExit, RESTART_REASON } from "./rpc.ts";
import type { ExitJson, StoreStub } from "./rpc.ts";
import { stored, transaction, Transactions } from "./storage.ts";
import { argumentsOf } from "./arguments.ts";
import { keepEach, KeepWordsArguments, KeptWord, PauseWords } from "./pause-words.ts";

/**
 * A workspace's directory: one small Durable Object per workspace, named by it, which knows the
 * workspace's boards (docs/messages.md, "The history"). It lists those that have opened, for the view
 * and for agents, and it is how the core finds every board a removal or an erasure must reach.
 *
 * A board tells it of itself before it holds anything (src/core/board/listing.ts, `Listing`):
 * before a name is first taken on it, and before its first post opens it. So the directory knows a
 * board that holds only a name taken, which it doesn't list, and a person's removal or the
 * workspace's erasure reaches it all the same.
 *
 * It marks a person's removal while it is under way, so no board takes a name for them meanwhile,
 * and lets the mark go once every board has removed them, so someone who joins again by the same id
 * starts afresh. It keeps the number of each person's last removal, by the workspace's store's own
 * rule (`PeopleStore.beginRemoval` in packages/server/src/core/space/groups-store.ts): a removal
 * begins only with a number above it, or goes on where that very one is under way, and any other is
 * late and changes nothing. It is all the directory keeps of someone who left, until the workspace is
 * erased. A board notes it with each person it lets in, and a removal takes nothing there of someone
 * let in with its number or a higher.
 *
 * It keeps the host's last word on each person, paused or carrying on (`PauseWords`), which its boards
 * carry copies of: the core hands each word on to the boards known as it is kept (`keepWords`), and a
 * board made after it hears the word on a person as it tells of them (`reachedWith`).
 *
 * Every call to it names the code making it, as a call to a board does, and a directory on older
 * code refuses one from newer code as `Outdated`, running nothing, and restarts onto it, as a board
 * does (`Directory.call`); its caller makes the call again until it is answered (`callDirectory` in
 * stores.ts).
 */

/**
 * The directory's schema, by migration, applied in order when its object starts, as a board applies
 * its own (src/core/board/migrations.ts). Never edit one that has shipped, and number each next after
 * the last, with no gap.
 */
export const MIGRATIONS = {
	"0001_directory": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// Each board of the workspace that may hold anything, by its name, and when its first post
		// opened it, in ms since the epoch: none while it holds only a name taken.
		yield* sql`CREATE TABLE boards (name TEXT PRIMARY KEY, opened_at INTEGER)`;
		// Each person whose removal from the workspace is under way, and when it began.
		yield* sql`CREATE TABLE removals (person TEXT PRIMARY KEY, begun_at INTEGER NOT NULL)`;
	}),
	"0002_cancelled_calls": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// Each blocking call its caller cancelled on another request, as a 2025-era MCP client does, by
		// a hash of who called and the name the edge gave the call, and when, in ms since the epoch.
		// Kept a while, so a wait that opens after the cancel, or is about to hand over what came, hears
		// it.
		yield* sql`CREATE TABLE cancelled_calls (call TEXT PRIMARY KEY, cancelled_at INTEGER NOT NULL)`;
		yield* sql`CREATE INDEX cancelled_calls_by_time ON cancelled_calls (cancelled_at)`;
	}),
	"0003_waiting_calls": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// Each board a blocking call its caller may cancel on another request waited on, by the call's
		// hash, as a cancel names it, and when it began to, in ms since the epoch, so the cancel reaches
		// the board, which takes back what it handed the call. Kept as long as a cancel is.
		yield* sql`
			CREATE TABLE waiting_calls (
				call TEXT NOT NULL,
				board TEXT NOT NULL,
				at INTEGER NOT NULL,
				PRIMARY KEY (call, board)
			)
		`;
		yield* sql`CREATE INDEX waiting_calls_by_time ON waiting_calls (at)`;
	}),
	"0004_pause_words": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// The host's last word on each person (src/core/pause-words.ts): the revision it came in, and the
		// pause, its end in ms since the epoch, all null for a word that carries on.
		yield* sql`
			CREATE TABLE pause_words (
				person TEXT PRIMARY KEY, revision INTEGER NOT NULL,
				until INTEGER, status INTEGER, code TEXT, message TEXT
			)
		`;
	}),
	"0005_drop_cancelled_calls": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// What a cancel of a 2025-era client's call was kept by (0002, 0003), which no code has read or
		// written since 0.10.0: an answer moves no read point, so a cancel takes nothing back.
		yield* sql`DROP TABLE cancelled_calls`;
		yield* sql`DROP TABLE waiting_calls`;
	}),
	"0006_removal_numbers": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// The number of each person's last removal, begun or done: kept once they are gone, so a run of
		// it that comes late is known by it.
		yield* sql`CREATE TABLE last_removals (person TEXT PRIMARY KEY, removal INTEGER NOT NULL)`;
		// One row: the last number the directory gave a removal whose host names none, and how many
		// removals it has begun, which places each among the others in the order they began.
		yield* sql`
			CREATE TABLE removal_counts (
				id INTEGER PRIMARY KEY CHECK (id = 1), given INTEGER NOT NULL, begun INTEGER NOT NULL
			)
		`;
		yield* sql`INSERT INTO removal_counts (id, given, begun) VALUES (1, 0, 0)`;
		// A removal's place in that order: none for one begun on code before this, now or after a
		// rollback, which takes one as it is next run.
		yield* sql`ALTER TABLE removals ADD COLUMN place INTEGER`;
	}),
};

/** The migrations as Effect's migrator runs them, those newer than the newest the directory recorded. */
const migrations = SqliteMigrator.layer({ loader: Migrator.fromRecord(MIGRATIONS) });

/** What every one of the directory's calls runs with. */
type DirectoryServices = SqlClient.SqlClient | Transactions | PauseWords;

/** The number of the person's last removal, begun or done: 0 for someone never removed. */
const lastOf = Effect.fn("Directory.lastOf")(function* (person: string) {
	const sql = yield* SqlClient.SqlClient;

	const [last] = yield* sql<{ readonly removal: number }>`
		SELECT removal FROM last_removals WHERE person = ${person}
	`.pipe(stored);

	return last?.removal ?? 0;
});

/**
 * The mark of the person's removal while it is under way, with its place. One without a place was begun
 * on code before the numbers, so it goes by none: the person's last number isn't its own.
 */
const markOf = Effect.fn("Directory.markOf")(function* (person: string) {
	const sql = yield* SqlClient.SqlClient;

	const [mark] = yield* sql<{ readonly place: number | null }>`
		SELECT place FROM removals WHERE person = ${person}
	`.pipe(stored);

	return Option.fromUndefinedOr(mark);
});

/** The place of the person's last removal while it is under way; null for one that isn't. */
const placeOf = (person: string) =>
	Effect.map(markOf(person), (mark) => Option.getOrUndefined(mark)?.place ?? null);

/** The highest number of anyone's removal, given or begun, 0 for none, and how many have begun. */
const counts = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;

	const [row] = yield* sql<{ readonly highest: number; readonly begun: number }>`
		SELECT MAX(given, COALESCE((SELECT MAX(removal) FROM last_removals), 0)) AS highest, begun
		FROM removal_counts
	`.pipe(stored);

	return row ?? { highest: 0, begun: 0 };
});

/**
 * The board `board` may hold something of the person `person`'s from now on: the directory knows it
 * from now on, unless the person's removal is under way, which it answers by refusing it, knowing
 * nothing new; the host's last word on the person, for the board to keep its copy of: none where
 * the host never said one; the number of the person's last removal, 0 for someone never removed, for
 * the board to note with them; and how many removals the directory had begun, anyone's, so the board
 * can tell a call let before a removal that has reached it since (`People.letIn`). All are of one
 * moment, so a board is either known when a word is kept, and told it then (`keepWords`), or hears it
 * here.
 */
const reachedWith = Effect.fn("Directory.reachedWith")(function* (board: string, person: string) {
	const sql = yield* SqlClient.SqlClient;

	return yield* transaction(
		Effect.gen(function* () {
			const word = yield* (yield* PauseWords).of(person);
			const told = { word, removal: yield* lastOf(person), begun: (yield* counts).begun };

			if (Option.isSome(yield* markOf(person))) {
				return { reached: false, ...told };
			}

			yield* sql`INSERT INTO boards (name) VALUES (${board}) ON CONFLICT (name) DO NOTHING`.pipe(
				stored,
			);

			return { reached: true, ...told };
		}),
	);
});

/**
 * Keeps the host's words, and answers every board the directory knows, for the core to hand them on
 * to, in one transaction, as a removal begins (`beginRemoval`), so no board is missed between the two.
 */
const keepWords = Effect.fn("Directory.keepWords")(function* (
	words: typeof KeepWordsArguments.Type,
) {
	return yield* transaction(Effect.andThen(keepEach(words), known()));
});

/** The board `board` opened at `at`, in ms since the epoch. The first time it is told stands. */
const opened = Effect.fn("Directory.opened")(function* (board: string, at: number) {
	const sql = yield* SqlClient.SqlClient;

	yield* sql`
		INSERT INTO boards (name, opened_at) VALUES (${board}, ${at})
		ON CONFLICT (name) DO UPDATE SET opened_at = COALESCE(opened_at, excluded.opened_at)
	`.pipe(stored);
});

/** The workspace's boards that have opened, oldest first. */
const listed = Effect.fn("Directory.boards")(function* () {
	const sql = yield* SqlClient.SqlClient;

	const rows = yield* sql<{ readonly name: string; readonly openedAt: number }>`
		SELECT name, opened_at AS openedAt FROM boards
		WHERE opened_at IS NOT NULL
		ORDER BY opened_at, name
	`.pipe(stored);

	const boards: Boards = {
		boards: rows.map(({ name, openedAt }) => ({
			name,
			openedAt: new Date(openedAt).toISOString(),
		})),
	};

	return boards;
});

/** Every board the directory knows, opened or not, by name. */
const known = Effect.fn("Directory.known")(function* () {
	const sql = yield* SqlClient.SqlClient;

	const rows = yield* sql<{ readonly name: string }>`SELECT name FROM boards ORDER BY name`.pipe(
		stored,
	);

	return rows.map(({ name }) => name);
});

/**
 * The number a removal of the person goes by when its host names none: that of the one under way,
 * which it joins, or else the next above every number the directory holds, written down as it is given,
 * so none is given twice. It is asked for in a call of its own, before the one that begins the removal,
 * as the workspace's store is asked (`PeopleStore.removalOf`): that one is made again when its answer is
 * lost, and is known by its number if it lands late.
 */
const removalOf = Effect.fn("Directory.removalOf")(function* (person: string) {
	const sql = yield* SqlClient.SqlClient;

	return yield* transaction(
		Effect.gen(function* () {
			const last = yield* lastOf(person);

			if ((yield* placeOf(person)) !== null) {
				return last;
			}

			const next = (yield* counts).highest + 1;
			yield* sql`UPDATE removal_counts SET given = ${next}`.pipe(stored);

			return next;
		}),
	);
});

/**
 * Marks the person `person`'s removal numbered `removal` as under way, and answers every board the
 * directory knows, for the core to remove them from, and the removal's place among those begun, for
 * each board to know what was let before it. It begins only with a number above their last removal's,
 * or goes on, in its place, where that very one is under way; one under way with a lower number, or
 * begun on code before the numbers, it takes over, in a place of its own. Any other is late, and
 * changes nothing: it is over, and they may be back. `late` is then the highest number the directory
 * holds of anyone's removal, and null for one that isn't.
 */
const beginRemoval = Effect.fn("Directory.beginRemoval")(function* (
	person: string,
	removal: number,
) {
	const sql = yield* SqlClient.SqlClient;

	return yield* transaction(
		Effect.gen(function* () {
			const last = yield* lastOf(person);
			const held = removal === last ? yield* placeOf(person) : null;
			const { highest, begun } = yield* counts;

			if (removal < last || (removal === last && held === null)) {
				return { late: highest, boards: [], place: begun };
			}

			const place = held ?? begun + 1;

			yield* sql`
				INSERT INTO removals (person, begun_at, place)
				VALUES (${person}, ${yield* Clock.currentTimeMillis}, ${place})
				ON CONFLICT (person) DO UPDATE SET place = excluded.place
			`.pipe(stored);
			yield* sql`
				INSERT INTO last_removals (person, removal) VALUES (${person}, ${removal})
				ON CONFLICT (person) DO UPDATE SET removal = excluded.removal
			`.pipe(stored);
			yield* sql`UPDATE removal_counts SET begun = MAX(begun, ${place})`.pipe(stored);

			return { late: null, boards: yield* known(), place };
		}),
	);
});

/**
 * Lets the mark of the person `person`'s removal numbered `removal` go, and the host's word on them,
 * once every board has removed them, and answers null. One a later removal has overtaken is late, and
 * lets nothing go: it answers the highest number the directory holds. One ended already, by another
 * run of it, changes nothing, so a word the host has said since they came back stays.
 */
const endRemoval = Effect.fn("Directory.endRemoval")(function* (person: string, removal: number) {
	const sql = yield* SqlClient.SqlClient;

	return yield* transaction(
		Effect.gen(function* () {
			if ((yield* lastOf(person)) !== removal) {
				return (yield* counts).highest;
			}

			if ((yield* placeOf(person)) !== null) {
				yield* sql`DELETE FROM removals WHERE person = ${person}`.pipe(stored);
				yield* (yield* PauseWords).forget(person);
			}

			return null;
		}),
	);
});

/** The names of boards, as the directory answers them. */
const BoardNames = Schema.Array(Schema.String);

/**
 * What each of the directory's operations reads, by name, as its caller writes it. A call's
 * arguments cross the binding as they came, and are read by these before anything runs
 * (`argumentsOf`), as a board reads its own.
 */
const DIRECTORY_ARGUMENTS = {
	/**
	 * The board may hold something of the person's from now on, answered with what it keeps of them
	 * (`reachedWith`).
	 */
	reachedWith: Schema.Struct({ board: Schema.String, person: Schema.String }),
	/** The host's words on people, to keep: the boards to hand them on to (`keepWords`). */
	keepWords: KeepWordsArguments,
	/** The board opened at `at`, in ms since the epoch, with its first post (`opened`). */
	opened: Schema.Struct({ board: Schema.String, at: Schema.Number }),
	/** The workspace's boards that have opened, oldest first (`listed`). */
	boards: Schema.Undefined,
	/** Every board the directory knows, for the core to erase (`known`). */
	known: Schema.Undefined,
	/** The number a removal goes by whose host names none (`removalOf`). */
	removalOf: Schema.Struct({ person: Schema.String }),
	/** The person's removal is under way: the boards to remove them from (`beginRemoval`). */
	beginRemoval: Schema.Struct({ person: Schema.String, removal: Schema.Int }),
	/** The person's removal is done (`endRemoval`). */
	endRemoval: Schema.Struct({ person: Schema.String, removal: Schema.Int }),
};

/** Everything the directory serves through its `call`, by name. */
export type DirectoryOperation = keyof typeof DIRECTORY_ARGUMENTS;

/** What the directory's operation `O` reads, as its caller writes it. */
export type DirectoryArguments<O extends DirectoryOperation> =
	(typeof DIRECTORY_ARGUMENTS)[O]["Type"];

/**
 * What each of the directory's operations answers, by name, as its caller reads it (`callDirectory` in
 * stores.ts).
 */
export const DIRECTORY_ANSWERS = {
	reachedWith: Schema.Struct({
		reached: Schema.Boolean,
		word: Schema.NullOr(KeptWord),
		removal: Schema.Int,
		begun: Schema.Int,
	}),
	keepWords: BoardNames,
	opened: Schema.Null,
	boards: Boards,
	known: BoardNames,
	removalOf: Schema.Int,
	beginRemoval: Schema.Struct({
		late: Schema.NullOr(Schema.Int),
		boards: BoardNames,
		place: Schema.Int,
	}),
	endRemoval: Schema.NullOr(Schema.Int),
} satisfies Record<DirectoryOperation, Schema.Decoder<Schema.Json>>;

/**
 * Runs `operation` on `args`, read by its own schema first (`argumentsOf`), answering JSON: what an
 * operation that answers nothing did is answered as `null`. An operation the directory doesn't serve,
 * or arguments it can't read, die, running nothing; those of a caller on older code (`older`) are
 * refused as `Outdated` (`argumentsOf`).
 */
const operate = (
	operation: DirectoryOperation,
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- a call's arguments cross the binding as they came, for the operation's own schema to decode
	args: unknown,
	older: boolean,
): Effect.Effect<Schema.Json, Outdated, DirectoryServices> => {
	/** Runs `run` on the arguments `schema` reads. */
	const served = <A>(
		schema: Schema.Codec<A, unknown>,
		run: (input: A) => Effect.Effect<Schema.Json, never, DirectoryServices>,
	) => Effect.flatMap(argumentsOf(`Directory.${operation}`, schema, args, older), run);

	switch (operation) {
		case "reachedWith": {
			return served(DIRECTORY_ARGUMENTS.reachedWith, ({ board, person }) =>
				reachedWith(board, person),
			);
		}

		case "keepWords": {
			return served(DIRECTORY_ARGUMENTS.keepWords, (words) => keepWords(words));
		}

		case "opened": {
			return served(DIRECTORY_ARGUMENTS.opened, ({ board, at }) =>
				Effect.as(opened(board, at), null),
			);
		}

		case "boards": {
			return served(DIRECTORY_ARGUMENTS.boards, () => listed());
		}

		case "known": {
			return served(DIRECTORY_ARGUMENTS.known, () => known());
		}

		case "removalOf": {
			return served(DIRECTORY_ARGUMENTS.removalOf, ({ person }) => removalOf(person));
		}

		case "beginRemoval": {
			return served(DIRECTORY_ARGUMENTS.beginRemoval, ({ person, removal }) =>
				beginRemoval(person, removal),
			);
		}

		case "endRemoval": {
			return served(DIRECTORY_ARGUMENTS.endRemoval, ({ person, removal }) =>
				endRemoval(person, removal),
			);
		}

		default: {
			return Effect.die(new Error(`No operation ${String(operation)}`));
		}
	}
};

/**
 * A workspace's directory, called by the core, and by its boards as each tells it of itself: each
 * call runs as one fiber of the one runtime it builds as it starts, its migrations finished before it
 * takes a call, as a board does (src/core/board/object.ts). A call answers with its Exit, encoded,
 * what it answered or what it died of, as a board's does, for its caller to log.
 */
export class Directory extends DurableObject implements StoreStub<DirectoryOperation, Calling> {
	readonly #runtime: StoreRuntime<DirectoryServices>;

	/**
	 * Whether a call comes from newer code than the directory's own: a later revision of Messages'
	 * contract, or a later build. The directory then refuses it, running nothing, and restarts onto
	 * the new code a moment later, by the server's stores' own rule (`restarter`), as a board does.
	 */
	readonly #outdatedFor: (caller: Calling | undefined) => boolean;

	/** The code the directory runs, by which it tells a caller on older code (`isOlder`). */
	readonly #own: Running;

	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- published: a deployment's env is the deployment's to type, and its own subclass may pass it on as unknown, which a narrower type here would refuse
	constructor(ctx: DurableObjectState, env: unknown) {
		// SAFETY: the env is the one the platform hands this class, which DurableObject keeps as it
		// came; the directory reads only its build of it (`buildOf`).
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- published: DurableObject types its env as the Cloudflare.Env a deployment's subclass reads, and taking it so would change the published directory's type
		super(ctx, env as never);
		this.#own = { revision: REVISION, build: buildOf(env) };
		this.#outdatedFor = restarter(this.#own, () => this.ctx.abort(RESTART_REASON));

		// Built, migrations included, before the object takes any call.
		this.#runtime = new StoreRuntime(
			ctx,
			() => this.#build(),
			(runtime) => runtime.runPromise(Effect.void),
		);
	}

	/** The directory's one runtime: its own SQLite, its schema migrated as it is built. */
	#build(): ManagedRuntime.ManagedRuntime<DirectoryServices, never> {
		return ManagedRuntime.make(
			Layer.mergeAll(Transactions.layer, PauseWords.layer, migrations).pipe(
				Layer.provideMerge(SqliteClient.layer({ storage: this.ctx.storage })),
				Layer.merge(loggerLayer(MESSAGES_CORE)),
				Layer.orDie,
			),
		);
	}

	/**
	 * Runs the operation `operation` on `args`, for the code `envelope` names, and answers with its
	 * Exit, encoded: what it answered, or what it died of. A call from newer code than the
	 * directory's is refused as `Outdated`, running nothing (`#outdatedFor`).
	 */
	async call(
		operation: DirectoryOperation,
		// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the operation's arguments cross the binding as they came, for its own schema to decode (`operate`)
		args: unknown,
		envelope: Calling,
	): Promise<ExitJson> {
		if (this.#outdatedFor(envelope)) {
			return encodeExit(Exit.fail(new Outdated()));
		}

		const running = this.#runtime.current;

		// Being erased, it runs nothing: the caller asks again, and finds it empty.
		if (running === undefined) {
			return encodeExit(Exit.fail(new Outdated()));
		}

		return encodeExit(
			await running.runPromiseExit(operate(operation, args, isOlder(envelope, this.#own))),
		);
	}

	/**
	 * Deletes everything the directory holds, once the core has erased every board it knew: whatever it
	 * is doing is ended first, and what reaches it meanwhile refused (`StoreRuntime.empty`). Erased, it
	 * carries on as an empty directory, its schema applied afresh before it takes another call. Erasing
	 * it again is safe.
	 */
	async erase(): Promise<void> {
		await this.#runtime.empty({
			stuck: (cause) => {
				log(MESSAGES_CORE).error(
					EVENTS.eraseStuck,
					"What a directory was doing didn't end as it was erased, so it resets itself, and the erasure will run again",
					{},
					cause,
				);
			},
			first: async () => "go",
			emptied: () => {},
		});
	}
}
