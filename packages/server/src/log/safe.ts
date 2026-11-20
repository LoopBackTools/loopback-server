/**
 * Marks an error class whose message is fixed English with no content: nothing a person or agent
 * wrote, no key, no sign-in link. A line keeps the message of an error marked so, and only the type
 * and stack of any other, since a foreign error (D1, Drizzle, `JSON.parse`, a fetch) can quote what
 * someone wrote in its message.
 *
 *     class StoreGone extends Error {
 *       readonly [SafeMessage] = true as const;
 *       override readonly message = "The store is gone.";
 *     }
 *
 * It's a registered symbol, so two copies of this module mark and read the same errors.
 */
export const SafeMessage: unique symbol = Symbol.for("@loopbacktools/server/log/SafeMessage");

/** An error whose message is fixed English with no content, marked with `SafeMessage`. */
export interface SafeMessageError extends Error {
	readonly [SafeMessage]: true;
}

/** The message of an error marked with `SafeMessage`, or `undefined` for anything else. */
export const safeMessage = (failure: unknown): string | undefined =>
	failure instanceof Error &&
	(failure as Partial<SafeMessageError>)[SafeMessage] === true &&
	typeof failure.message === "string"
		? failure.message
		: undefined;
