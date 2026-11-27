import type { ServerEvent } from "@loopbacktools/contract";
import { Effect } from "effect";
import { now } from "./asks.ts";
import { GroupStore, PeopleStore } from "./groups-store.ts";
import { pauseInForce, tellShared } from "./paused-feed.ts";
import { PauseWords } from "./pauses.ts";
import { Host } from "./services.ts";
import { SharedMarkStore, SharedStore } from "./shared-store.ts";
import { transaction } from "./storage.ts";
import { TicketStore } from "./store.ts";

/**
 * Removing a person from the workspace, in the workspace's store: the two ends of `removePerson`
 * (`Spaces.removePerson`), between which the core erases the person's own store and their files.
 * See docs/architecture.md, "Removing a person".
 */

/**
 * Begins removing the person from the workspace, whether or not the registry holds them, as an
 * admin can put someone in a group before they ever open Loopback; and answers whether it does,
 * which is whether they have a store to erase: their files are erased either way, as their host
 * may have kept a picture of theirs. It marks them first
 * (`PeopleStore.beginRemoval`), so from then on nothing is shared from them or marked by them, no
 * one reaches their store and their store can't join the registry; then, in one transaction, drops
 * every pointer to their asks, every mark they made or that sits on their asks, and their place in
 * every group, forgets the word on whether their asks are paused, and voids every pass onto its event socket issued them and not yet spent, which no
 * gate would check again. Each person a dropped pointer reached hears `ask.removed` for it on their
 * workspace sockets, and the person's own workspace sockets are closed (`Host.regrouped`), their
 * reconnect refused here and at the gate.
 * Safe to run again: a run after one that stopped partway finds what is left.
 */
export const beginRemoval = Effect.fn("Space.beginRemoval")(function* (person: string) {
	const registered = yield* (yield* PeopleStore).beginRemoval(person, yield* now);
	const paused = yield* pauseInForce(person);

	const dropped = yield* transaction(
		Effect.gen(function* () {
			const pointers = yield* (yield* SharedStore).dropOwner(person);
			yield* (yield* SharedMarkStore).forget(person);
			yield* (yield* GroupStore).leaveAll(person);
			yield* (yield* TicketStore).forget(person);
			yield* (yield* PauseWords).forget(person);

			return pointers;
		}),
	);

	const reached = new Map<string, Array<string>>();

	for (const { principal, askId } of dropped) {
		const principals = reached.get(askId);

		if (principals === undefined) {
			reached.set(askId, [principal]);
		} else {
			principals.push(principal);
		}
	}

	const host = yield* Host;

	for (const [askId, principals] of reached) {
		const removed: ServerEvent = { type: "ask.removed", askId, owner: person };
		yield* host.broadcast([...new Set(principals)], (reader) =>
			reader.id === person ? undefined : removed,
		);
	}

	// Whoever was told their asks are paused holds none of them now.
	if (paused !== null) {
		yield* tellShared(person, [...new Set(dropped.map(({ principal }) => principal))], []);
	}

	yield* host.regrouped([person]);

	return registered;
});

/**
 * Ends the person's removal, once their store and files are gone: they leave every group a change
 * made meanwhile put them back in, and then the registry, its mark going with them. If they join
 * again, their store starts empty. Safe to run again.
 */
export const endRemoval = Effect.fn("Space.endRemoval")(function* (person: string) {
	yield* transaction(
		Effect.gen(function* () {
			yield* (yield* GroupStore).leaveAll(person);
			yield* (yield* PeopleStore).endRemoval(person);
		}),
	);

	return null;
});
