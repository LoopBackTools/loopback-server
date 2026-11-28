import type { AskRef } from "@loopbacktools/contract";
import { Effect } from "effect";

/**
 * Calls `call` once for each owner of the threads `shared`, with their ids, as many owners at once
 * as `concurrency`, leaving out the owners in `except`. Every owner is tried, and then it dies as
 * the first that failed did: a caller that must not carry on past that fails with it, and any other
 * logs it.
 */
export const eachOwner = Effect.fnUntraced(function* <E, R>(
	shared: ReadonlyArray<AskRef>,
	except: ReadonlySet<string>,
	concurrency: number,
	call: (owner: string, ids: ReadonlyArray<string>) => Effect.Effect<void, E, R>,
) {
	const byOwner = new Map<string, Array<string>>();

	for (const { owner, id } of shared) {
		if (except.has(owner)) {
			continue;
		}

		const ids = byOwner.get(owner);

		if (ids === undefined) {
			byOwner.set(owner, [id]);
		} else {
			ids.push(id);
		}
	}

	const exits = yield* Effect.forEach(byOwner, ([owner, ids]) => Effect.exit(call(owner, ids)), {
		concurrency,
	});

	for (const exit of exits) {
		yield* exit;
	}
});
