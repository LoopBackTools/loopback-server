import type { Gate } from "@loopbacktools/server/edge";
import { Effect } from "effect";
import { Unauthorized } from "../src/edge/index.ts";
import type { Callers } from "../src/edge/index.ts";

/**
 * Connect's callers, by the gate the inbox is behind. Only a person's own credential gets in. One their
 * agents hold is refused as if it were nobody's: an agent has no business adding or removing a device.
 */
export const callersOf =
	(gate: Gate): Callers =>
	(request) =>
		gate.authenticate(request).pipe(
			Effect.mapError(
				({ challenge }) => new Unauthorized(challenge === undefined ? {} : { challenge }),
			),
			Effect.filterOrFail(
				({ access }) => access.as === "person",
				() => new Unauthorized({}),
			),
			Effect.map(({ access }) => ({ person: access.actor.id, may: "everything" as const })),
		);
