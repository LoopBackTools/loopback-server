import { close, update } from "./moves.ts";
import {
	answerBriefing,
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
	takeReply,
} from "./operations.ts";

/**
 * What a store serves over RPC, by name. Both kinds hold asks: a person's store the asks their
 * agents raise, the workspace's store the asks from before people had stores of their own.
 */

/**
 * What both stores serve: reading and replying to the asks they hold, their images, and the event
 * socket's tickets, each of which the store that issued it spends as the socket opens.
 */
export const askOperations = { reply, get, page, findUpload, issueTicket };

/** What a person's store serves: everything an agent does, and its uploads. */
export const personOperations = {
	...askOperations,
	open,
	update,
	close,
	answerBriefing,
	takeReply,
	markDelivered,
	cancelCall,
	followTask,
	cancelTask,
	createUpload,
	claimUpload,
	completeUpload,
};

/**
 * What the workspace's store serves: its old asks, the registry of its people's stores, and the
 * mark that its erasure has begun.
 */
export const spaceOperations = { ...askOperations, register, people, beginErase };

/** Every operation either store serves, by name. */
export type Operations = typeof personOperations & typeof spaceOperations;

/** An operation by name, as a store serves it. */
export type OperationName = keyof Operations;
