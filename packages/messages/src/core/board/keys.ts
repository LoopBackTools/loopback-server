import { Clock, Context, Effect, Layer, Option, Predicate } from "effect";
import type { Result } from "effect";
import { SqlClient } from "effect/sql";
import type { Page, Person } from "../../contract/schema.ts";
import type { LabelInvalid, TooManyLabels } from "../../domain/errors.ts";
import { checkLabelFilter, checkLabels, titleOf } from "../../domain/rules.ts";
import type { LabelFilter } from "../../domain/rules.ts";
import { stored, transaction } from "../storage.ts";
import type { Transactions } from "../storage.ts";
import { Entries, openEntries, sealEntry, Writing } from "./entries.ts";
import type { Sealed, StoredFound } from "./entries.ts";
import { openThreads, Threads } from "./threads.ts";
import type { SealedLabel, StoredThread } from "./threads.ts";

/**
 * What a person's agents write on a board is kept sealed, under that person's own key on the board,
 * and opened as it is read (docs/messages.md, "The history"): a post's and a reply's text, a label
 * change's labels and the name the person is shown by, in its entry; a thread's title; and a label's
 * value, beside its keyed index, which is what a filter by the value compares. What the board routes
 * and authorizes by stays plain: person ids, agent names and addressees, label keys, seqs and kinds.
 *
 * Each person's key on a board is AES-GCM-256, made at random the first time their agents write
 * there, and kept wrapped with AES-KW under the deployment's master key, `MESSAGES_KEY`
 * (`masterOf`), in `person_keys`; the board's index key, for HMAC-SHA-256, is kept the same way, in
 * `board_keys`. Each is unwrapped once, and kept in the board's memory. Removing a person deletes
 * their key, in the transaction that empties their entries (`Keys.shred`), so what they wrote that is
 * left in the database's unused space no longer opens: it is gone from the live database at once.
 * The platform's point-in-time recovery still holds the key, wrapped, for up to 30 days.
 *
 * A sealed value is a version byte, a 12-byte IV, then AES-GCM's output, its additional data naming
 * the format, the board, the table and column, and the row, so a value moved anywhere else fails to
 * open. Crypto never runs inside a storage transaction: a write seals what it will write first, as
 * the board stands, and checks in its transaction that the board still does (`sealing`); a read reads
 * its rows in its transaction, and opens them after it (`openPage`).
 */

/** The format of a sealed value, its first byte, which names it so another may follow it. */
const FORMAT = 1;

/** The version of `MESSAGES_KEY` a key is wrapped under: the first, until another is rotated in. */
const MASTER = 1;

/** The bytes of `MESSAGES_KEY`, and of each key it wraps. */
const KEY_BYTES = 32;

/** The bytes of a sealed value's IV, after its format. */
const IV_BYTES = 12;

/** The bytes of AES-GCM's tag, which ends every sealed value. */
const TAG_BYTES = 16;

/** The board's index key's algorithm: HMAC, with SHA-256, over a key of `KEY_BYTES`. */
const HMAC = { name: "HMAC", hash: "SHA-256", length: KEY_BYTES * 8 };

const encoder = new TextEncoder();

/**
 * Reads UTF-8, refusing what isn't: a value that opens is what was sealed, and that was text. A
 * leading byte order mark, U+FEFF, is kept, as what an agent writes may begin with one, and a call
 * answers what was written.
 */
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The table and the column a value is sealed in, which its additional data names. */
export type Column =
	| "entries.body"
	| "entries.person_name"
	| "entries.data"
	| "threads.title"
	| "thread_labels.value";

/** The row a value is sealed in, by its key: an entry's seq, a thread's id, or a label's both. */
export type Row = ReadonlyArray<number | string>;

/** A person's key on the board, and the key as the board keeps it, wrapped. */
interface PersonKey {
	readonly key: CryptoKey;
	readonly wrapped: Uint8Array;
}

/** A key as the board keeps it: wrapped, under the version of `MESSAGES_KEY` named by `master`. */
interface KeyRow {
	readonly wrapped: Uint8Array;
	readonly master: number;
}

/**
 * How a write seals what it will write (`sealing`): under its person's key, for the column and the
 * row each value goes in, as the board stood at `head`.
 */
export interface Sealer {
	/** The seq of the board's newest entry as the write was sealed: the write is made after it. */
	readonly head: number;
	readonly seal: (column: Column, row: Row, plain: string) => Effect.Effect<Uint8Array>;
	/** The label `key`'s value `value` as the board indexes it (`Keys.index`). */
	readonly index: (key: string, value: string) => Effect.Effect<string>;
}

/** A sealed value a read found: in `column` and `row`, as the person `person`'s agent wrote it. */
export interface SealedValue {
	readonly person: string;
	readonly column: Column;
	readonly row: Row;
	readonly sealed: Uint8Array;
}

/**
 * How a read opens what it read: every value at once, each as its text, or none when its person was
 * removed since the read began, so what they wrote is left out, as a read after their removal leaves
 * it. A value no key opens is a defect.
 */
export type Opener = (
	values: ReadonlyArray<SealedValue>,
) => Effect.Effect<ReadonlyArray<Option.Option<string>>>;

/** What `MESSAGES_KEY` must be, as a Worker given none it can use is told: never what it was. */
export const KEY_UNSET =
	"MESSAGES_KEY must be set, to the base64 of 32 random bytes, such as `openssl rand -base64 32` makes, as a secret.";

/**
 * The deployment's master key, `MESSAGES_KEY`: the base64 of 32 random bytes, which every board
 * wraps its keys under. Unset, or anything else, throws, saying what it must be and never what it
 * was (`KEY_UNSET`), so a board given one refuses to start, as it refuses a lease it can't take
 * (`leaseOf`), and the core refuses every call (`CoreNotConfigured` in src/rpc.ts).
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the read of a secret from the env the published board takes as unknown, as `leaseOf` reads its lease (object.ts)
export const masterOf = (env: unknown): Uint8Array => {
	// SAFETY: the env is the one the platform hands a board's class, an object of the deployment's
	// bindings and secrets; the secret is read as unknown and checked below.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the env is read as the platform hands it, as `leaseOf` reads it
	const value = (env as { readonly MESSAGES_KEY?: unknown }).MESSAGES_KEY;
	const bytes = Predicate.isString(value) ? fromBase64(value) : undefined;

	if (bytes === undefined || bytes.length !== KEY_BYTES) {
		throw new Error(KEY_UNSET);
	}

	return bytes;
};

/** The bytes the base64 `value` holds, padded as base64 is; none for text that isn't. */
const fromBase64 = (value: string) => {
	try {
		return Uint8Array.fromBase64(value, { lastChunkHandling: "strict" });
	} catch {
		return undefined;
	}
};

/**
 * What a value sealed on the board `on` says in its additional data: its format, the board, by its
 * workspace and its name, its column and its row.
 */
const additionalData = (
	{ space, board }: { readonly space: string; readonly board: string },
	column: Column,
	row: Row,
) => encoder.encode(JSON.stringify([FORMAT, space, board, column, ...row]));

/** A key that can't be unwrapped: fixed text, so nothing of the key leaves the board. */
const unwrapFailed = () => new Error("A key on the board can't be unwrapped with MESSAGES_KEY.");

/** A sealed value that doesn't open: the column alone, as its row holds what an agent wrote. */
const openFailed = (column: Column) =>
	new Error(`A sealed ${column} on the board can't be opened.`);

/** Opens the value `sealed` with `key`, on the board `on`, or throws `openFailed`. */
const openValue = async (
	key: CryptoKey,
	on: { readonly space: string; readonly board: string },
	{ column, row, sealed }: SealedValue,
) => {
	if (sealed[0] !== FORMAT || sealed.length < 1 + IV_BYTES + TAG_BYTES) {
		throw openFailed(column);
	}

	try {
		return decoder.decode(
			await crypto.subtle.decrypt(
				{
					name: "AES-GCM",
					iv: sealed.subarray(1, 1 + IV_BYTES),
					additionalData: additionalData(on, column, row),
				},
				key,
				sealed.subarray(1 + IV_BYTES),
			),
		);
	} catch {
		throw openFailed(column);
	}
};

/** A person's keys on the board, the board's index key, and sealing and opening with them. */
export class Keys extends Context.Service<
	Keys,
	{
		/**
		 * The person `person`'s key on the board: the one stored, or with none, a new one, which a
		 * write stores as it writes what it sealed under it (`hold`).
		 */
		readonly keyOf: (person: string) => Effect.Effect<PersonKey>;
		/**
		 * Stores `key` as the person's, at `at`, unless one is stored, and answers whether the key
		 * stored is `key`. Run it in the transaction of the write sealed under it.
		 */
		readonly hold: (person: string, key: PersonKey, at: number) => Effect.Effect<boolean>;
		/** Seals `plain` under `key`, for the column `column` and the row `row`. */
		readonly seal: (
			key: PersonKey,
			column: Column,
			row: Row,
			plain: string,
		) => Effect.Effect<Uint8Array>;
		/** An opener for a read beginning now (`Opener`). */
		readonly opener: Effect.Effect<Opener>;
		/**
		 * The label `key`'s value `value` as the board indexes it: the HMAC, under the board's index key,
		 * of the key and the value together, in hex, so equal values under two keys index apart, and a
		 * value's index found under one key says nothing of another's. The index key is made and stored
		 * the first time it is needed.
		 */
		readonly index: (key: string, value: string) => Effect.Effect<string>;
		/**
		 * The label `key`'s value `value` as the board indexes it (`index`), if the board has an index
		 * key; none on a board that has none yet, as no label was ever set on it, so no thread carries
		 * the value. It makes and stores nothing.
		 */
		readonly indexIfKept: (key: string, value: string) => Effect.Effect<Option.Option<string>>;
		/**
		 * Deletes the person `person`'s key, and forgets it, so nothing sealed under it opens. Run it in
		 * the transaction of their removal.
		 */
		readonly shred: (person: string) => Effect.Effect<void>;
	}
>()("loopback/messages/Keys") {
	/**
	 * The keys of the board `here`, the workspace's and its own name, wrapped under `master`
	 * (`masterOf`). A board reached by no name serves no call, and seals and opens nothing.
	 */
	static readonly layer = (
		master: Uint8Array,
		here: { readonly space: string; readonly board: string } | undefined,
	) =>
		Layer.effect(
			Keys,
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;

				const wrapping = yield* Effect.promise(() =>
					crypto.subtle.importKey("raw", master, "AES-KW", false, ["wrapKey", "unwrapKey"]),
				);

				/** Each person's key, unwrapped, once the board has read it. */
				const keys = new Map<string, PersonKey>();
				/** The board's index key, unwrapped, once it has read or made it. */
				let indexKey: CryptoKey | undefined;
				/** How many keys the board has shredded since it started. */
				let shredded = 0;

				/** The board a value is sealed on; a board reached by no name seals and opens nothing. */
				const board =
					here === undefined
						? Effect.die(new Error("A board reached by no name seals and opens nothing."))
						: Effect.succeed(here);

				const unwrap = (
					{ wrapped, master: version }: KeyRow,
					algorithm: SubtleCryptoImportKeyAlgorithm,
					usages: Array<string>,
				) =>
					version === MASTER
						? Effect.tryPromise({
								try: () =>
									crypto.subtle.unwrapKey(
										"raw",
										wrapped,
										wrapping,
										"AES-KW",
										algorithm,
										false,
										usages,
									),
								catch: unwrapFailed,
							}).pipe(Effect.orDie)
						: Effect.die(
								new Error("A key on the board is wrapped under a MESSAGES_KEY it can't read."),
							);

				/** The person's key as the board stores it, unwrapped; none before their agents write. */
				const storedKeyOf = (person: string) =>
					Effect.gen(function* () {
						const known = keys.get(person);

						if (known !== undefined) {
							return Option.some(known);
						}

						const before = shredded;

						const [row] = yield* sql<KeyRow>`
							SELECT wrapped, master FROM person_keys WHERE person = ${person}
						`.pipe(stored);

						if (row === undefined) {
							return Option.none();
						}

						const key = {
							key: yield* unwrap(row, { name: "AES-GCM" }, ["encrypt", "decrypt"]),
							wrapped: row.wrapped,
						};

						// Kept only if no key was shredded as it was unwrapped, which may have been this one.
						if (shredded === before) {
							keys.set(person, key);
						}

						return Option.some(key);
					});

				/**
				 * The random bytes `raw` as a key for `algorithm` and `usages`, and wrapped: the key the board
				 * uses can't be read back out of it, and the copy it wraps is used for nothing else.
				 */
				const wrappedOf = async (
					raw: Uint8Array,
					algorithm: SubtleCryptoImportKeyAlgorithm,
					usages: Array<string>,
				) => ({
					key: await crypto.subtle.importKey("raw", raw, algorithm, false, usages),
					wrapped: new Uint8Array(
						await crypto.subtle.wrapKey(
							"raw",
							await crypto.subtle.importKey("raw", raw, algorithm, true, usages),
							wrapping,
							"AES-KW",
						),
					),
				});

				/** A new key, made at random, wrapped, and neither stored nor kept until a write holds it. */
				const made = Effect.promise(() =>
					wrappedOf(crypto.getRandomValues(new Uint8Array(KEY_BYTES)), { name: "AES-GCM" }, [
						"encrypt",
						"decrypt",
					]),
				);

				/** The board's index key as it is stored, read; none for a board that has none yet. */
				const read = sql<KeyRow>`
					SELECT wrapped, master FROM board_keys WHERE purpose = 'index'
				`.pipe(stored);

				/** The board's index key, unwrapped from `row`, and kept for every use after. */
				const indexKeyFrom = (row: KeyRow) =>
					Effect.map(unwrap(row, HMAC, ["sign"]), (key) => {
						indexKey = key;

						return key;
					});

				/** The board's stored index key; none for a board that has none yet, which makes none. */
				const keptIndexKey = Effect.gen(function* () {
					if (indexKey !== undefined) {
						return Option.some(indexKey);
					}

					const [row] = yield* read;

					return row === undefined ? Option.none() : Option.some(yield* indexKeyFrom(row));
				});

				/** The board's index key: the one stored, or with none, one made and stored now. */
				const indexKeyOf = Effect.gen(function* () {
					if (indexKey !== undefined) {
						return indexKey;
					}

					let [row] = yield* read;

					if (row === undefined) {
						const { wrapped } = yield* Effect.promise(() =>
							wrappedOf(crypto.getRandomValues(new Uint8Array(KEY_BYTES)), HMAC, ["sign"]),
						);

						// Two reads may make one each: the first stored is the board's, and both use it.
						yield* sql`
							INSERT INTO board_keys ${sql.insert({
								purpose: "index",
								wrapped,
								master: MASTER,
								created_at: yield* Clock.currentTimeMillis,
							})}
							ON CONFLICT (purpose) DO NOTHING
						`.pipe(stored);

						[row] = yield* read;
					}

					if (row === undefined) {
						return yield* Effect.die(new Error("The board's index key wasn't stored."));
					}

					return yield* indexKeyFrom(row);
				});

				return Keys.of({
					keyOf: (person) =>
						Effect.flatMap(
							storedKeyOf(person),
							Option.match({ onNone: () => made, onSome: Effect.succeed }),
						),
					hold: (person, { wrapped }, at) =>
						Effect.gen(function* () {
							yield* sql`
								INSERT INTO person_keys ${sql.insert({ person, wrapped, master: MASTER, created_at: at })}
								ON CONFLICT (person) DO NOTHING
							`;

							const [row] = yield* sql<KeyRow>`
								SELECT wrapped, master FROM person_keys WHERE person = ${person}
							`;

							return row !== undefined && row.wrapped.toHex() === wrapped.toHex();
						}).pipe(stored),
					seal: ({ key }, column, row, plain) =>
						Effect.gen(function* () {
							const data = additionalData(yield* board, column, row);

							return yield* Effect.promise(async () => {
								const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));

								const sealed = await crypto.subtle.encrypt(
									{ name: "AES-GCM", iv, additionalData: data },
									key,
									encoder.encode(plain),
								);

								const value = new Uint8Array(1 + IV_BYTES + sealed.byteLength);
								value[0] = FORMAT;
								value.set(iv, 1);
								value.set(new Uint8Array(sealed), 1 + IV_BYTES);

								return value;
							});
						}),
					opener: Effect.sync(() => {
						const since = shredded;

						return (values) =>
							Effect.gen(function* () {
								const on = yield* board;
								const keyOf = new Map<string, CryptoKey | undefined>();

								for (const { person, column } of values) {
									if (!keyOf.has(person)) {
										const key = yield* storedKeyOf(person);

										// A key gone with no removal since the read began is no key the board deleted.
										if (Option.isNone(key) && shredded === since) {
											return yield* Effect.die(openFailed(column));
										}

										keyOf.set(
											person,
											Option.getOrUndefined(Option.map(key, ({ key: got }) => got)),
										);
									}
								}

								// Opened together, as one: a page's values are many, and each is small.
								return yield* Effect.tryPromise({
									try: () =>
										Promise.all(
											values.map(async (value) => {
												const key = keyOf.get(value.person);

												return key === undefined
													? Option.none<string>()
													: Option.some(await openValue(key, on, value));
											}),
										),
									catch: (error) =>
										Predicate.isError(error) ? error : new Error("A sealed value can't be opened."),
								}).pipe(Effect.orDie);
							});
					}),
					index: (key, value) =>
						Effect.flatMap(indexKeyOf, (under) => indexUnder(under, key, value)),
					indexIfKept: (key, value) =>
						Effect.flatMap(
							keptIndexKey,
							Option.match({
								onNone: () => Effect.succeed(Option.none<string>()),
								onSome: (under) => Effect.map(indexUnder(under, key, value), Option.some),
							}),
						),
					shred: (person) =>
						Effect.andThen(
							Effect.sync(() => {
								keys.delete(person);
								shredded += 1;
							}),
							sql`DELETE FROM person_keys WHERE person = ${person}`.pipe(Effect.asVoid, stored),
						),
				});
			}),
		);
}

/** The label `key`'s value `value` indexed under the index key `under`, in hex. */
const indexUnder = (under: CryptoKey, key: string, value: string) =>
	Effect.promise(async () =>
		new Uint8Array(
			await crypto.subtle.sign("HMAC", under, encoder.encode(JSON.stringify([key, value]))),
		).toHex(),
	);

/**
 * Makes a write that seals what it writes, as the person `person`'s agent: `seal` seals it, outside
 * any transaction, as the board stands, under the person's key (`Sealer`), and `write` writes it, in
 * one transaction, which stores the key, if the write made it. It runs holding the board's write lock
 * (`Writing`), from its sealing to its writing, so nothing moves the board on, or stores the
 * person's key, in between. The transaction checks both all the same, as the guard of that: a write
 * that finds either changed dies, as something wrote without the lock.
 */
export const sealing = <S, E1, R1, A, E2, R2>(
	person: string,
	seal: (sealer: Sealer) => Effect.Effect<S, E1, R1>,
	write: (sealed: S) => Effect.Effect<A, E2, R2>,
): Effect.Effect<A, E1 | E2, R1 | R2 | Keys | Entries | Transactions | Writing> =>
	Effect.gen(function* () {
		yield* Writing;
		const keys = yield* Keys;
		const entries = yield* Entries;
		const head = yield* entries.head;
		let key: PersonKey | undefined;

		const sealer: Sealer = {
			head,
			seal: (column, row, plain) =>
				Effect.gen(function* () {
					if (key === undefined) {
						key = yield* keys.keyOf(person);
					}

					return yield* keys.seal(key, column, row, plain);
				}),
			index: keys.index,
		};

		const sealed = yield* seal(sealer);

		return yield* transaction(
			Effect.gen(function* () {
				const moved = (yield* entries.head) !== head;

				if (
					moved ||
					(key !== undefined && !(yield* keys.hold(person, key, yield* Clock.currentTimeMillis)))
				) {
					return yield* Effect.die(
						new Error(
							"A write found the board moved on since its sealing: something wrote without the lock.",
						),
					);
				}

				return yield* write(sealed);
			}),
		);
	});

/** A label filter as the board matches it: a key, and its value's index, if it gives a value. */
export interface Indexed {
	readonly key: string;
	readonly index?: string;
}

/**
 * A read's label filter as the board matches it (`Indexed`), whose value's index is null on a board
 * that has indexed no label's value yet: no thread carries it, and no index equals null in SQL, so
 * it matches nothing.
 */
export interface Looked {
	readonly key: string;
	readonly index?: string | null;
}

/**
 * The label filter `filter`, its value indexed as the board indexes its labels' (`Keys.index`), for
 * a wait, which matches the labels set after it by their index alone: the board's index key is made
 * if it has none yet.
 */
export const indexed = (filter: LabelFilter): Effect.Effect<Indexed, never, Keys> =>
	filter.value === undefined
		? Effect.succeed({ key: filter.key })
		: Effect.map(
				Effect.flatMap(Keys, (keys) => keys.index(filter.key, filter.value ?? "")),
				(index) => ({ key: filter.key, index }),
			);

/**
 * The label filter `filter` as a read matches it (`Looked`): its value indexed as the board indexes
 * its labels', or on a board with no index key yet, null, which matches nothing and makes no key.
 */
const looked = (filter: LabelFilter): Effect.Effect<Looked, never, Keys> =>
	filter.value === undefined
		? Effect.succeed({ key: filter.key })
		: Effect.map(
				Effect.flatMap(Keys, (keys) => keys.indexIfKept(filter.key, filter.value ?? "")),
				(index) => ({ key: filter.key, index: Option.getOrNull(index) }),
			);

/**
 * An indexed label filter as a wait keeps it, on its socket and in its task, and the core names it:
 * `key`, or `key=` and the value's index, so no value a wait was given is kept in the clear.
 */
export const keptLabel = ({ key, index }: Indexed): string =>
	index === undefined ? key : `${key}=${index}`;

/**
 * The label a reader's filter, `key` or `key=value`, keeps the threads carrying, checked as the
 * domain checks a filter (`checkLabelFilter`), its value indexed as a read matches it (`looked`);
 * none for no filter.
 */
export const lookedFilterOf = (filter: string | undefined) =>
	filter === undefined
		? Effect.succeed(undefined)
		: Effect.flatMap(checkLabelFilter(filter), looked);

/**
 * The label filter a wait is given, checked as a reader's is, as the wait keeps it (`keptLabel`);
 * none for none. Read before the wait's transaction, which runs no crypto.
 */
export const keptFilterOf = (filter: string | undefined) =>
	filter === undefined
		? Effect.succeed(null)
		: Effect.map(Effect.flatMap(checkLabelFilter(filter), indexed), keptLabel);

/** A wait's label filter as it keeps it (`keptLabel`), read. A key holds no `=`. */
export const indexedOf = (label: string): Indexed => {
	const at = label.indexOf("=");

	return at === -1 ? { key: label } : { key: label.slice(0, at), index: label.slice(at + 1) };
};

/** A label change, sealed: its labels, the change's own entry, or none when it changes nothing. */
export interface SealedLabels {
	/** The labels it sets, by key, each value sealed for its thread and key, and indexed. */
	readonly set: Readonly<Record<string, SealedLabel>>;
	/** The keys it takes off, each one the thread carried. */
	readonly unset: ReadonlyArray<string>;
	/** Its entry, sealed for its seq; none for a change that changes nothing, written as nothing. */
	readonly entry: Sealed | undefined;
}

/**
 * The label change `change` makes to the thread `thread`, whose labels' values have the indexes
 * `current`, sealed for its entry at `seq`, as the domain decides it (`checkLabels`): only a value
 * that changes is set, and only a key the thread carries taken off. The values are compared by their
 * indexes, which are equal for equal values. A change the domain refuses is answered as its refusal,
 * for the write to make once its own checks have passed.
 */
const sealLabels = (
	sealer: Sealer,
	person: Person,
	thread: number,
	seq: number,
	current: Readonly<Record<string, string>>,
	change: Readonly<Record<string, string | null>>,
) =>
	Effect.result(
		Effect.gen(function* () {
			// Every key and value checked as given, then the change made to the values' indexes.
			yield* checkLabels({}, change);

			const indexes: Record<string, string | null> = {};

			for (const [key, value] of Object.entries(change)) {
				indexes[key] = value === null ? null : yield* sealer.index(key, value);
			}

			const { set: changed, unset } = yield* checkLabels(current, indexes);
			const set: Record<string, SealedLabel> = {};
			const plain: Record<string, string> = {};

			for (const [key, index] of Object.entries(changed)) {
				const value = change[key] ?? "";
				plain[key] = value;
				set[key] = {
					value: yield* sealer.seal("thread_labels.value", [thread, key], value),
					index,
				};
			}

			const sealedLabels: SealedLabels = {
				set,
				unset,
				entry:
					Object.keys(set).length === 0 && unset.length === 0
						? undefined
						: yield* sealEntry(sealer, seq, { kind: "labels", person, set: plain, unset }),
			};

			return sealedLabels;
		}),
	);

/**
 * A new thread, sealed: its post, at the seq after the head, or after the `opened` the board's first
 * post appends before it; its title; and the labels it is given, a change after it.
 */
export const sealPost = (
	sealer: Sealer,
	{
		person,
		text,
		labels,
	}: {
		readonly person: Person;
		readonly text: string;
		readonly labels: Readonly<Record<string, string | null>>;
	},
) =>
	Effect.gen(function* () {
		const seq = sealer.head + ((yield* (yield* Entries).opened) ? 1 : 2);
		const post = yield* sealEntry(sealer, seq, { kind: "post", person, text });
		const title = yield* sealer.seal("threads.title", [seq], titleOf(text));

		return {
			seq,
			post,
			title,
			labels: yield* sealLabels(sealer, person, seq, seq + 1, {}, labels),
		};
	});

/**
 * A reply in the thread `thread`, sealed: its text, if it has any, at the seq after the head, and
 * the change it makes to the thread's labels, after it, as the thread's labels stand (`sealLabels`).
 */
export const sealReply = (
	sealer: Sealer,
	{
		person,
		thread,
		text,
		labels,
	}: {
		readonly person: Person;
		readonly thread: number;
		readonly text: string | undefined;
		readonly labels: Readonly<Record<string, string | null>>;
	},
) =>
	Effect.gen(function* () {
		const reply =
			text === undefined
				? undefined
				: yield* sealEntry(sealer, sealer.head + 1, { kind: "reply", person, text });

		const changed: Result.Result<SealedLabels, LabelInvalid | TooManyLabels> = yield* sealLabels(
			sealer,
			person,
			thread,
			sealer.head + (reply === undefined ? 1 : 2),
			yield* (yield* Threads).labelsOf(thread),
			labels,
		);

		return { reply, labels: changed };
	});

/** A page as a read finds it in its transaction, what agents wrote in it still sealed. */
export interface SealedPage {
	readonly found: StoredFound;
	readonly threads: ReadonlyArray<StoredThread>;
	readonly head: number;
}

/** A page a read found, opened, after its transaction, with the opener it began with. */
export const openPage = ({ found, threads, head }: SealedPage, open: Opener) =>
	Effect.gen(function* () {
		const page: Page = {
			entries: yield* openEntries(found.rows, open),
			threads: yield* openThreads(threads, open),
			head,
			more: found.more,
		};

		return page;
	});

/**
 * Where to read on from rather than answer the page `page`, opened from `sealed`: after its last
 * entry, when its opening left out every entry of a page with more after it, as a removal that lands
 * between a read's transaction and its opening leaves them; none for any other page, which is
 * answered. Answered empty, such a page would name the head to read on from, and skip what is still
 * there to read after it (docs/messages.md, "Claims": nothing addressed to a name is ever skipped).
 */
export const readOnAfter = ({ found }: SealedPage, { entries }: Page): number | undefined => {
	const last = found.rows.at(-1);

	return entries.length === 0 && found.more && last !== undefined ? last.seq : undefined;
};
