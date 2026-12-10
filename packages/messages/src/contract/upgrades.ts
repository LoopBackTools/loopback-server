import type { PostInput, ReadInput, WaitInput } from "./schema.ts";

/**
 * How a call made at revision 1 of Messages' contract is read at revision 2 (docs/versioned-messages.md,
 * rule 3: a reader upgrades an older message before it acts on it), written by hand beside the spec,
 * one function per message that changed. Revision 1's inputs decode as revision 2's, as every field
 * revision 2 added is optional; what changed is what some of their fields mean.
 */

/** `input` without its optional key `key`, as the same message: one with the key left out. */
const kept = <A extends object>(input: A, key: keyof A): A => {
	const { [key]: _, ...rest } = input;

	// SAFETY: `key` is one of the message's optional fields, so the message without it is still one.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- TypeScript can't see that leaving out an optional key keeps the type
	return rest as A;
};

/**
 * A wait at revision 1: `after` on a wait for a name alone placed the wait, which the board now
 * keeps for the name itself, so it is dropped; with `everything` it stays the board cursor.
 */
export const upgradeWait = <A extends WaitInput>(input: A): A =>
	input.as !== undefined && input.everything !== true ? kept(input, "after") : input;

/** A read at revision 1: `after` on a read for a name placed it, and is dropped, as a wait's is. */
export const upgradeRead = <A extends ReadInput>(input: A): A =>
	input.for !== undefined ? kept(input, "after") : input;

/**
 * A post at revision 1: a reply's `to` was passed over, so it still is, rather than reaching the
 * names it gives, which revision 1's caller never meant.
 */
export const upgradePost = <A extends PostInput>(input: A): A =>
	input.thread !== undefined ? kept(input, "to") : input;
