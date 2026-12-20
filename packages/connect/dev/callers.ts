import type { Gate } from "@loopbacktools/server/edge";
import { RetryLater } from "@loopbacktools/server/edge";
import { Effect } from "effect";
import { CannotSay, Unauthorized } from "../src/edge/index.ts";
import type { Callers } from "../src/edge/index.ts";

/**
 * Connect's callers, by the gate the inbox is behind. Only a person's own credential gets in. One their
 * agents hold is refused as if it were nobody's: an agent has no business adding or removing a device.
 * Where a gate's sign-in is out of reach, as `jwtGate`'s keys can be, the caller is told to try again.
 */
export const callersOf =
	(gate: Gate): Callers =>
	(request) =>
		gate.authenticate(request).pipe(
			Effect.mapError(
				({ challenge }) => new Unauthorized(challenge === undefined ? {} : { challenge }),
			),
			Effect.catchDefect((defect) =>
				// oxlint-disable-next-line @nkzw/no-instanceof -- a gate says so by dying with the server's own error, so the check is for that class
				defect instanceof RetryLater ? Effect.fail(new CannotSay()) : Effect.die(defect),
			),
			Effect.filterOrFail(
				({ access }) => access.as === "person",
				() => new Unauthorized({}),
			),
			// The token gate gives a person one token of their own, so theirs is one sign-in, called as they are.
			Effect.map(({ access: { actor }, expiresAt }) => ({
				person: actor.id,
				may: "everything" as const,
				signIn: actor.id,
				expiresAt,
			})),
		);
