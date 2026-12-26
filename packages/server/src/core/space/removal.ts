import { EVERYONE, groupPrincipal, personPrincipal } from "@loopbacktools/contract";
import type { AskRef, ServerEvent } from "@loopbacktools/contract";
import { Effect } from "effect";
import { attentionDue, peopleUnder } from "./attention.ts";
import { now } from "./asks.ts";
import { GroupStore, PeopleStore } from "./groups-store.ts";
import { pauseInForce, tellShared } from "./paused-feed.ts";
import { PauseWords } from "./pauses.ts";
import { leaveRoomsOf } from "./rooms.ts";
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
 * The number a removal of the person goes by when its host names none (`PeopleStore.removalOf`): asked
 * for in a call of its own, before the one that begins it. That one is made again when its answer is
 * lost, and a try of it that lands once the person is back is late by the number it carries; one that
 * drew its own as it landed would remove them.
 */
export const removalOf = Effect.fn("Space.removalOf")(function* (person: string) {
	return yield* (yield* PeopleStore).removalOf(person);
});

/**
 * Begins removing the person from the workspace, whether or not the registry holds them, as an
 * admin can put someone in a group before they ever open Loopback; and answers whether it does,
 * which is whether they have a store to erase (`registered`): their files are erased either way, as
 * their host may have kept a picture of theirs; the asks shared with them by name whose owners'
 * stores must take them out of their audiences (`sharedWith`). Each of those stores takes them out of
 * a share stamped with a lower number than `removal`, and of none stamped with it, so a call of theirs
 * that lands late leaves a share made with them since. One that is late itself does nothing at all
 * (`RemovalLate`). It marks
 * them first, under the removal's number (`PeopleStore.beginRemoval`), so from then on nothing is
 * shared from them or marked by them, nothing is shared with them anew (the core refuses a share
 * naming them, and a relay naming them sets no pointer of theirs and has its owner's store let them
 * go: `sharingWith`, `applyShares`), no one reaches their store and their store can't join the
 * registry; and no share made before it, stamped with the number they had until then, ever reaches
 * them again, however late its relay lands, even after the removal is done and someone has joined
 * by their id: its relay sets no pointer of theirs and has its owner's store let them go, and the
 * owner's store shows it to no reader whose number isn't its stamp (`audienceFor`). In the same
 * transaction it drops every pointer to their asks, every mark they made or that sits on their asks,
 * and their place in every group, forgets the word on whether their asks are paused, voids every
 * pass onto its event socket issued them and not yet spent, which no gate would check again, and
 * reads every ask their own principal (`u:<person>`) holds a pointer to, of an owner whose store
 * may be reached (`PeopleStore.has`): one whose own removal has begun is left out, as their asks go
 * with them. Those pointers stay until the removal ends (`endRemoval`), so a run after one that
 * stopped before every owner's store heard reads them again; meanwhile they show the person
 * nothing, as their page shares them nothing and their sockets are refused. Each person a dropped
 * pointer reached hears `ask.removed` for it on their workspace sockets, and the person's own
 * workspace sockets are closed (`Host.regrouped`), their reconnect refused here and at the gate.
 * Last, once all of that is done, which never waits on an owner's store, the owners' stores of the
 * threads still open they may see, shared with them by name, with the whole workspace or with a
 * group they were in as the removal began, which its mark keeps, close their sockets in those
 * threads' rooms and void their passes onto them (`leaveRoomsOf`); no pass is issued them after the
 * mark (`readerAllowed`). An owner's store that never answers fails the removal once every one has
 * been tried, as the core's own step after this does, and the run after it finds the same threads,
 * by the groups the mark kept, and closes them again. Safe to run again: a run after one that
 * stopped partway finds what is left.
 */
export const beginRemoval = Effect.fn("Space.beginRemoval")(function* (
	person: string,
	removal: number,
) {
	const registry = yield* PeopleStore;
	const at = yield* now;

	const { registered, groups, paused, dropped, sharedWith } = yield* transaction(
		Effect.gen(function* () {
			// The groups they are in as it begins are kept with its mark, so a run of it after one that
			// stopped, once they had left them, finds the threads whose rooms they may be in by a group.
			const begun = yield* registry.beginRemoval(
				person,
				removal,
				at,
				yield* (yield* GroupStore).groupsOf(person),
			);

			const pause = yield* pauseInForce(person);
			const shared = yield* SharedStore;
			const pointers = yield* shared.dropOwner(person);
			yield* (yield* SharedMarkStore).forget(person);
			yield* (yield* GroupStore).leaveAll(person);
			yield* (yield* TicketStore).forget(person);
			yield* (yield* PauseWords).forget(person);

			// They have no Your turn here from now on, and everyone their asks were shared with loses
			// those asks; a removal begun again drops no pointer, and finds them due already.
			yield* attentionDue([
				person,
				...(yield* peopleUnder(pointers.map(({ principal }) => principal))),
			]);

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

			return { ...begun, paused: pause, dropped: pointers, sharedWith: named };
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

	// Last, never before its own side: the owners' stores close their room sockets.
	yield* leaveRoomsOf(
		[person],
		yield* (yield* SharedStore).openHeld([
			personPrincipal(person),
			EVERYONE,
			...groups.map(groupPrincipal),
		]),
	);

	return { registered, sharedWith };
});

/**
 * What the core reads before it shares an ask with `people`, in one transaction: those whose
 * removal from the workspace has begun and isn't done (`leaving`), each once, in order, with whom
 * it shares no ask (`audience.unknown_person`), as the asks shared with them are being taken out
 * of their audiences; and the number of each other's last removal (`epochs`), which the
 * owner's store stamps the share with, so a removal that begins after this read leaves the share
 * one made before it (`PeopleStore.sharingWith`). Safe to run again.
 */
export const sharingWith = Effect.fn("Space.sharingWith")(function* (
	people: ReadonlyArray<string>,
) {
	return yield* (yield* PeopleStore).sharingWith(people);
});

/**
 * Ends the person's removal, once their store and files are gone, and the asks shared with them by
 * name have been taken out of their owners' audiences: they leave every group a change made
 * meanwhile put them back in, every pointer of their own principal goes, those whose owners'
 * unshares the relay hasn't carried yet among them, and then they leave the registry, its mark
 * going with them. The number of their last removal stays (`departures`). If they join again, their store
 * starts empty and no ask shared with them before the removal began is shared with them: one the
 * removal reached is out of its audience, and one whose relay lands only after this is stamped
 * with a lower number than theirs, so it sets no pointer of theirs and its owner's store lets them
 * go, and that store shows it to no reader of their number meanwhile (docs/architecture.md,
 * "Removing a person"). It ends the removal numbered `removal` alone: one another run of it has ended
 * changes nothing, as they may be back, and one a later removal has overtaken is late
 * (`RemovalLate`). Safe to run again.
 */
export const endRemoval = Effect.fn("Space.endRemoval")(function* (
	person: string,
	removal: number,
) {
	yield* transaction(
		Effect.gen(function* () {
			const registry = yield* PeopleStore;

			if (!(yield* registry.stands(person, removal))) {
				return;
			}

			yield* (yield* GroupStore).leaveAll(person);
			yield* (yield* SharedStore).dropPrincipal(personPrincipal(person));
			yield* registry.endRemoval(person);
			// They have nothing here from now on.
			yield* attentionDue([person]);
		}),
	);

	return null;
});
