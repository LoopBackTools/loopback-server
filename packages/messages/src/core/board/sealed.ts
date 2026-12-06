import type { Effect, Option } from "effect";

/**
 * What a board's sealed values are, as its stores write and read them: the column and the row a value
 * is sealed for, how a write seals what it will write, and how a read opens what it read. The keys
 * themselves, and the sealing, are in keys.ts; the entries and the threads, which
 * hold the values, name them here, so neither imports the keys that import them.
 */

/** The table and the column a value is sealed in, which its additional data names. */
export type Column =
	| "entries.body"
	| "entries.person_name"
	| "entries.data"
	| "threads.title"
	| "thread_labels.value";

/** The row a value is sealed in, by its key: an entry's seq, a thread's id, or a label's both. */
export type Row = ReadonlyArray<number | string>;

/**
 * How a write seals what it will write (`sealing` in keys.ts): under its person's key, for the column and the
 * row each value goes in, as the board stood at `head`.
 */
export interface Sealer {
	/** The seq of the board's newest entry as the write was sealed: the write is made after it. */
	readonly head: number;
	readonly seal: (column: Column, row: Row, plain: string) => Effect.Effect<Uint8Array>;
	/** The label `key`'s value `value` as the board indexes it (`Keys.index` in keys.ts). */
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

/**
 * A read's label filter as the board matches it (`Indexed` in keys.ts), whose value's index is null on a board
 * that has indexed no label's value yet: no thread carries it, and no index equals null in SQL, so
 * it matches nothing.
 */
export interface Looked {
	readonly key: string;
	readonly index?: string | null;
}
