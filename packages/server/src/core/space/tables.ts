import { Effect } from "effect";
import { Reader, StoreOwner } from "../domain/reader.ts";
import {
	applyShares,
	fileTheirs,
	markShared,
	readerStands,
	readTheirs,
	removeSharee,
	replyTheirs,
	roomTicketTheirs,
	setAudience,
	sharedPage,
	wholePage,
} from "./audience.ts";
import {
	createGroup,
	listGroups,
	removeGroup,
	renameGroup,
	setMembers,
	unknownGroups,
} from "./groups.ts";
import {
	decision,
	denied,
	elicit,
	elicitationAnswered,
	elicited,
	hookOf,
	permission,
	plan,
	sessionProject,
	terminal,
} from "./hooks.ts";
import { beginRemoval, endRemoval, removalOf, sharingWith } from "./removal.ts";
import { unpaused } from "./pauses.ts";
import { archive, snooze, unarchive, wake } from "./marks.ts";
import { close, update } from "./moves.ts";
import {
	beginErase,
	cancelCall,
	cancelTask,
	cancelledOf,
	claimUpload,
	completeUpload,
	createUpload,
	edgeBuild,
	findMany,
	findUpload,
	followTask,
	get,
	issueTicket,
	issueWorkspaceTicket,
	markDelivered,
	open,
	page,
	pausedNow,
	pausedOn,
	people,
	groupsOf,
	holds,
	ready,
	register,
	reply,
	roomTicket,
	search,
	setPause,
	setPauses,
	takeReply,
} from "./operations.ts";
import { finishRooms, leaveRooms } from "./rooms.ts";
import { changeSettings, settings } from "./settings.ts";
import { workingOf } from "./working.ts";

/**
 * What a store serves over RPC, by name. A person's store holds the asks their agents raise; the
 * workspace's store holds none, only what its people share and how they are grouped.
 */

/**
 * What a person's store serves of the asks it holds: reading and replying to them, its person's own
 * snooze and archive of them, and their images, most of them to its own person alone
 * (`personOperations`).
 */
export const askOperations = {
	reply,
	get,
	page,
	snooze: unpaused(snooze),
	wake: unpaused(wake),
	archive: unpaused(archive),
	unarchive: unpaused(unarchive),
	findUpload,
};

/**
 * An operation a person's store serves to its own person alone: the call's reader must be the
 * store's person, and a call read as anyone else dies, running nothing.
 */
const ownerOnly =
	<A extends ReadonlyArray<unknown>, X, E, R>(operation: (...args: A) => Effect.Effect<X, E, R>) =>
	(...args: A): Effect.Effect<X, E, R | Reader | StoreOwner> =>
		Effect.gen(function* () {
			const reader = yield* Reader;
			const { person } = yield* StoreOwner;

			if (reader.id !== person) {
				return yield* Effect.die(
					new Error(
						`A person's store serves this to its own person alone: ${JSON.stringify(reader.id)} called the store of ${JSON.stringify(person)}.`,
					),
				);
			}

			return yield* operation(...args);
		});

/**
 * What a person's store serves: everything an agent does, the search of its asks, its uploads,
 * setting an ask's audience and taking someone who leaves the workspace out of every audience
 * (`removeSharee`), which the core calls as the store's person, and closing the room sockets of
 * those whose access changed (`leaveRooms`), which the workspace's store calls as it, and finishing
 * its rooms as its erasure begins (`finishRooms`), which the core calls as it, each to its own person
 * alone (`ownerOnly`). Eight serve anyone: reading an ask, reading several, replying to
 * one, a pass onto a thread's room, whether one is paused and reading an upload, each only as far as
 * the ask's audience lets its reader (`visible`, `allows`), for whoever an ask is shared with,
 * through the workspace's store; and claiming and completing an upload, whose upload URL is the
 * credential.
 */
export const personOperations = {
	reply,
	get,
	page: ownerOnly(page),
	snooze: ownerOnly(unpaused(snooze)),
	wake: ownerOnly(unpaused(wake)),
	archive: ownerOnly(unpaused(archive)),
	unarchive: ownerOnly(unpaused(unarchive)),
	findUpload,
	issueTicket: ownerOnly(issueTicket),
	open: ownerOnly(unpaused(open)),
	plan: ownerOnly(unpaused(plan)),
	permission: ownerOnly(unpaused(permission)),
	decision: ownerOnly(unpaused(decision)),
	hookOf: ownerOnly(hookOf),
	// What people are editing in a review's room, read for its agent's read_ask.
	workingOf: ownerOnly(workingOf),
	pausedOn,
	pausedNow: ownerOnly(pausedNow),
	setPause: ownerOnly(setPause),
	// A block's update is told while the store is paused too: it opens nothing an agent follows.
	denied: ownerOnly(denied),
	terminal: ownerOnly(terminal),
	// The terminal's box beside a held permission call. Its answer decides that call while the store is
	// paused too, as the harness's own prompt's answer does (`terminal`).
	elicit: ownerOnly(elicit),
	elicited: ownerOnly(elicited),
	elicitationAnswered: ownerOnly(elicitationAnswered),
	// A session's project is kept while the store is paused too: it opens nothing, and a block's update
	// is filed under it.
	sessionProject: ownerOnly(sessionProject),
	// The person's own settings: kept while the store is paused too, as nothing opens of them.
	settings: ownerOnly(settings),
	changeSettings: ownerOnly(changeSettings),
	update: ownerOnly(unpaused(update)),
	close: ownerOnly(unpaused(close)),
	takeReply: ownerOnly(unpaused(takeReply)),
	markDelivered: ownerOnly(unpaused(markDelivered)),
	cancelCall: ownerOnly(cancelCall),
	followTask: ownerOnly(followTask),
	cancelTask: ownerOnly(cancelTask),
	cancelledOf: ownerOnly(cancelledOf),
	createUpload: ownerOnly(unpaused(createUpload)),
	claimUpload,
	completeUpload,
	search: ownerOnly(search),
	setAudience: ownerOnly(unpaused(setAudience)),
	// Taken out while the store is paused too: it moves nothing an agent follows.
	removeSharee: ownerOnly(removeSharee),
	findMany,
	roomTicket,
	// Closed while the store is paused too: it moves nothing an agent follows.
	leaveRooms: ownerOnly(leaveRooms),
	// Finished as the store's erasure begins, in the call before its erase, which deletes them.
	finishRooms: ownerOnly(finishRooms),
};

/**
 * What the workspace's store serves: the asks its people share with the reader, a page at a time
 * (`sharedPage`); the registry of its people's stores, the words on their pauses (`setPauses`), an
 * answer that it serves (`ready`), the build of the edge in front of it (`edgeBuild`), the mark that
 * its erasure has begun, the two ends of a person's removal, and who is being removed and how many
 * times each person has left (`sharingWith`), and its groups; the pointers its people's stores relay
 * (`applyShares`); and, for a sharee, another person's ask read, replied to, marked and its files
 * found in that person's store, and a pass onto its room issued there; and whether the reader
 * stands, for a pass an owner's store issues itself (`readerStands`). Its event socket's tickets
 * refuse someone being removed (`issueWorkspaceTicket`).
 */
export const spaceOperations = {
	page: sharedPage,
	wholePage,
	issueTicket: issueWorkspaceTicket,
	register,
	setPauses,
	people,
	groupsOf,
	holds,
	ready,
	edgeBuild,
	beginErase,
	removalOf,
	beginRemoval,
	endRemoval,
	sharingWith,
	listGroups,
	createGroup,
	renameGroup,
	removeGroup,
	setMembers,
	unknownGroups,
	applyShares,
	readTheirs,
	replyTheirs,
	fileTheirs,
	markShared,
	roomTicketTheirs,
	readerStands,
};

/** Every operation either store serves, by name. */
export type Operations = typeof personOperations & typeof spaceOperations;

/** An operation by name, as a store serves it. */
export type OperationName = keyof Operations;
