import { Effect } from "effect";
import { writeEnded } from "./ended.ts";
import { change } from "./storage.ts";
import { forgetWindowsBy, hangUpOn } from "./windows.ts";

/**
 * Ends one of the person's sign-ins: nothing more is taken from it (`stillGood`), and each pairing window
 * it has a part in closes. Nothing else of theirs changes, what it registered included. Done twice, it
 * lasts until the later of the two ends.
 */
export const endSignIn = Effect.fn("Connect.endSignIn")(function* (
	signIn: string,
	goodFor: number,
) {
	const windows = yield* change(
		Effect.andThen(writeEnded(signIn, goodFor), forgetWindowsBy(signIn)),
	);

	yield* hangUpOn(windows);
});
