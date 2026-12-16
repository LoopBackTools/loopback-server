import { Match, Predicate } from "effect";
import type { ProblemCode } from "../contract/index.ts";
import type { Paused, Refusal } from "./errors.ts";
import { RATE_LIMITED } from "./text.ts";

/**
 * How each refusal the domain declares is answered: at its HTTP status, with its contract code
 * (`ProblemCode`) and a message that says what happened, as the server words its own. The core
 * answers a call it refuses so (`Refusal` in src/rpc/types.ts), and the edge one it refuses itself, before
 * the core, as a person's own credential's call for a name (`WatchOnly`). What to do is
 * the code's alone (`NEXT`), never the message's. Content the board refuses, a name, a label or a post
 * that breaks its rules, is a 422, as the server's `content.invalid` is; a token it doesn't know for
 * the caller a 409, as 401 is the gate's alone, for a credential, with its challenge. A message never
 * holds what an agent wrote: it names a board's thread, a name or a seq only as the board knows them,
 * never a value a caller sent that the board couldn't read.
 */

/** Every status a refusal is answered at. */
export type RefusalStatus = 403 | 404 | 409 | 422 | 429;

/** A refusal the domain words itself: every one but a pause, whose words are the host's. */
type Worded = Exclude<Refusal, Paused>;

/**
 * A refusal's problem, as the contract's `Problem` carries it: its code, one the contract declares,
 * what happened, and at 429, when to write again, in whole
 * seconds, at least one, as `Retry-After` carries them.
 */
export interface RefusalProblem {
	readonly code: ProblemCode;
	readonly message: string;
	readonly retryAfterSeconds?: number;
}

/** A refusal as it is answered: its status, and its problem. */
export interface RefusalAnswer {
	readonly status: RefusalStatus;
	readonly body: RefusalProblem;
}

/**
 * A paused person's agent refused a new thread (`Paused`): the host's own code and words, which the
 * contract's `Problem` takes as a deployment's, at 429 with how long is left, and otherwise at 403.
 * `paused`, beside the problem, tells it from every refusal whose code the contract declares.
 */
export interface PauseAnswer {
	readonly status: 403 | 429;
	readonly body: Omit<RefusalProblem, "code"> & { readonly code: string };
	readonly paused: true;
}

/** A refusal's status and its problem's fields, as each is written below. */
interface Refused extends RefusalProblem {
	readonly status: RefusalStatus;
}

/** What the board's naming rule is, for a board's name and an agent's alike. */
const NAMING =
	"lowercase letters, digits and hyphens, at most 64 characters, starting and ending with a letter or a digit";

/** A thread's id as the board writes one, `t` and its seq; anything else is no id to repeat. */
const THREAD_ID = /^t[1-9][0-9]{0,15}$/;

/** A thread named in a message: by its id, when it is one the board could write. */
const threadNamed = (thread: string) =>
	THREAD_ID.test(thread) ? `thread ${thread}` : "thread with that id";

/** Seconds to wait as `Retry-After` carries them: whole, and at least one. */
const wholeSeconds = (seconds: number) => Math.max(1, Math.ceil(seconds));

/** Each refusal's status and problem. */
const refusedWith: (refusal: Worded) => Refused = Match.typeTags<Worded, Refused>()({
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
		message: "A thread, or a reply, is addressed to at most 16 names.",
	}),
	PostToWithoutText: () => ({
		status: 422,
		code: "post.to_without_text",
		message: "A reply that addresses names needs text: to reaches names with what the reply says.",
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
	RateLimited: ({ retryAfterSeconds }) => ({
		status: 429,
		code: "rate.limited",
		message: RATE_LIMITED,
		retryAfterSeconds: wholeSeconds(retryAfterSeconds),
	}),
	EntryNotRemovable: ({ seq }) => ({
		status: 403,
		code: "entry.not_removable",
		message: `Entry ${seq} isn't yours to remove: only the person whose agent wrote a post or a reply removes it, calling as themselves.`,
	}),
});

/** The answer to a refusal the domain words: its status, and its problem. */
export const refusalOf = (refusal: Worded): RefusalAnswer => {
	const { status, ...body } = refusedWith(refusal);

	return { status, body };
};

/**
 * The answer to a paused person's agent, as the server answers one (`refusalOfPause` in
 * packages/server/src/edge/agent.ts). The contract's revision 2 declares no 402 for a post, so any
 * status of the host's but a 429 is answered 403, which it does.
 */
const refusalOfPause = ({ status, code, message, retryAfterSeconds }: Paused): PauseAnswer =>
	status === 429
		? {
				status,
				body: { code, message, retryAfterSeconds: wholeSeconds(retryAfterSeconds) },
				paused: true,
			}
		: { status: 403, body: { code, message }, paused: true };

/** The answer to whatever a board refused a call with: a pause in the host's words, or the domain's. */
export const answerTo = (refusal: Refusal): RefusalAnswer | PauseAnswer =>
	Predicate.isTagged(refusal, "Paused") ? refusalOfPause(refusal) : refusalOf(refusal);
