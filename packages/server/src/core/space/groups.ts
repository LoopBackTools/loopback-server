import { groupPrincipal } from "@loopbacktools/contract";
import type { AskRef } from "@loopbacktools/contract";
import { Clock, Effect, Option } from "effect";
import { TooManyGroups, WorkspaceGroupsFull } from "../domain/errors.ts";
import { attentionDue } from "./attention.ts";
import { GroupStore, RoomLeaves } from "./groups-store.ts";
import { LEAVES_JOB, leavesOwed } from "./rooms.ts";
import { Host } from "./services.ts";
import { SharedStore } from "./shared-store.ts";
import { transaction } from "./storage.ts";

/**
 * The workspace's groups, as its store serves them. Who may change them is the core's to check
 * before it calls (`mayManageGroups`), and the edge's (only the person's own credential). A change
 * in who is in a group closes the workspace sockets of the people it moved, so each reconnects
 * holding the groups it is in now; and the people it took out have their sockets closed in the
 * rooms of the threads still open shared with the group (`leavingRooms`), so each is admitted anew
 * with what they may now do, or refused. Someone it put in loses nothing: what they may do with a
 * thread is what any of their principals lets them, so their room sockets stay as they are.
 */

/** The threads still open shared with the group `id`, as the store's pointers say. */
const sharedWithGroup = (id: string) =>
	Effect.flatMap(SharedStore, (pointers) => pointers.openHeld([groupPrincipal(id)]));

/**
 * Inside a group change's transaction, as its last writes: the leaves it owes as `people` leave a
 * group (`leavesOwed`), one for each owner of the threads `shared`, those still open shared with it,
 * and the store's alarm set for them now, so the change and what it owes commit together or neither
 * does. The alarm delivers them (`leavesJob`), and the change never waits on an owner's store.
 */
const leavingRooms = (people: ReadonlyArray<string>, shared: ReadonlyArray<AskRef>) =>
	Effect.gen(function* () {
		const owed = leavesOwed(people, shared);

		if (owed.length === 0) {
			return;
		}

		yield* (yield* RoomLeaves).owe(owed);
		yield* (yield* Host).arm(LEAVES_JOB, yield* Clock.currentTimeMillis);
	});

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
 * and one transaction, so no page lists an ask by it, with the leaves it owes everyone who was in it
 * on the threads still open shared with it, read before its pointers go (`leavingRooms`); then
 * closes the workspace sockets of everyone who was in it, whose reconnect starts from a page without
 * them. An ask shared with it still names it, and shows no one by it. Answers whether there was such
 * a group.
 */
export const removeGroup = Effect.fn("Space.removeGroup")(function* (id: string) {
	const groups = yield* GroupStore;
	const pointers = yield* SharedStore;

	const removed = yield* transaction(
		Effect.gen(function* () {
			// Read before its pointers go with it: the threads whose rooms its members may be in by it.
			const shared = yield* sharedWithGroup(id);
			yield* pointers.dropPrincipal(groupPrincipal(id));
			const gone = yield* groups.remove(id);

			if (Option.isSome(gone)) {
				yield* leavingRooms(gone.value.members, shared);
				// Everyone who was in it loses what was shared with them by it.
				yield* attentionDue(gone.value.members);
			}

			return gone;
		}),
	);

	if (Option.isNone(removed)) {
		return false;
	}

	yield* (yield* Host).regrouped(removed.value.members);

	return true;
});

/**
 * Sets who is in a group, answering it as it is now, or null for no such group, and closes the
 * workspace sockets of the people it added or removed. Those it removed are owed a leave of the
 * rooms of the threads still open shared with it, in the same transaction (`leavingRooms`). Refused
 * as `TooManyGroups`, writing nothing, when anyone it adds would be in more than
 * `MAX_GROUPS_PER_PERSON` groups: it is set and checked in one transaction, which a refusal rolls
 * back. Someone already in the group isn't added, however many groups they are in.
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

			if (changed.value.removed.length > 0) {
				yield* leavingRooms(changed.value.removed, yield* sharedWithGroup(id));
			}

			// Those it added gain what is shared with it, and those it removed lose it; those in it
			// before and after see no change.
			yield* attentionDue([...changed.value.added, ...changed.value.removed]);

			return changed.value;
		}),
	);

	if (set === undefined) {
		return null;
	}

	yield* (yield* Host).regrouped([...set.added, ...set.removed]);

	return set.group;
});

/** Those of `ids` that name no group in the workspace, each once. */
export const unknownGroups = Effect.fn("Space.unknownGroups")(function* (
	ids: ReadonlyArray<string>,
) {
	return yield* (yield* GroupStore).unknown(ids);
});
