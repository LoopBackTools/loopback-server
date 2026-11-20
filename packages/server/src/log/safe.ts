/**
 * Declares an error class's message: fixed English with no content, so nothing a person or agent
 * wrote, no key and no sign-in link. A line writes that text as the message of an error of the
 * class. For any other error it writes only the type and the frames, since a foreign error (D1,
 * Drizzle, `JSON.parse`, a fetch) can quote what someone wrote in its message.
 *
 *     class StoreGone extends Data.TaggedError("StoreGone") {
 *       static readonly [SafeMessage] = "The store is gone.";
 *     }
 *
 * The text is the class's own, and a line never reads the error's `message`. So nothing passed to a
 * constructor or returned by a getter can reach it, and a subclass is foreign until it declares its
 * own. A base class whose subclasses declare their own types its text as `string`.
 *
 * It's a registered symbol, so two copies of this module declare and read the same text.
 */
export const SafeMessage: unique symbol = Symbol.for("@loopbacktools/server/log/SafeMessage");

/** An error class that declares its message, fixed English with no content, as `SafeMessage`. */
export interface SafeMessageClass {
	readonly [SafeMessage]: string;
}

/**
 * The message an error's own class declares as `SafeMessage`, or `undefined` for anything else: an
 * error whose class declares none, even when a class it extends does.
 */
export const safeMessage = (failure: unknown): string | undefined => {
	if (!(failure instanceof Error)) return undefined;
	const { constructor } = failure;
	if (typeof constructor !== "function" || !Object.hasOwn(constructor, SafeMessage)) {
		return undefined;
	}
	const message: unknown = (constructor as Partial<SafeMessageClass>)[SafeMessage];
	return typeof message === "string" ? message : undefined;
};
