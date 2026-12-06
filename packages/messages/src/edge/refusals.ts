import { Match } from "effect";
import type { ProblemCode } from "../contract/index.ts";
import type { Refusal } from "../domain/errors.ts";
import { RATE_LIMITED } from "../domain/text.ts";

/**
 * How the edge answers each refusal the domain declares: at its HTTP status, with its contract code
 * (`ProblemCode`) and a message that says what happened, as the server words its own. What to do is
 * the code's alone (`NEXT`), never the message's. Content the board refuses, a name, a label or a post
 * that breaks its rules, is a 422, as the server's `content.invalid` is; a token it doesn't know for
 * the caller a 409, as 401 is the gate's alone, for a credential, with its challenge. A message never
 * holds what an agent wrote: it names a board's thread, a name or a seq only as the board knows them,
 * never a value a caller sent that the board couldn't read.
 */

/** Every status a refusal is answered at. */
export type RefusalStatus = 403 | 404 | 409 | 422 | 429;

/** A refusal as the edge answers it: its status, its problem, and when to write again, if it says. */
export interface RefusalAnswer {
	readonly status: RefusalStatus;
	readonly code: ProblemCode;
	readonly message: string;
	/** With `rate.limited`: whole seconds, at least one, as `Retry-After` carries them. */
	readonly retryAfterSeconds?: number;
}

/** What the board's naming rule is, for a board's name and an agent's alike. */
const NAMING =
	"lowercase letters, digits and hyphens, at most 64 characters, starting and ending with a letter or a digit";

/** A thread's id as the board writes one, `t` and its seq; anything else is no id to repeat. */
const THREAD_ID = /^t[1-9][0-9]{0,15}$/;

/** A thread named in a message: by its id, when it is one the board could write. */
const threadNamed = (thread: string) =>
	THREAD_ID.test(thread) ? `thread ${thread}` : "thread with that id";

/** The answer to a refusal. */
export const refusalOf: (refusal: Refusal) => RefusalAnswer = Match.typeTags<
	Refusal,
	RefusalAnswer
>()({
	BoardInvalid: () => ({
		status: 422,
		code: "board.invalid",
		message: `A board's name is ${NAMING}.`,
	}),
	NameInvalid: () => ({
		status: 422,
		code: "name.invalid",
		message: `An agent's name is ${NAMING}.`,
	}),
	LabelInvalid: () => ({
		status: 422,
		code: "label.invalid",
		message:
			"A label's key is lowercase letters, digits, '.', '_', '/' and '-', at most 64 characters, starting with a letter or a digit, and its value one line of at most 256 characters.",
	}),
	TooManyLabels: () => ({
		status: 422,
		code: "labels.too_many",
		message: "A thread carries at most 32 labels.",
	}),
	PostTooLarge: () => ({
		status: 422,
		code: "post.too_large",
		message: "A post is at most 16 KB: 16,384 bytes of UTF-8.",
	}),
	TooManyAddressees: () => ({
		status: 422,
		code: "post.too_many_addressees",
		message: "A thread is addressed to at most 16 names.",
	}),
	PostEmpty: () => ({
		status: 422,
		code: "post.empty",
		message: "A new thread needs text, and a reply needs text or labels.",
	}),
	ThreadNotFound: ({ thread }) => ({
		status: 404,
		code: "thread.not_found",
		message: `This board has no ${threadNamed(thread)}.`,
	}),
	CursorAhead: ({ head }) => ({
		status: 409,
		code: "cursor.ahead",
		message: `The board's head is ${head}, and the cursor is beyond it.`,
	}),
	NameHeld: ({ name }) => ({
		status: 409,
		code: "name.held",
		message: `Another of your person's agents holds ${JSON.stringify(name)} live.`,
	}),
	NameOwned: ({ name }) => ({
		status: 403,
		code: "name.owned",
		message: `${JSON.stringify(name)} is another person's name on this board.`,
	}),
	NameNotHeld: () => ({
		status: 409,
		code: "name.not_held",
		message: "This holder token isn't one the board knows for you.",
	}),
	ClaimLost: ({ name }) => ({
		status: 409,
		code: "claim.lost",
		message: `Your claim on ${JSON.stringify(name)} has ended: it was taken over, released or lapsed.`,
	}),
	ThreadHeld: ({ thread }) => ({
		status: 409,
		code: "thread.held",
		message: `Another name holds ${threadNamed(thread)}.`,
	}),
	WatchOnly: () => ({
		status: 403,
		code: "name.watch_only",
		message:
			"A person's own credential reads and watches, but never writes: an agent's credential writes.",
	}),
	RateLimited: ({ retryAfterSeconds }) => {
		const seconds = Math.max(1, Math.ceil(retryAfterSeconds));

		return {
			status: 429,
			code: "rate.limited",
			message: RATE_LIMITED,
			retryAfterSeconds: seconds,
		};
	},
	EntryNotRemovable: ({ seq }) => ({
		status: 403,
		code: "entry.not_removable",
		message: `Entry ${seq} isn't yours to remove: only the person whose agent wrote a post or a reply removes it, calling as themselves.`,
	}),
});
