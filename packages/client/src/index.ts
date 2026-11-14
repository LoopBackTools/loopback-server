// What a frontend reads, as the SDK decodes it: each union a release can grow has an `unknown` member.
export type * from "@loopbacktools/contract/schema";
// What a frontend sends with a reply.
export type { Reply as ReplyBody } from "@loopbacktools/contract";
export type { BriefingTree, PointNode, PointState, PointTurn } from "@loopbacktools/contract";
export {
	answerEntries,
	answersProblem,
	findPoint,
	foldBriefing,
	hasWords,
	MAX_POINT_DEPTH,
	MAX_TOP_POINTS,
	numberBriefing,
	respondedProblem,
} from "@loopbacktools/contract";
export {
	ApiError,
	EVENTS_PROTOCOL,
	LoopbackClient,
	type LoopbackApi,
	type LoopbackConfig,
	make,
	TICKET_PROTOCOL_PREFIX,
	type Update,
} from "./client.ts";
export {
	applyEvent,
	awaitingHuman,
	type InboxEvent,
	type InboxState,
	initialInbox,
	RECENT_LIMIT,
} from "./inbox.ts";
export {
	createLoopbackClient,
	type InboxStore,
	type LoopbackPromiseClient,
	type Store,
} from "./promise.ts";
