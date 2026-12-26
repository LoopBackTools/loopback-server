import { Schema } from "effect";
import { Pause } from "./pause.ts";

/**
 * No ask with this id in the space, as far as the caller is shown: `heldBack` says it is kept, and
 * that they may see it, but that it holds something from a later release than this code reads, as
 * after a deployment is taken back to an earlier one, with when it was opened and last changed.
 * Whoever may not see it is told nothing of it.
 */
export class AskNotFound extends Schema.TaggedError<AskNotFound>()("AskNotFound", {
	askId: Schema.String,
	heldBack: Schema.optionalKey(
		Schema.Struct({ createdAt: Schema.String, updatedAt: Schema.String }),
	),
}) {}

/** When an ask that is kept and can't be shown (`AskNotFound.heldBack`) was opened and last changed. */
export type HeldBack = NonNullable<AskNotFound["heldBack"]>;

/**
 * What an ask that is kept and can't be shown is refused with, in place of `not_found`, by whatever
 * reads it or moves it, changing nothing. The contract's next revision declares it, and this one's was
 * frozen without it: whoever reads a refusal takes a code they don't know as one they can't name.
 */
export const ASK_UNAVAILABLE = "ask.unavailable";

/**
 * The ask has already been closed: by the person's reply, or by the agent's close. Its kind, and who
 * closed it, say what a move refused on it is told: news on an update the person read goes in a new
 * update.
 */
export class AskClosed extends Schema.TaggedError<AskClosed>()("AskClosed", {
	askId: Schema.String,
	kind: Schema.String,
	closedBy: Schema.Literals(["human", "agent"]),
}) {}

/** The ask is still open, so the person can't archive it: only a closed ask can be. */
export class AskOpen extends Schema.TaggedError<AskOpen>()("AskOpen", {
	askId: Schema.String,
}) {}

/** A snooze until a time that isn't in the future. */
export class SnoozeInvalid extends Schema.TaggedError<SnoozeInvalid>()("SnoozeInvalid", {
	reason: Schema.String,
}) {}

/**
 * The ask moved after a hook's call read it and before it wrote its round: the person replied, or
 * the agent made a move, so a round decided on what the call read would be written over what it
 * didn't see. Nothing was written; the call rejoins the ask as it stands.
 */
export class AskMoved extends Schema.TaggedError<AskMoved>()("AskMoved", {
	askId: Schema.String,
}) {}

/** The move belongs to the other party: a reply while the agent owes an answer, or the reverse. */
export class NotYourTurn extends Schema.TaggedError<NotYourTurn>()("NotYourTurn", {
	askId: Schema.String,
	turn: Schema.Literals(["human", "agent"]),
}) {}

/**
 * A reply to a version of the ask other than the one it is at: what it showed changed while the
 * person answered, so the answer is never applied to what they didn't see.
 */
export class AskChanged extends Schema.TaggedError<AskChanged>()("AskChanged", {
	askId: Schema.String,
	version: Schema.Number,
}) {}

/** A reply that does not fit the ask it answers. */
export class ReplyInvalid extends Schema.TaggedError<ReplyInvalid>()("ReplyInvalid", {
	reason: Schema.String,
}) {}

/**
 * A reply larger than an ask may be (`MAX_ASK_BYTES`), its words, notes and answers together, as
 * JSON: too large to keep, and to hand on as a change. Nothing was written.
 */
export class ReplyTooLarge extends Schema.TaggedError<ReplyTooLarge>()("ReplyTooLarge", {
	reason: Schema.String,
}) {}

/**
 * Someone the ask is shared with tried what its audience doesn't let them: a final answer when the
 * asker didn't let them decide, a question back on an ask a hook opened, which is shared only to be
 * seen, or a dismissal or a share, which are the asker's alone. `action` is the permission it needed
 * (`Permissions`). Nothing was written.
 */
export class AskDenied extends Schema.TaggedError<AskDenied>()("AskDenied", {
	askId: Schema.String,
	action: Schema.Literals(["askBack", "decide", "dismiss", "share"]),
}) {}

/**
 * Setting a group's members would put these people in more groups than a person may be in
 * (`MAX_GROUPS_PER_PERSON`), so it set no one. Each group a person is in is one more statement on
 * every page of the workspace's asks they read.
 */
export class TooManyGroups extends Schema.TaggedError<TooManyGroups>()("TooManyGroups", {
	people: Schema.Array(Schema.String),
}) {}

/**
 * Making a group in a workspace that holds as many as it may (`MAX_GROUPS_PER_WORKSPACE`), so it
 * made none. Every group is listed whole, with the people in it, in one answer.
 */
export class WorkspaceGroupsFull extends Schema.TaggedError<WorkspaceGroupsFull>()(
	"WorkspaceGroupsFull",
	{},
) {}

/**
 * An audience that would let others decide an ask a hook opened, a permission prompt or a plan's
 * review: only the person decides what their own agent runs and how it works next, so it is
 * set nowhere. Sharing one for others to see is allowed, and that is all they may do with it
 * (`permissionsOf`).
 */
export class HookUndecidable extends Schema.TaggedError<HookUndecidable>()("HookUndecidable", {
	askId: Schema.String,
}) {}

/**
 * An audience that would change who may give an ask a final answer, set by a caller whose sign-in
 * is no longer recent enough for a change of who holds authority (`Caller.freshUntil`): nothing was
 * written, and they must sign in again.
 */
export class SignInStale extends Schema.TaggedError<SignInStale>()("SignInStale", {
	askId: Schema.String,
}) {}

/**
 * A call that may only continue (`OpenMode` `"continue"`) would have opened a new ask, so it opened
 * nothing and wrote nothing.
 */
export class NotOpened extends Schema.TaggedError<NotOpened>()("NotOpened", {}) {}

/** Review content that refers to something the space does not hold. */
export class ContentInvalid extends Schema.TaggedError<ContentInvalid>()("ContentInvalid", {
	reason: Schema.String,
}) {}

/**
 * The workspace is being erased, or the person a write is for or from is being removed from it: its
 * store registers no one new, and writes nothing more for them, until it is done, so no person's
 * store can join the registry the erasure is working through, nor come back while their removal is.
 *
 * Whoever hears it takes it for gone, and it is said while an erasure runs that may yet fail. So every
 * erasure, and every removal, has to be one that is run again until it is through.
 */
export class SpaceErasing extends Schema.TaggedError<SpaceErasing>()("SpaceErasing", {}) {}

/**
 * A person's removal that came late to a store: its number is not above that of their last removal
 * there, and no removal of that number is under way. It took nothing, or nothing more. `standing` is
 * the highest number the store holds of anyone's removal, for one that is to begin to go above.
 */
export class RemovalLate extends Schema.TaggedError<RemovalLate>()("RemovalLate", {
	standing: Schema.Int,
}) {}

/**
 * What a person is told when their own call is refused as `SpaceErasing`, with 401: their store can
 * no longer be reached, as their removal, or the workspace's erasure, is under way.
 */
export const ERASING_MESSAGE = "You are being removed from this workspace, or it is erased.";

/**
 * The person's asks are paused by their host (`Pause`): the call moved on one, theirs or an agent's,
 * and wrote nothing.
 */
export class SpacePaused extends Schema.TaggedError<SpacePaused>()("SpacePaused", {
	/** Why, and until when: `null` for anyone but the asks' own person, who hears only that they are. */
	pause: Schema.NullOr(Pause),
}) {}

/** No event ticket matches: it was never issued, has been used, or has expired. */
export class TicketInvalid extends Schema.TaggedError<TicketInvalid>()("TicketInvalid", {}) {}

/** No upload, or upload ticket, matches. */
export class UploadNotFound extends Schema.TaggedError<UploadNotFound>()("UploadNotFound", {}) {}

/** The upload ticket has expired or was already used. */
export class UploadExpired extends Schema.TaggedError<UploadExpired>()("UploadExpired", {}) {}

/** The upload's body ended before, or ran past, the length it declared. */
export class UploadIncomplete extends Schema.TaggedError<UploadIncomplete>()(
	"UploadIncomplete",
	{},
) {}

/** A part of the upload's body, or its end, took longer to arrive than it may. */
export class UploadTooSlow extends Schema.TaggedError<UploadTooSlow>()("UploadTooSlow", {}) {}

/** The upload's content type is not the one its ticket was issued for. */
export class UploadRejected extends Schema.TaggedError<UploadRejected>()("UploadRejected", {
	reason: Schema.String,
}) {}
