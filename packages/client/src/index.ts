// What a frontend reads, as the SDK decodes it: each union a release can grow has an `unknown` member.
export type * from "@loopbacktools/contract/schema";

// What a frontend sends with a reply.
export type { Reply as ReplyBody } from "@loopbacktools/contract";

// What a thread's room sends and hears, as the client decodes and sends it (`LoopbackApi.room`).
export type {
	Admitted,
	Change,
	ClientFrame,
	Edited,
	EditIn,
	Hello,
	Peer,
	Peers,
	PointerIn,
	PointerOut,
	Refused,
	SelectIn,
	SelectOut,
	ServerFrame,
	SourceAt,
	SourceOut,
	Target,
} from "@loopbacktools/contract/room";

export type {
	AgentSignIn,
	AskRef,
	ConnectCommands,
	DiffFile,
	DiffHunk,
	DiffLine,
	HeadField,
	HunkRange,
	List,
	Me,
	Notable,
	Noted,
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
	agentWords,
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
	headProblem,
	INBOX_ROUTES,
	inboxPath,
	isHeadField,
	isNewer,
	LIMITS,
	listNotes,
	mayManageGroups,
	notedBy,
	PAGE_SIZE,
	permissionsOf,
	personPrincipal,
	plainLines,
	PLUGIN_MARKETPLACE,
	PLUGIN_MCP_URL,
	PLUGIN_SERVER,
	positionOf,
	principalsOf,
	problem,
	promptAt,
	readerPrincipals,
	saidAt,
	refOfKey,
	searchLines,
	searchWords,
	splitWords,
	TICKET_PROTOCOL_PREFIX,
	findNote,
	foldNotes,
	foldWord,
	hasWords,
	plainText,
	questionKey,
	regionAt,
	toolCallParts,
	turnProblem,
	UNSHARED,
	verdictProblem,
} from "@loopbacktools/contract";

export { ApiError } from "./errors.ts";

export {
	LoopbackClient,
	type LoopbackApi,
	type LoopbackConfig,
	make,
	type Update,
} from "./client.ts";

export { type RoomConnection, type RoomOptions, type RoomState } from "./room.ts";

export {
	applyEvent,
	type FeedEvent,
	type InboxEvent,
	type InboxState,
	initialInbox,
	isSnoozed,
	mergeInboxes,
	needsYou,
	pausedUntil,
	type PagedAsks,
} from "./inbox.ts";

export {
	createLoopbackClient,
	type InboxStore,
	type LoopbackPromiseClient,
	type Store,
} from "./promise.ts";
