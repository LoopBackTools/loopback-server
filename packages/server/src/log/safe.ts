/**
 * Declares an error class's message: fixed English with no content, so nothing a person or agent
 * wrote, no key and no sign-in link. A line writes that text as the message of an error of the
 * class. For any other error it writes only the type and the frames, since a foreign error (D1,
 * Drizzle, `JSON.parse`, a fetch) can quote what someone wrote in its message. The one exception is a
 * sentence of the runtime's own that a line knows (`RUNTIME_SAYS` in `line.ts`).
 *
 *     class StoreGone extends Data.TaggedError("StoreGone") {
 *       static readonly [SafeMessage] = "The store is gone.";
 *     }
 *
 * The text is the class's own, a string literal declared `static readonly`, and a line never reads
 * the error's `message`. So nothing passed to a constructor or returned by a getter can reach it, and
 * a subclass is foreign until it declares its own. A base class whose subclasses declare their own
 * types its text as `string`. A class that needs its instances' `message` to say the same, as the
 * runtime records an uncaught error's, passes its text to `super`: `super(StoreGone[SafeMessage])`.
 * A schema's error class, whose instances its schema makes too, as it decodes them, returns it from
 * a `message` getter instead.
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
 * error whose class declares none, even when a class it extends does, and a class whose text is a
 * getter, declared or defined on it later, which could compute it from anything. Only a property
 * holding a string is read. That it's a string literal, written where the class is declared and
 * never assigned after, is held of the server's source by its architecture rules.
 */
export const safeMessage = (cause: unknown): string | undefined => {
	if (!(cause instanceof Error)) {
		return undefined;
	}

	const { constructor } = cause;

	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- safe.ts imports nothing at run time, as the architecture test holds since rpc.ts brings it to every edge, so Effect's Predicate can't stand in for typeof, the one check that tells a function apart
	if (typeof constructor !== "function") {
		return undefined;
	}

	const declared = Object.getOwnPropertyDescriptor(constructor, SafeMessage);

	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- safe.ts imports nothing at run time, as the architecture test holds since rpc.ts brings it to every edge, so Effect's Predicate can't stand in for typeof, the one check that tells a string apart
	return declared !== undefined && "value" in declared && typeof declared.value === "string"
		? declared.value
		: undefined;
};
