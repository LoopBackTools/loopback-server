import { groupPrincipal } from "@loopbacktools/contract";
import type { AskRef } from "@loopbacktools/contract";
import { Effect, Option } from "effect";
import { TooManyGroups, WorkspaceGroupsFull } from "../domain/errors.ts";
import { EVENTS } from "../../log/events.ts";
import { GroupStore } from "./groups-store.ts";
import { leaveRoomsOf, openSharedWith } from "./rooms.ts";
import { Host } from "./services.ts";
import { SharedStore } from "./shared-store.ts";
import { transaction } from "./storage.ts";

/**
 * The workspace's groups, as its store serves them. Who may change them is the core's to check
 * before it calls (`mayManageGroups`), and the edge's (only the person's own credential). A change
 * in who is in a group closes the workspace sockets of the people it moved, so each reconnects
 * holding the groups it is in now, and their sockets in the rooms of the threads still open shared
 * with the group (`regroupedRooms`), so each is admitted anew with what they may now do, or refused.
 */

/**
 * Has the owners of the threads `shared`, those still open shared with a group, close the room
 * sockets `people` hold on them (`leaveRoomsOf`), as who is in the group changed. The change to the
 * group stands whatever an owner's store does: one that never answers is logged, as the sockets it
 * holds of theirs stay open until they next close.
 */
const regroupedRooms = (people: ReadonlyArray<string>, shared: ReadonlyArray<AskRef>) =>
	leaveRoomsOf(people, shared).pipe(
		Effect.ignoreCause({
			log: "Error",
			message: "An owner's store couldn't close the room sockets of people a group change moved",
		}),
		Effect.annotateLogs({ event: EVENTS.roomsUnreached }),
	);

/**
 * How many groups a person may be in. Each is a principal of theirs, `g:<id>`, and a page of the
 * workspace's asks runs one statement for each principal of its reader, each examining up to four
 * pages' rows: a person in a hundred groups costs about a hundred statements a page. Each is also
 * about fifteen bytes of their workspace socket's attachment, which may hold 16,384: a hundred are
 * well inside it.
 */
export const MAX_GROUPS_PER_PERSON = 100;

/**
 * How many groups a workspace may hold. Its groups are listed whole, each with the people in it, in
 * one answer: a thousand groups, each named in at most eighty characters, are about a hundred
 * kilobytes before their members, whom `MAX_GROUPS_PER_PERSON` bounds, a hundred groups a person.
 * It is ten times what any one person may be in.
 */
export const MAX_GROUPS_PER_WORKSPACE = 1000;

/** Every group in the workspace, by name, with the people in it. */
export const listGroups = Effect.fn("Space.listGroups")(function* () {
	return yield* (yield* GroupStore).list;
});

/**
 * Makes a group with no one in it. Refused as `WorkspaceGroupsFull`, making none, when the
 * workspace holds `MAX_GROUPS_PER_WORKSPACE` already: they are counted and it is made in one
 * transaction.
 */
export const createGroup = Effect.fn("Space.createGroup")(function* (name: string) {
	const groups = yield* GroupStore;

	return yield* transaction(
		Effect.gen(function* () {
			if ((yield* groups.count) >= MAX_GROUPS_PER_WORKSPACE) {
				return yield* new WorkspaceGroupsFull();
			}

			return yield* groups.create(name);
		}),
	);
});

/** Renames a group, answering it as it is now, or null for no such group. */
export const renameGroup = Effect.fn("Space.renameGroup")(function* (id: string, name: string) {
	return Option.getOrNull(yield* (yield* GroupStore).rename(id, name));
});

/**
 * Removes a group, and the pointers to the asks shared with it before the group, in one statement
 * and one transaction, so no page lists an ask by it; then closes the workspace sockets of everyone
 * who was in it, whose reconnect starts from a page without them, and their sockets in the rooms of
 * the threads still open shared with it (`regroupedRooms`). An ask shared with it still names it,
 * and shows no one by it. Answers whether there was such a group.
 */
export const removeGroup = Effect.fn("Space.removeGroup")(function* (id: string) {
	const groups = yield* GroupStore;
	const pointers = yield* SharedStore;
	// Read before its pointers go with it: the threads whose rooms its members may be in by it.
	const shared = yield* openSharedWith([groupPrincipal(id)]);

	const removed = yield* transaction(
		Effect.andThen(pointers.dropPrincipal(groupPrincipal(id)), groups.remove(id)),
	);

	if (Option.isNone(removed)) {
		return false;
	}

	yield* (yield* Host).regrouped(removed.value.members);
	yield* regroupedRooms(removed.value.members, shared);

	return true;
});

/**
 * Sets who is in a group, answering it as it is now, or null for no such group, and closes the
 * workspace sockets of the people it added or removed, and their sockets in the rooms of the threads
 * still open shared with it (`regroupedRooms`). Refused as `TooManyGroups`, writing nothing,
 * when anyone it adds would be in more than `MAX_GROUPS_PER_PERSON` groups: it is set and checked in
 * one transaction, which a refusal rolls back. Someone already in the group isn't added, however
 * many groups they are in.
 */
export const setMembers = Effect.fn("Space.setMembers")(function* (
	id: string,
	members: ReadonlyArray<string>,
) {
	const groups = yield* GroupStore;

	const set = yield* transaction(
		Effect.gen(function* () {
			const changed = yield* groups.setMembers(id, members);

			if (Option.isNone(changed)) {
				return undefined;
			}

			// Those it added, now in one more group than they were: over, if they were at the cap.
			const over = yield* groups.atCap(changed.value.added, MAX_GROUPS_PER_PERSON + 1);

			if (over.length > 0) {
				return yield* new TooManyGroups({ people: over });
			}

			return changed.value;
		}),
	);

	if (set === undefined) {
		return null;
	}

	const moved = [...set.added, ...set.removed];
	yield* (yield* Host).regrouped(moved);

	if (moved.length > 0) {
		yield* regroupedRooms(moved, yield* openSharedWith([groupPrincipal(id)]));
	}

	return set.group;
});

/** Those of `ids` that name no group in the workspace, each once. */
export const unknownGroups = Effect.fn("Space.unknownGroups")(function* (
	ids: ReadonlyArray<string>,
) {
	return yield* (yield* GroupStore).unknown(ids);
});
