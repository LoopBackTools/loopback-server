// What a frontend reads, as the SDK decodes it: each union a release can grow has an `unknown` member.
export type * from "@loopbacktools/contract/schema";

// What a frontend sends with a reply.
export type { Reply as ReplyBody } from "@loopbacktools/contract";

export type {
	AgentSignIn,
	AskRef,
	ConnectCommands,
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
	Searchable,
	SearchWords,
	Shareable,
	ToolCallParts,
	Versions,
} from "@loopbacktools/contract";

export {
	ALLOW,
	allows,
	allowsCall,
	anchorProblem,
	answersProblem,
	askKey,
	CODES,
	connectCommands,
	connectPath,
	contentAt,
	cursorOf,
	DENY,
	diffFiles,
	EDGE_ROUTES,
	EVENTS_PROTOCOL,
	EVERYONE,
	groupPrincipal,
	INBOX_ROUTES,
	inboxPath,
	isNewer,
	LIMITS,
	listNotes,
	mayManageGroups,
	PAGE_SIZE,
	permissionsOf,
	personPrincipal,
	plainLines,
	PLUGIN_MARKETPLACE,
	positionOf,
	principalsOf,
	problem,
	readerPrincipals,
	refOfKey,
	searchLines,
	searchWords,
	splitWords,
	TICKET_PROTOCOL_PREFIX,
	findNote,
	foldNotes,
	hasWords,
	plainText,
	questionKey,
	regionAt,
	toolCallParts,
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
	type FeedEvent,
	type InboxEvent,
	type InboxState,
	initialInbox,
	isSnoozed,
	mergeInboxes,
	needsYou,
	type PagedAsks,
} from "./inbox.ts";

export {
	createLoopbackClient,
	type InboxStore,
	type LoopbackPromiseClient,
	type Store,
} from "./promise.ts";
