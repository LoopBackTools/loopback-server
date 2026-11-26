import { personPrincipal } from "@loopbacktools/contract";
import type { AskRef, ServerEvent } from "@loopbacktools/contract";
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
 * (`Spaces.removePerson`), between which the core has the owner of each ask shared with them by
 * name take them out of its audience, and erases the person's own store and their files. See
 * docs/architecture.md, "Removing a person".
 */

/**
 * Begins removing the person from the workspace, whether or not the registry holds them, as an
 * admin can put someone in a group before they ever open Loopback; and answers whether it does,
 * which is whether they have a store and files to erase (`registered`), and the asks shared with
 * them by name whose owners' stores must take them out of their audiences (`sharedWith`). It marks
 * them first (`PeopleStore.beginRemoval`), so from then on nothing is shared from them or marked by
 * them, nothing is shared with them anew (the core refuses a share naming them, and a relay naming
 * them sets no pointer of theirs and has its owner's store let them go: `leavingPeople`,
 * `applyShares`), no one reaches their store and their store can't join the registry; then, in one
 * transaction, drops every pointer to their asks, every mark they made or that sits on their asks,
 * and their place in every group, forgets the word on whether their asks are paused, voids every
 * pass onto its event socket issued them and not yet spent, which no gate would check again, and
 * reads every ask their own principal (`u:<person>`) holds a pointer to, of an owner whose store
 * may be reached (`PeopleStore.has`): one whose own removal has begun is left out, as their asks
 * go with them. Those pointers stay until the removal ends (`endRemoval`), so a run after one that
 * stopped before every owner's store heard reads them again; meanwhile they show the person
 * nothing, as their page shares them nothing and their sockets are refused. Each person a dropped
 * pointer reached hears `ask.removed` for it on their workspace sockets, and the person's own
 * workspace sockets are closed (`Host.regrouped`), their reconnect refused here and at the gate.
 * Safe to run again: a run after one that stopped partway finds what is left.
 */
export const beginRemoval = Effect.fn("Space.beginRemoval")(function* (person: string) {
	const registry = yield* PeopleStore;
	const registered = yield* registry.beginRemoval(person, yield* now);
	const paused = yield* pauseInForce(person);

	const { dropped, sharedWith } = yield* transaction(
		Effect.gen(function* () {
			const shared = yield* SharedStore;
			const pointers = yield* shared.dropOwner(person);
			yield* (yield* SharedMarkStore).forget(person);
			yield* (yield* GroupStore).leaveAll(person);
			yield* (yield* TicketStore).forget(person);
			yield* (yield* PauseWords).forget(person);

			const held = yield* shared.held(personPrincipal(person));
			const reachable = new Map<string, boolean>();

			for (const { owner } of held) {
				if (!reachable.has(owner)) {
					reachable.set(owner, yield* registry.has(owner));
				}
			}

			const named: ReadonlyArray<AskRef> = held.filter(
				({ owner }) => reachable.get(owner) === true,
			);

			return { dropped: pointers, sharedWith: named };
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

	return { registered, sharedWith };
});

/**
 * Those of `people` whose removal from the workspace has begun and isn't done, each once, in
 * order: the core shares no ask with them (`audience.unknown_person`), as the asks shared with
 * them are being taken out of their audiences.
 */
export const leavingPeople = Effect.fn("Space.leavingPeople")(function* (
	people: ReadonlyArray<string>,
) {
	return yield* (yield* PeopleStore).leaving(people);
});

/**
 * Ends the person's removal, once their store and files are gone, and the asks shared with them by
 * name have been taken out of their owners' audiences: they leave every group a change made
 * meanwhile put them back in, every pointer of their own principal goes, those whose owners'
 * unshares the relay hasn't carried yet among them, and then they leave the registry, its mark
 * going with them. If they join again, their store starts empty and no ask the removal reached is
 * shared with them. It can't reach one shared before the removal began whose relay lands only
 * after this: that lands as a share with someone joining, which is all they are by then
 * (docs/architecture.md, "Removing a person"). Safe to run again.
 */
export const endRemoval = Effect.fn("Space.endRemoval")(function* (person: string) {
	yield* transaction(
		Effect.gen(function* () {
			yield* (yield* GroupStore).leaveAll(person);
			yield* (yield* SharedStore).dropPrincipal(personPrincipal(person));
			yield* (yield* PeopleStore).endRemoval(person);
		}),
	);

	return null;
});
