// What a frontend reads, as the SDK decodes it: each union a release can grow has an `unknown` member.
export type * from "@loopbacktools/contract/schema";

// What a frontend sends with a reply.
export type { Reply as ReplyBody } from "@loopbacktools/contract";

export type {
	AskRef,
	Me,
	NoteNode,
	NoteState,
	NoteTree,
	NoteTurn,
	Permissions,
	Position,
	Shareable,
} from "@loopbacktools/contract";

export {
	allows,
	anchorProblem,
	askKey,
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
	findNote,
	foldNotes,
	hasWords,
	plainText,
	questionKey,
	regionAt,
	UNSHARED,
	verdictProblem,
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
