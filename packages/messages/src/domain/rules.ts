import { Effect } from "effect";
import {
	LabelInvalid,
	NameInvalid,
	BoardInvalid,
	PostTooLarge,
	ThreadNotFound,
	TooManyAddressees,
	TooManyLabels,
} from "./errors.ts";
import {
	MAX_ADDRESSEES,
	MAX_LABEL_VALUE,
	MAX_LABELS,
	MAX_POST_BYTES,
	LABEL_KEY_PATTERN,
	NAME_PATTERN,
	TITLE_CHARS,
} from "./limits.ts";

const encoder = new TextEncoder();

/**
 * Every way a line of text can end, as a reader splits lines: `\r\n`, and `\n`, `\r`, `\v`, `\f`,
 * U+001C, U+001D, U+001E, U+0085, U+2028 and U+2029. It is the inbox's set (`LINE_BREAK` in
 * packages/server/src/core/replies.ts) and three more: the separators U+001C, U+001D and U+001E,
 * which Python's `str.splitlines` splits at too. Unicode gives them the paragraph separator's class
 * (Bidi_Class B), as it gives U+0085 and U+2029, so a reader that splits at them would otherwise see
 * a line of a post that no quote opens. Held here once for the domain: a thread's title ends at the
 * first, a label's value holds none, and every line of what an agent is shown is quoted at each
 * (text.ts). It has no `g` flag, so `test` keeps no state from one call to the next.
 */
// oxlint-disable-next-line no-control-regex -- U+001C to U+001E are line breaks a reader splits at
export const LINE_BREAK = /\r\n|[\n\r\v\f\u001c-\u001e\u0085\u2028\u2029]/u;

/** Code points, not UTF-16 units: an emoji is one. */
const codePoints = (text: string): number => Array.from(text).length;

/** A board's name, as given, or `BoardInvalid`. */
export const checkBoard = (board: string): Effect.Effect<string, BoardInvalid> =>
	NAME_PATTERN.test(board) ? Effect.succeed(board) : Effect.fail(new BoardInvalid());

/** An agent's name, as given, or `NameInvalid`. */
export const checkName = (name: string): Effect.Effect<string, NameInvalid> =>
	NAME_PATTERN.test(name) ? Effect.succeed(name) : Effect.fail(new NameInvalid());

/** Post text, as given, held to 16,384 UTF-8 bytes. */
export const checkText = (text: string): Effect.Effect<string, PostTooLarge> =>
	encoder.encode(text).byteLength <= MAX_POST_BYTES
		? Effect.succeed(text)
		: Effect.fail(new PostTooLarge());

/** Every line break a reader splits at (`LINE_BREAK`), wherever it is in a text. */
const LINE_BREAKS = new RegExp(LINE_BREAK.source, "gu");

/**
 * Text that says something: some character that isn't white space or a line break a reader splits
 * at (`LINE_BREAK`), which counts U+0085 and U+001C to U+001E, as `trim` doesn't.
 */
const says = (text: string) => text.replaceAll(LINE_BREAKS, "").trim() !== "";

/** The text given, held to a post's size; none when none was given, or it says nothing. */
export const textOf = (
	given: string | undefined,
): Effect.Effect<string | undefined, PostTooLarge> =>
	given === undefined
		? Effect.succeed(undefined)
		: Effect.map(checkText(given), (text) => (says(text) ? text : undefined));

/**
 * The names a post is addressed to: each a valid name, duplicates dropped, order kept. At most 16
 * are given, counted as given, duplicates and all, as the contract holds `to` (`maxItems`), so the
 * core refuses what the edge does.
 */
export const checkAddressees = (
	to: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<string>, TooManyAddressees | NameInvalid> =>
	Effect.gen(function* () {
		if (to.length > MAX_ADDRESSEES) {
			return yield* Effect.fail(new TooManyAddressees());
		}

		const distinct = [...new Set(to)];

		for (const name of distinct) {
			yield* checkName(name);
		}

		return distinct;
	});

const validKey = (key: string): boolean => LABEL_KEY_PATTERN.test(key);

/**
 * A label's value: at most 256 code points, on one line. It holds no control character (C0, DEL or
 * C1), and no line break a reader splits at (`LINE_BREAK`), which adds U+2028 and U+2029, neither of
 * them a control character.
 */
const validValue = (value: string): boolean =>
	!/\p{Cc}/u.test(value) && !LINE_BREAK.test(value) && codePoints(value) <= MAX_LABEL_VALUE;

/**
 * Applies a label change to a thread's labels: a string sets, `null` removes. Answers what was set,
 * what was unset (only keys the thread carried) and the labels the thread carries after.
 */
export const checkLabels = (
	current: Readonly<Record<string, string>>,
	change: Readonly<Record<string, string | null>>,
): Effect.Effect<
	{ set: Record<string, string>; unset: Array<string>; next: Record<string, string> },
	LabelInvalid | TooManyLabels
> =>
	Effect.gen(function* () {
		const set: Record<string, string> = {};
		const unset: Array<string> = [];

		const next: Record<string, string> = Object.fromEntries(Object.entries(current));

		for (const [key, value] of Object.entries(change)) {
			if (!validKey(key)) {
				return yield* Effect.fail(new LabelInvalid());
			}

			if (value === null) {
				if (Object.hasOwn(next, key)) {
					delete next[key];
					unset.push(key);
				}

				continue;
			}

			if (!validValue(value)) {
				return yield* Effect.fail(new LabelInvalid());
			}

			if (next[key] !== value) {
				set[key] = value;
			}

			next[key] = value;
		}

		if (Object.keys(next).length > MAX_LABELS) {
			return yield* Effect.fail(new TooManyLabels());
		}

		return { set, unset, next };
	});

/** What a read or a wait keeps of a board's threads: those carrying a label, with a value or any. */
export interface LabelFilter {
	readonly key: string;
	/** The value the label must have; none for any. */
	readonly value?: string;
}

/**
 * A label filter as a reader writes it: `key=value` for the label with that value, or `key` for the
 * label with any. A key holds no `=`, so the value starts after the first. A key or a value no label
 * could have is refused as a label is, `LabelInvalid`, rather than matching nothing.
 */
export const checkLabelFilter = (filter: string): Effect.Effect<LabelFilter, LabelInvalid> => {
	const at = filter.indexOf("=");

	if (at === -1) {
		return validKey(filter) ? Effect.succeed({ key: filter }) : Effect.fail(new LabelInvalid());
	}

	const key = filter.slice(0, at);
	const value = filter.slice(at + 1);

	return validKey(key) && validValue(value)
		? Effect.succeed({ key, value })
		: Effect.fail(new LabelInvalid());
};

/**
 * A thread's title: its text's first line, ending at any break a reader splits lines at
 * (`LINE_BREAK`), trimmed, cut at 120 code points.
 */
export const titleOf = (text: string): string =>
	Array.from((text.split(LINE_BREAK, 1)[0] ?? "").trim())
		.slice(0, TITLE_CHARS)
		.join("");

/** A thread's id from its sequence number: `t17`. */
export const threadId = (seq: number): string => `t${seq}`;

/** A thread's sequence number from its id; `ThreadNotFound` for anything but `t` and a positive integer. */
export const threadSeq = (id: string): Effect.Effect<number, ThreadNotFound> =>
	/^t[1-9][0-9]*$/.test(id) && Number.isSafeInteger(Number(id.slice(1)))
		? Effect.succeed(Number(id.slice(1)))
		: Effect.fail(new ThreadNotFound({ thread: id }));
