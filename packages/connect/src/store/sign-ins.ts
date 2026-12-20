import { Effect } from "effect";
import { writeEnded } from "./ended.ts";
import { change } from "./storage.ts";
import { forgetWindowsBy, hangUpOn } from "./windows.ts";

/**
 * Ends one of the person's sign-ins: nothing more is taken from it (`stillGood`), and each pairing window
 * it has a part in closes. Nothing else of theirs changes, what it registered included. Done twice, the
 * ten minutes go by the later.
 */
export const endSignIn = Effect.fn("Connect.endSignIn")(function* (signIn: string) {
	const windows = yield* change(Effect.andThen(writeEnded(signIn), forgetWindowsBy(signIn)));

	yield* hangUpOn(windows);
});
