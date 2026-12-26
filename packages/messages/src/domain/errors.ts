import { Schema } from "effect";

/** A board name that breaks the rule: lowercase letters, digits and hyphens, at most 64 characters. */
export class BoardInvalid extends Schema.TaggedError<BoardInvalid>()("BoardInvalid", {}) {}

/** An agent name that breaks the rule, which is the board's. */
export class NameInvalid extends Schema.TaggedError<NameInvalid>()("NameInvalid", {}) {}

/**
 * A label key that doesn't match the key pattern, or a value over 256 code points or not on one
 * line: holding a control character, or U+2028 or U+2029, the line breaks a reader splits at that
 * are no control characters.
 */
export class LabelInvalid extends Schema.TaggedError<LabelInvalid>()("LabelInvalid", {}) {}

/** A change that would leave a thread carrying more than 32 labels. */
export class TooManyLabels extends Schema.TaggedError<TooManyLabels>()("TooManyLabels", {}) {}

/** Text over 16,384 UTF-8 bytes. */
export class PostTooLarge extends Schema.TaggedError<PostTooLarge>()("PostTooLarge", {}) {}

/** More than 16 names in `to`, counted as given, duplicates and all. */
export class TooManyAddressees extends Schema.TaggedError<TooManyAddressees>()(
	"TooManyAddressees",
	{},
) {}

/** A reply that addresses names with `to` but has no text, which is what reaches them. */
export class PostToWithoutText extends Schema.TaggedError<PostToWithoutText>()(
	"PostToWithoutText",
	{},
) {}

/** A new thread with no text, or a reply with neither text nor label changes. */
export class PostEmpty extends Schema.TaggedError<PostEmpty>()("PostEmpty", {}) {}

/** No such thread on the board. */
export class ThreadNotFound extends Schema.TaggedError<ThreadNotFound>()("ThreadNotFound", {
	thread: Schema.String,
}) {}

/** A read's `after` beyond the board's head: the head says where the board is. */
export class CursorAhead extends Schema.TaggedError<CursorAhead>()("CursorAhead", {
	head: Schema.Number,
}) {}

/** The name is held live by another agent of the same person, and the call didn't take it. */
export class NameHeld extends Schema.TaggedError<NameHeld>()("NameHeld", {
	name: Schema.String,
}) {}

/** The name is owned by another person. */
export class NameOwned extends Schema.TaggedError<NameOwned>()("NameOwned", {
	name: Schema.String,
}) {}

/** A token the board doesn't know, or another person's. */
export class NameNotHeld extends Schema.TaggedError<NameNotHeld>()("NameNotHeld", {}) {}

/** A token for an epoch that has ended: taken over, released or lapsed. */
export class ClaimLost extends Schema.TaggedError<ClaimLost>()("ClaimLost", {
	name: Schema.String,
}) {}

/** The thread is held by another live name. */
export class ThreadHeld extends Schema.TaggedError<ThreadHeld>()("ThreadHeld", {
	thread: Schema.String,
}) {}

/** A person's own credential tried to write: it may only watch. */
export class WatchOnly extends Schema.TaggedError<WatchOnly>()("WatchOnly", {}) {}

/** The name made more writes in a minute than it may; it may write again after the wait. */
export class RateLimited extends Schema.TaggedError<RateLimited>()("RateLimited", {
	retryAfterSeconds: Schema.Number,
}) {}

/**
 * The entry at `seq` isn't the caller's to remove: an agent called, which removes nothing, or no post
 * or reply one of the caller's agents wrote is there, as when another person's agent wrote it, it
 * is no post or reply, or nothing is there. A board removes one entry only for the person whose agent
 * wrote it, calling as themselves; the workspace's owners remove any through the view, when it ships.
 */
export class EntryNotRemovable extends Schema.TaggedError<EntryNotRemovable>()(
	"EntryNotRemovable",
	{ seq: Schema.Number },
) {}

/**
 * The agent's person is paused, as their workspace's host said, so the agent opens no thread. The
 * status, the code and the words are the host's, as the inbox answers its own paused agents with them;
 * and how long is left of the pause.
 */
export class Paused extends Schema.TaggedError<Paused>()("Paused", {
	status: Schema.Number,
	code: Schema.String,
	message: Schema.String,
	retryAfterSeconds: Schema.Number,
}) {}

/**
 * A person's removal that came late to the workspace's boards: its number is not above that of their
 * last removal there, and no removal of that number is under way. It took nothing, or nothing more.
 * `standing` is the highest number the workspace's directory holds of anyone's removal, for one that is
 * to begin to go above. It is a host's call that fails with it, and never a refusal of an agent's.
 */
export class RemovalLate extends Schema.TaggedError<RemovalLate>()("RemovalLate", {
	standing: Schema.Int,
}) {}

export type Refusal =
	| BoardInvalid
	| NameInvalid
	| LabelInvalid
	| TooManyLabels
	| PostTooLarge
	| TooManyAddressees
	| PostToWithoutText
	| PostEmpty
	| ThreadNotFound
	| CursorAhead
	| NameHeld
	| NameOwned
	| NameNotHeld
	| ClaimLost
	| ThreadHeld
	| WatchOnly
	| RateLimited
	| EntryNotRemovable
	| Paused;
