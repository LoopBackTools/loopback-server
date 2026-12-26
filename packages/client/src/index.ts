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

export {
	MAX_EDIT_INSERT_BYTES,
	MAX_FRAME_BYTES,
	MAX_WORDS,
	PALETTE_SIZE,
} from "@loopbacktools/contract/room";

// What a diagram's text gives a front end, as the core measures and tells it.
export type {
	DiagramEdits,
	DiagramHunk,
	DiagramPosition,
	DiagramPositionsLines,
	LineHunk,
	MermaidFence,
} from "@loopbacktools/contract";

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
	bytesOf,
	CODES,
	connectCommands,
	connectPath,
	contentAt,
	cursorOf,
	DENY,
	diagramEdits,
	diagramPositions,
	diagramPositionsLines,
	diagramText,
	diffFiles,
	EDGE_ROUTES,
	EVENTS_PROTOCOL,
	EVERYONE,
	findNote,
	foldNotes,
	foldWord,
	groupPrincipal,
	hasWords,
	headProblem,
	INBOX_ROUTES,
	inboxPath,
	isDiagramPositionLine,
	isDiagramSidesLine,
	isHeadField,
	isNewer,
	isNotice,
	isSnoozed,
	LIMITS,
	lineDiff,
	listNotes,
	MAX_ASK_BYTES,
	mayManageGroups,
	mermaidFences,
	needsMe,
	notedBy,
	PAGE_SIZE,
	permissionsOf,
	personPrincipal,
	PICTURE_LIMIT_WORDS,
	PICTURE_TYPE_NAMES,
	PICTURE_TYPES,
	plainLines,
	plainText,
	PLUGIN_MARKETPLACE,
	PLUGIN_MCP_URL,
	PLUGIN_SERVER,
	positionOf,
	principalsOf,
	problem,
	promptAt,
	questionKey,
	readerPrincipals,
	refOfKey,
	regionAt,
	saidAt,
	searchLines,
	searchWords,
	splitWords,
	TICKET_PROTOCOL_PREFIX,
	toolCallParts,
	turnProblem,
	UNSHARED,
	verdictProblem,
	wakesAt,
	withoutPositions,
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
	mergeInboxes,
	pausedUntil,
	type PagedAsks,
} from "./inbox.ts";

export {
	createLoopbackClient,
	type InboxStore,
	type LoopbackPromiseClient,
	type Store,
} from "./promise.ts";
