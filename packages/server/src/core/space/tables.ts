import { Effect } from "effect";
import { Reader, StoreOwner } from "../domain/reader.ts";
import {
	applyShares,
	fileTheirs,
	markShared,
	readTheirs,
	replyTheirs,
	setAudience,
	sharedPage,
} from "./audience.ts";
import {
	createGroup,
	listGroups,
	removeGroup,
	renameGroup,
	setMembers,
	unknownGroups,
} from "./groups.ts";
import { permission, plan, terminal } from "./hooks.ts";
import { beginRemoval, endRemoval } from "./removal.ts";
import { archive, snooze, unarchive, wake } from "./marks.ts";
import { close, update } from "./moves.ts";
import {
	beginErase,
	cancelCall,
	cancelTask,
	claimUpload,
	completeUpload,
	createUpload,
	findMany,
	findUpload,
	followTask,
	get,
	issueTicket,
	issueWorkspaceTicket,
	markDelivered,
	open,
	page,
	people,
	register,
	reply,
	search,
	takeReply,
} from "./operations.ts";

/**
 * What a store serves over RPC, by name. Both kinds hold asks: a person's store the asks their
 * agents raise, the workspace's store the asks from before people had stores of their own.
 */

/**
 * What both stores serve: reading and replying to the asks they hold, each person's own snooze and
 * archive of them, and their images. The workspace's store serves them to everyone in it, and a
 * person's store most of them to its own person alone (`personOperations`). Each serves the event
 * socket's tickets as well, which the store that issued one spends as the socket opens, in a form
 * of its own: the workspace's refuses someone being removed (`issueWorkspaceTicket`).
 */
export const askOperations = {
	reply,
	get,
	page,
	snooze,
	wake,
	archive,
	unarchive,
	findUpload,
};

/**
 * An operation a person's store serves to its own person alone: the call's reader must be the
 * store's person, and a call read as anyone else dies, running nothing.
 */
const ownerOnly =
	<A extends readonly unknown[], X, E, R>(operation: (...args: A) => Effect.Effect<X, E, R>) =>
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
 * What a person's store serves: everything an agent does, the search of its asks, its uploads and
 * setting an ask's audience, each to its own person alone (`ownerOnly`). Six serve anyone: reading
 * an ask, reading several, replying to one and reading an upload, each only as far as the ask's
 * audience lets its reader (`visible`, `allows`), for whoever an ask is shared with, through the
 * workspace's store; and claiming and completing an upload, whose upload URL is the credential.
 */
export const personOperations = {
	reply,
	get,
	page: ownerOnly(page),
	snooze: ownerOnly(snooze),
	wake: ownerOnly(wake),
	archive: ownerOnly(archive),
	unarchive: ownerOnly(unarchive),
	findUpload,
	issueTicket: ownerOnly(issueTicket),
	open: ownerOnly(open),
	plan: ownerOnly(plan),
	permission: ownerOnly(permission),
	terminal: ownerOnly(terminal),
	update: ownerOnly(update),
	close: ownerOnly(close),
	takeReply: ownerOnly(takeReply),
	markDelivered: ownerOnly(markDelivered),
	cancelCall: ownerOnly(cancelCall),
	followTask: ownerOnly(followTask),
	cancelTask: ownerOnly(cancelTask),
	createUpload: ownerOnly(createUpload),
	claimUpload,
	completeUpload,
	search: ownerOnly(search),
	setAudience: ownerOnly(setAudience),
	findMany,
};

/**
 * What the workspace's store serves: its old asks, merged on each page with the asks its people
 * share with the reader (`sharedPage`); the registry of its people's stores, the mark that its
 * erasure has begun, the two ends of a person's removal, and its groups; the pointers its people's
 * stores relay (`applyShares`); and,
 * for a sharee, another person's ask read, replied to, marked and its files found in that person's
 * store.
 */
export const spaceOperations = {
	...askOperations,
	page: sharedPage,
	issueTicket: issueWorkspaceTicket,
	register,
	people,
	beginErase,
	beginRemoval,
	endRemoval,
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
};

/** Every operation either store serves, by name. */
export type Operations = typeof personOperations & typeof spaceOperations;

/** An operation by name, as a store serves it. */
export type OperationName = keyof Operations;
