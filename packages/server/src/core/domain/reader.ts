import { permissionsOf } from "@loopbacktools/contract";
import type { Me, Permissions } from "@loopbacktools/contract";
import { Context, Effect } from "effect";
import { standingOf } from "./ask.ts";
import type { AskRecord } from "./ask.ts";

/**
 * Who reads a store's asks, and what each of them may do there: every read of an ask names its
 * reader, and a store shows it only to someone who may see it. See `permissionsOf`.
 */

/** Who is reading: the call's reader, by their id and the groups they are in. */
export class Reader extends Context.Service<Reader, Me>()("loopback/Reader") {}

/** The person whose store this is, every ask's owner there; null for the workspace's store. */
export class StoreOwner extends Context.Service<StoreOwner, { readonly person: string | null }>()(
	"loopback/StoreOwner",
) {}

/**
 * What the reader may do with an ask the store holds: `permissionsOf` on the store's person, as the
 * ask's owner, the ask's audience, whether a hook opened it, and whether no agent hears a question
 * back on it (`standingOf`).
 */
export const permissionsFor = (
	record: Pick<AskRecord, "audience" | "kind" | "hook" | "hookRequest">,
): Effect.Effect<Permissions, never, Reader | StoreOwner> =>
	Effect.gen(function* () {
		const reader = yield* Reader;
		const { person } = yield* StoreOwner;

		// The workspace's store holds no asks: one there would be no one's, shown to no one.
		if (person === null) {
			return NOTHING;
		}

		return permissionsOf(
			{ owner: person, audience: record.audience, ...standingOf(record) },
			reader,
		);
	});

/** What no one may do. */
const NOTHING: Permissions = {
	see: false,
	askBack: false,
	decide: false,
	dismiss: false,
	share: false,
};

/** Whether the reader may see an ask the store holds: the one check every read of an ask makes. */
export const visible = (
	record: Pick<AskRecord, "audience" | "kind" | "hook" | "hookRequest">,
): Effect.Effect<boolean, never, Reader | StoreOwner> =>
	Effect.map(permissionsFor(record), (permissions) => permissions.see);

/**
 * The marks reader a call names, which must be its reader: a call naming another dies. One naming
 * none reads as no one in particular, as an agent reads, with no one's marks.
 */
export const marksFor = (
	reader: string | undefined,
): Effect.Effect<string | undefined, never, Reader> =>
	Effect.gen(function* () {
		if (reader === undefined) {
			return undefined;
		}

		const { id } = yield* Reader;

		if (reader !== id) {
			return yield* Effect.die(
				new Error(
					`A call read as ${JSON.stringify(id)} asked for the marks of ${JSON.stringify(reader)}.`,
				),
			);
		}

		return reader;
	});
