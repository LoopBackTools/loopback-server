import {
	ActionInput,
	Actor,
	Ask,
	Audience,
	GroupInput,
	GroupMembers,
	PermissionDeniedInput,
	PermissionInput,
	PlanReviewInput,
	QuestionInput,
	Reply,
	ReviewInput,
	SessionProjectInput,
	SettingsChange,
	TerminalAnsweredInput,
	UpdateAskInput,
	UpdateInput,
	UploadType,
} from "@loopbacktools/contract/schema";
import { Effect, Result, Schema } from "effect";
import { Pause, PersonPause } from "../domain/pause.ts";
import { PEER_NAME_MAX } from "../domain/room.ts";
import { Outdated } from "../../restart.ts";
import { read } from "./read.ts";
import type { Operations } from "./tables.ts";

/**
 * What each store operation takes, as the store decodes it before running anything: the contract's
 * messages with the schemas generated from it, and the ids and numbers beside them. Nothing a call
 * passes is run unread. See docs/versioned-messages.md.
 */

const Id = Schema.String;
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** How many of a kind of frame a second, as a room relays them: a positive, finite number. */
const Hz = Schema.Finite.check(Schema.isGreaterThan(0));

/**
 * When the socket a pass opens ends (`SocketEnd`), in ms since the epoch, or null for never. Left out
 * by a core or an edge still to be updated (`socketEnd`).
 */
const Until = Schema.optional(Schema.NullOr(Schema.Finite));

/** The name someone goes by in a room: what fits whom it admits into a socket's attachment. */
const PeerName = Schema.String.check(Schema.isMaxCodePoints(PEER_NAME_MAX));

/** A group's name, within the contract's limits. */
const GroupName = GroupInput.fields.name;

/**
 * How many times each person has left the workspace, by their id: what a share naming them is
 * stamped with (`AskRecord.audienceEpochs`).
 */
const Epochs = Schema.Record(Id, Count);

/**
 * An ask as a person's store relays it to the workspace's store (`RelayedAsk`), with the number of
 * the read it was sent from, which a store on a build before it sends none of: its heads don't
 * decode, and are refused as `Outdated` (`readArguments`) until that store's newer code sends them.
 */
const RelayedAsk = Schema.Struct({
	head: Schema.Struct({
		id: Id,
		owner: Id,
		audience: Audience,
		epochs: Schema.optionalKey(Epochs),
		hook: Schema.Boolean,
		unheard: Schema.Boolean,
		createdAt: Schema.String,
		closedAt: Schema.NullOr(Schema.String),
		version: Count,
	}),
	ask: Schema.NullOr(Ask),
	dropped: Schema.Array(Schema.String),
	turns: Schema.optionalKey(Schema.Literal(false)),
});

/** A sharee's mark on another person's ask (`Mark`). */
const Mark = Schema.Union([
	Schema.Struct({ snooze: Schema.String }),
	Schema.Literals(["wake", "archive", "unarchive"]),
]);

const opening = <const Kind extends string, Input extends Schema.Top>(kind: Kind, input: Input) =>
	Schema.Struct({
		kind: Schema.Literal(kind),
		input,
		client: Schema.optionalKey(Schema.String),
		actor: Actor,
		// A call that names no mode opens: only one that may only rejoin an ask, as a hook's while
		// new asks are refused, names `continue`.
		mode: Schema.optionalKey(Schema.Literals(["open", "continue"])),
		asTask: Schema.optionalKey(Schema.Boolean),
	});

const OpenRequest = Schema.Union([
	opening("question", QuestionInput),
	opening("review", ReviewInput),
	opening("action", ActionInput),
	opening("update", UpdateInput),
]);

/** What a hook asks, as `HookRequest` has it. */
const hooking = <Input extends Schema.Top>(input: Input) =>
	Schema.Struct({
		input,
		client: Schema.optionalKey(Schema.String),
		actor: Actor,
		mode: Schema.optionalKey(Schema.Literals(["open", "continue"])),
	});

/** What a search looks for, as `SearchRequest` has it. */
const SearchRequest = Schema.Struct({
	query: Schema.optional(Schema.String),
	project: Schema.optional(Schema.String),
	open: Schema.optional(Schema.Boolean),
	limit: Count,
	before: Schema.optional(Schema.String),
	forAgents: Schema.optional(Schema.Boolean),
});

const taking = {
	open: Schema.Tuple([OpenRequest]),
	plan: Schema.Tuple([hooking(PlanReviewInput)]),
	permission: Schema.Tuple([hooking(PermissionInput)]),
	// A call its edge named, as an MCP call is, takes the decision as it, as `markDelivered` does.
	// One that named its prompt takes it as that prompt's.
	decision: Schema.Tuple([Id, Count, Schema.optional(Id), Schema.optional(Id)]),
	hookOf: Schema.Tuple([Id]),
	// A review, and the version its read read it at.
	workingOf: Schema.Tuple([Id, Count]),
	pausedOn: Schema.Tuple([Id]),
	pausedNow: Schema.Tuple([]),
	setPause: Schema.Tuple([Schema.NullOr(Pause), Count]),
	denied: Schema.Tuple([hooking(PermissionDeniedInput)]),
	terminal: Schema.Tuple([Schema.Struct({ input: TerminalAnsweredInput, actor: Actor })]),
	// The box a held permission call put in its client's terminal: raised (its id, its ask, whose call),
	// read by that call, and answered there (its id, who answered, allow or deny).
	elicit: Schema.Tuple([Id, Id, Id]),
	elicited: Schema.Tuple([Id]),
	elicitationAnswered: Schema.Tuple([
		Id,
		Id,
		Schema.Literals(["allow", "deny", "cancel", "withdrawn", "unanswered"]),
	]),
	sessionProject: Schema.Tuple([Schema.Struct({ input: SessionProjectInput, actor: Actor })]),
	// The person's own settings, read and changed.
	settings: Schema.Tuple([]),
	changeSettings: Schema.Tuple([SettingsChange]),
	update: Schema.Tuple([UpdateAskInput]),
	close: Schema.Tuple([Id, Schema.String]),
	takeReply: Schema.Tuple([Id, Count]),
	// A call its edge named, as an MCP call is, names it, so its cancel can take the reply back; one
	// over HTTP names none.
	// One that named its prompt takes it as that prompt's.
	markDelivered: Schema.Tuple([Id, Count, Schema.optional(Id), Schema.optional(Id)]),
	cancelCall: Schema.Tuple([Id]),
	// A call that names no poll intervals follows the task at the store's own (`POLL_INTERVALS`).
	followTask: Schema.Tuple([
		Id,
		Count,
		Schema.optional(Schema.Tuple([Count, Count, Count])),
		Schema.optional(Schema.Boolean),
	]),
	cancelTask: Schema.Tuple([Id, Count]),
	cancelledOf: Schema.Tuple([Id, Count]),
	reply: Schema.Tuple([Id, Reply, Actor]),
	// A read that names no reader, as an agent's or another store's is, reads as no one in
	// particular, with no one's marks.
	get: Schema.Tuple([Id, Schema.optional(Id)]),
	page: Schema.Tuple([
		Schema.Literals(["open", "recent"]),
		Schema.NullOr(Schema.Struct({ at: Schema.Int, id: Schema.String })),
		Count,
		Schema.optional(Id),
	]),
	wholePage: Schema.Tuple([
		Schema.Literals(["open", "recent"]),
		Schema.NullOr(Schema.Struct({ at: Schema.Int, id: Schema.String })),
		Count,
		Schema.optional(Id),
	]),
	search: Schema.Tuple([SearchRequest, Schema.optional(Id)]),
	snooze: Schema.Tuple([Id, Id, Schema.String]),
	wake: Schema.Tuple([Id, Id]),
	archive: Schema.Tuple([Id, Id]),
	unarchive: Schema.Tuple([Id, Id]),
	createUpload: Schema.Tuple([UploadType]),
	claimUpload: Schema.Tuple([Schema.String, Schema.String]),
	completeUpload: Schema.Tuple([Id, Count]),
	findUpload: Schema.Tuple([Id]),
	issueTicket: Schema.Tuple([Id, Until]),
	register: Schema.Tuple([Id]),
	setPauses: Schema.Tuple([Schema.Array(PersonPause), Count]),
	people: Schema.Tuple([]),
	groupsOf: Schema.Tuple([Id]),
	holds: Schema.Tuple([Id]),
	ready: Schema.Tuple([]),
	edgeBuild: Schema.Tuple([Schema.String]),
	beginErase: Schema.Tuple([]),
	removalOf: Schema.Tuple([Id]),
	beginRemoval: Schema.Tuple([Id, Count]),
	endRemoval: Schema.Tuple([Id, Count]),
	sharingWith: Schema.Tuple([Schema.Array(Id)]),
	listGroups: Schema.Tuple([]),
	createGroup: Schema.Tuple([GroupName]),
	renameGroup: Schema.Tuple([Id, GroupName]),
	removeGroup: Schema.Tuple([Id]),
	setMembers: Schema.Tuple([Id, GroupMembers.fields.members]),
	unknownGroups: Schema.Tuple([Schema.Array(Id)]),
	// A core on a build before stamps names no counts: everyone the share names anew is stamped 0.
	setAudience: Schema.Tuple([Id, Audience, Actor, Schema.Boolean, Schema.optional(Epochs)]),
	removeSharee: Schema.Tuple([Id, Schema.Array(Id), Count]),
	findMany: Schema.Tuple([Schema.Array(Id)]),
	applyShares: Schema.Tuple([Id, Schema.Array(RelayedAsk)]),
	readTheirs: Schema.Tuple([Id, Id]),
	replyTheirs: Schema.Tuple([Id, Id, Reply, Actor]),
	fileTheirs: Schema.Tuple([Id, Id]),
	markShared: Schema.Tuple([Id, Id, Mark]),
	// A thread's room, the name its reader goes by there, the rate their presence is held to, and when
	// their socket ends.
	roomTicket: Schema.Tuple([Id, PeerName, Hz, Until]),
	roomTicketTheirs: Schema.Tuple([Id, Id, PeerName, Hz, Until]),
	readerStands: Schema.Tuple([]),
	leaveRooms: Schema.Tuple([Schema.Array(Id), Schema.Array(Id)]),
	// Erasing the whole workspace names no removal.
	finishRooms: Schema.Tuple([Schema.optional(Count)]),
};

/** Each operation whose schema refuses something the operation itself accepts. */
type Narrower = {
	readonly [K in keyof Operations]: Parameters<Operations[K]> extends (typeof taking)[K]["Type"]
		? never
		: K;
}[keyof Operations];

/** The compiler's check that every operation has a schema, and that none refuses what it accepts. */
const everyOperationRead: [Narrower] extends [never] ? true : Narrower = true;

void everyOperationRead;

/**
 * A call's arguments, decoded for its operation. Arguments that don't decode, or that hold something
 * from a newer revision, are a fault in the caller: the operation never runs on them, and nothing is
 * kept. A caller on a newer revision is refused as `Outdated` before this. One on older code than
 * the store's own (`older`, `isOlder`) whose arguments don't decode is refused as `Outdated` too:
 * they are what that code wrote and this code no longer reads, as a relayed head without its
 * `version`, and the call made again from its newer code reads.
 */
export const readArguments = <K extends keyof Operations>(
	method: K,
	args: ReadonlyArray<unknown>,
	older: boolean,
): Effect.Effect<Parameters<Operations[K]>, Outdated> => {
	const schema: Schema.Codec<unknown, unknown> = taking[method];

	return Result.match(read(schema, args), {
		onSuccess: (decoded) =>
			// SAFETY: the arguments are decoded by the operation's own schema, which takes everything
			// the operation does (`everyOperationRead`), and `read` refused anything from a newer
			// revision, which the operation's own types leave out.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a schema's type holds the newer revisions' unknown members and readonly arrays, where the operations take the contract's published types; no check narrows readonly to mutable
			Effect.succeed(decoded as Parameters<Operations[K]>),
		onFailure: (why) =>
			older
				? Effect.fail(new Outdated())
				: Effect.die(new Error(`Store.${method} can't read its arguments: ${why}`)),
	});
};
