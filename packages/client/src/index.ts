// What a frontend reads, as the SDK decodes it: each union a release can grow has an `unknown` member.
export type * from "@loopbacktools/contract/schema";
// What a frontend sends with a reply.
export type { Reply as ReplyBody } from "@loopbacktools/contract";
export type {
	BriefingTree,
	Me,
	Permissions,
	PointNode,
	PointState,
	PointTurn,
	Position,
	Shareable,
} from "@loopbacktools/contract";
export {
	allows,
	answerEntries,
	cursorOf,
	EVERYONE,
	groupPrincipal,
	isNewer,
	mayManageGroups,
	permissionsOf,
	personPrincipal,
	positionOf,
	principalsOf,
	readerPrincipals,
	answersProblem,
	findPoint,
	foldBriefing,
	hasWords,
	MAX_POINT_DEPTH,
	MAX_TOP_POINTS,
	numberBriefing,
	questionKey,
	respondedProblem,
	UNSHARED,
} from "@loopbacktools/contract";
export {
	ApiError,
	type AudienceApi,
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
	type FeedEvent,
	type InboxEvent,
	type InboxState,
	initialInbox,
	mergeInboxes,
	type PagedAsks,
	RECENT_LIMIT,
} from "./inbox.ts";
export {
	createLoopbackClient,
	type InboxStore,
	type LoopbackPromiseClient,
	type Store,
} from "./promise.ts";
