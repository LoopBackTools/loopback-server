// What a frontend reads, as the SDK decodes it: each union a release can grow has an `unknown` member.
export type * from "@loopbacktools/contract/schema";

// What a frontend sends with a reply.
export type { Reply as ReplyBody } from "@loopbacktools/contract";

export type {
	AskRef,
	DiffFile,
	DiffHunk,
	DiffLine,
	HunkRange,
	List,
	Me,
	NoteNode,
	NoteState,
	NoteTree,
	NoteTurn,
	Position,
	Shareable,
} from "@loopbacktools/contract";

export {
	allows,
	anchorProblem,
	askKey,
	CODES,
	cursorOf,
	diffFiles,
	EVENTS_PROTOCOL,
	EVERYONE,
	groupPrincipal,
	isNewer,
	LIMITS,
	mayManageGroups,
	PAGE_SIZE,
	permissionsOf,
	personPrincipal,
	positionOf,
	principalsOf,
	problem,
	readerPrincipals,
	TICKET_PROTOCOL_PREFIX,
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
	LoopbackClient,
	type LoopbackApi,
	type LoopbackConfig,
	make,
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
} from "./inbox.ts";

export {
	createLoopbackClient,
	type InboxStore,
	type LoopbackPromiseClient,
	type Store,
} from "./promise.ts";
