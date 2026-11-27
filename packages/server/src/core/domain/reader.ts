import { peopleOf, permissionsOf } from "@loopbacktools/contract";
import type { Audience, Me, Permissions } from "@loopbacktools/contract";
import { Context, Effect } from "effect";
import { epochOf, standingOf } from "./ask.ts";
import type { AskRecord } from "./ask.ts";

/**
 * Who reads a store's asks, and what each of them may do there: every read of an ask names its
 * reader, and a store shows it only to someone who may see it. See `permissionsOf`.
 */

/**
 * Who is reading, as a store reads them: their id and the groups they are in, and, when the
 * workspace's store reaches an owner's store for them, how many times they have left the workspace
 * (`epoch`, `departures`), always given as a `Sharee`. The stores' own, which crosses only between
 * them: no answer, frame or change carries it.
 */
export interface Reading extends Me {
	readonly epoch?: number;
}

/**
 * A reader the workspace's store reaches an owner's store for, as someone its asks may be shared
 * with: in the groups it found them in, and at how many times they have left the workspace as it
 * reaches it (`departures`). The count is required, so every path that reaches an owner's store for
 * a sharee reads it, and the owner's store holds them to it (`audienceFor`).
 */
export interface Sharee extends Me {
	readonly epoch: number;
}

/** Who is reading: the call's reader (`Reading`). */
export class Reader extends Context.Service<Reader, Reading>()("loopback/Reader") {}

/** The person whose store this is, every ask's owner there; null for the workspace's store. */
export class StoreOwner extends Context.Service<StoreOwner, { readonly person: string | null }>()(
	"loopback/StoreOwner",
) {}

/**
 * An ask's audience as `reader` is held to it: without them among its people when what they were
 * stamped with as it was shared with them (`audienceEpochs`) isn't how many times they have left
 * the workspace now (`Reading.epoch`), as when it was shared with them before they last left: that
 * share never reaches them again, whoever joins by their id after. A reader no count comes with, as
 * from a workspace's store on older code, which has counted no one leaving, is at 0. Only their own
 * place in it is judged: no one else's changes what they may do.
 */
export const audienceFor = (
	record: Pick<AskRecord, "audience" | "audienceEpochs">,
	reader: Reading,
): Audience => {
	const { audience, audienceEpochs } = record;
	const people = peopleOf(audience);

	if (!people.includes(reader.id) || epochOf(audienceEpochs, reader.id) === (reader.epoch ?? 0)) {
		return audience;
	}

	const others = people.filter((id) => id !== reader.id);

	const held: Audience = {
		workspace: audience.workspace,
		groups: audience.groups,
		canDecide: audience.canDecide,
	};

	if (others.length > 0) {
		held.people = others;
	}

	return held;
};

/**
 * What `reader` may do with an ask `owner`'s store holds: `permissionsOf` on its owner, its
 * audience as the reader is held to it (`audienceFor`), whether a hook opened it, and whether no
 * agent hears a question back on it (`standingOf`). Every read of an ask in a person's store, and
 * every ask it serves, is held to it.
 */
export const permissionsOn = (
	record: Pick<AskRecord, "audience" | "audienceEpochs" | "kind" | "hook" | "hookRequest">,
	owner: string,
	reader: Reading,
): Permissions =>
	permissionsOf({ owner, audience: audienceFor(record, reader), ...standingOf(record) }, reader);

/**
 * What the call's reader may do with an ask the store holds, the store's person its owner
 * (`permissionsOn`).
 */
export const permissionsFor = (
	record: Pick<AskRecord, "audience" | "audienceEpochs" | "kind" | "hook" | "hookRequest">,
): Effect.Effect<Permissions, never, Reader | StoreOwner> =>
	Effect.gen(function* () {
		const reader = yield* Reader;
		const { person } = yield* StoreOwner;

		// The workspace's store holds no asks: one there would be no one's, shown to no one.
		if (person === null) {
			return NOTHING;
		}

		return permissionsOn(record, person, reader);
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
	record: Pick<AskRecord, "audience" | "audienceEpochs" | "kind" | "hook" | "hookRequest">,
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
