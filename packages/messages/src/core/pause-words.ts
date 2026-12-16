import { Context, Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { PauseWordRead } from "../rpc/types.ts";
import type { Pause } from "../rpc/types.ts";
import { stored } from "./storage.ts";

/** The revision of a host's words, as the server's stores take one: a whole number from 0. */
const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * A word as a store keeps it: the host's word on a person, paused or carrying on, and the revision of
 * the host's words it came in, so an earlier word never lands over a later.
 */
export const KeptWord = Schema.Struct({ ...PauseWordRead.fields, revision: Revision });

export type KeptWord = typeof KeptWord.Type;

/** What `keepWords` takes, on a directory and on a board: a host's words, and their revision. */
export const KeepWordsArguments = Schema.Struct({
	said: Schema.Array(PauseWordRead),
	revision: Revision,
});

/** A word's row: its pause in columns, all null for one that carries on. */
interface WordRow {
	readonly person: string;
	readonly revision: number;
	readonly until: number | null;
	readonly status: number | null;
	readonly code: string | null;
	readonly message: string | null;
}

/** A row's pause; none for a word that carries on. */
const pauseIn = ({ until, status, code, message }: WordRow): Pause | null =>
	until === null || status === null || code === null || message === null
		? null
		: { until, status, code, message };

/**
 * The host's last word on each person of the workspace, `pause_words`, as its directory keeps them all
 * and each of its boards a copy (docs/messages.md, "Counting and pausing"). A word that carries on is
 * kept too, so an older pause that arrives late never comes back; only a person's removal, or the
 * store's erasure, deletes one. Nothing ends a pause here: one whose end has passed pauses no one.
 */
export class PauseWords extends Context.Service<
	PauseWords,
	{
		/**
		 * Keeps `word`, unless the one kept came in a later revision. One of the same revision is that
		 * word said again.
		 */
		readonly keep: (word: KeptWord) => Effect.Effect<void>;
		/** The last word on the person `person`; none where the host never said one. */
		readonly of: (person: string) => Effect.Effect<KeptWord | null>;
		/** Lets go of the word on the person `person`, as they are removed from the workspace. */
		readonly forget: (person: string) => Effect.Effect<void>;
	}
>()("loopback/messages/PauseWords") {
	static readonly layer = Layer.effect(
		PauseWords,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			return PauseWords.of({
				keep: ({ person, pause, revision }) =>
					sql`
						INSERT INTO pause_words (person, revision, until, status, code, message)
						VALUES (
							${person}, ${revision}, ${pause?.until ?? null}, ${pause?.status ?? null},
							${pause?.code ?? null}, ${pause?.message ?? null}
						)
						ON CONFLICT (person) DO UPDATE SET revision = excluded.revision, until = excluded.until,
							status = excluded.status, code = excluded.code, message = excluded.message
						WHERE excluded.revision >= pause_words.revision
					`.pipe(Effect.asVoid, stored),
				of: (person) =>
					sql<WordRow>`
						SELECT person, revision, until, status, code, message FROM pause_words
						WHERE person = ${person}
					`.pipe(
						Effect.map(([row]) =>
							row === undefined
								? null
								: { person: row.person, pause: pauseIn(row), revision: row.revision },
						),
						stored,
					),
				forget: (person) =>
					sql`DELETE FROM pause_words WHERE person = ${person}`.pipe(Effect.asVoid, stored),
			});
		}),
	);
}

/** Keeps each of the host's words `said`, of the revision `revision`, inside the caller's transaction. */
export const keepEach = ({ said, revision }: typeof KeepWordsArguments.Type) =>
	Effect.flatMap(PauseWords, (words) =>
		Effect.forEach(said, (word) => words.keep({ ...word, revision }), { discard: true }),
	);
