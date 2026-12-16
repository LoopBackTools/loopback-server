import type { Effect, Option } from "effect";
import type { RemovalReason } from "../../contract/schema.ts";
import type { Lapse } from "../../rpc/types.ts";

/**
 * What a board's sealed values are, as its stores write and read them: the column and the row a value
 * is sealed for, how a write seals what it will write, and how a read opens what it read. The keys
 * themselves, and the sealing, are in keys.ts; the entries and the threads, which
 * hold the values, name them here, so neither imports the keys that import them. What a write seals
 * for its entry, and the entry as the board appends it, are here too, so the projection that reads
 * an appended entry imports nothing from the entries that run it.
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

/**
 * What an agent wrote in an entry, sealed under its person's key for the entry's seq, as a write
 * seals it before its transaction (`sealEntry`): the name its person is shown by, if the gate gave
 * one, a post's or a reply's text, and a label change's labels.
 */
export interface Sealed {
	/** The seq it was sealed for, which it opens at alone. */
	readonly seq: number;
	readonly name: Uint8Array | null;
	readonly body: Uint8Array | null;
	readonly data: Uint8Array | null;
}

/** An entry as the board appends it: all it says but its seq and when, which appending gives it. */
export type Appended =
	| { readonly kind: "opened" }
	| {
			readonly kind: "post";
			readonly author: string;
			/** The id of the person behind its author. */
			readonly person: string;
			readonly to: ReadonlyArray<string>;
			readonly sealed: Sealed;
	  }
	| {
			readonly kind: "reply";
			readonly thread: number;
			readonly author: string;
			/** The id of the person behind its author. */
			readonly person: string;
			/** The names the reply addressed itself, beside the thread's audience: none for most. */
			readonly to: ReadonlyArray<string>;
			readonly sealed: Sealed;
	  }
	| {
			readonly kind: "labels";
			readonly thread: number;
			readonly author: string;
			/** The id of the person behind its author. */
			readonly person: string;
			readonly sealed: Sealed;
			/**
			 * Its routing keys, plain (`label_routes`): each key it set with its value's index, and the
			 * seq of the post or reply it accompanies, absent for a change of labels alone.
			 */
			readonly routes: {
				readonly set: ReadonlyArray<readonly [string, string]>;
				readonly with?: number;
			};
	  }
	| {
			/** A name stopped following a thread (`release` with `leave`). */
			readonly kind: "unfollowed";
			readonly thread: number;
			readonly name: string;
	  }
	| {
			readonly kind: "removed";
			/** The thread the removed entry was in, as each post, reply and label change is in one. */
			readonly thread: number;
			/** The seq of the entry removed. */
			readonly removedSeq: number;
			readonly reason: RemovalReason;
	  }
	| {
			/**
			 * A claim taken while free, taken over from a live holder, let go of, or lapsed, as its holder
			 * went quiet.
			 */
			readonly kind: "claimed" | "taken_over" | "released" | "lapsed";
			/** The thread claimed, by its seq; none for a name's own claim. */
			readonly thread: number | undefined;
			/** The name that holds the claim, or held it: for a name's own claim, the name itself. */
			readonly holder: string;
			readonly epoch: number;
			/** What the board knew of a name's lapse as it wrote it; none for any other claim's entry. */
			readonly lapse?: Lapse;
	  };
