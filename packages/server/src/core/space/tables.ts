import { Effect } from "effect";
import { Reader, StoreOwner } from "../domain/reader.ts";
import {
	createGroup,
	listGroups,
	removeGroup,
	renameGroup,
	setMembers,
	unknownGroups,
} from "./groups.ts";
import { permission, plan } from "./hooks.ts";
import { archive, snooze, unarchive, wake } from "./marks.ts";
import { close, update } from "./moves.ts";
import {
	beginErase,
	cancelCall,
	cancelTask,
	claimUpload,
	completeUpload,
	createUpload,
	findUpload,
	followTask,
	get,
	issueTicket,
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
 * archive of them, their images, and the event socket's tickets, each of which the store that
 * issued it spends as the socket opens. The workspace's store serves them to everyone in it, and a
 * person's store most of them to its own person alone (`personOperations`).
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
	issueTicket,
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
 * What a person's store serves: everything an agent does, the search of its asks, and its uploads,
 * each to its own person alone (`ownerOnly`). Five serve anyone: reading an ask, replying to it and
 * reading an upload, each only as far as the ask's audience lets its reader (`visible`, `allows`),
 * for whoever an ask is shared with; and claiming and completing an upload, whose upload URL is the
 * credential.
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
};

/**
 * What the workspace's store serves: its old asks, the registry of its people's stores, the mark
 * that its erasure has begun, and its groups.
 */
export const spaceOperations = {
	...askOperations,
	register,
	people,
	beginErase,
	listGroups,
	createGroup,
	renameGroup,
	removeGroup,
	setMembers,
	unknownGroups,
};

/** Every operation either store serves, by name. */
export type Operations = typeof personOperations & typeof spaceOperations;

/** An operation by name, as a store serves it. */
export type OperationName = keyof Operations;
