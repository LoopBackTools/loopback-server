import { Data } from "effect";
import { NOW_HEADER, problem, REFUSAL_HEADER } from "../contract/index.ts";
import type { Problem, ProblemCode } from "../contract/index.ts";

/**
 * Every refusal: its code, the status it is answered at, and what the caller is told. The words are
 * fixed here, so none can name a person, a device or an address.
 */
const REFUSALS = {
	"request.invalid": [400, "The request doesn't match the contract."],
	"request.timeout": [408, "The rest of the request didn't arrive in time. Send it again."],
	not_found: [404, "There is nothing here."],
	"auth.unauthorized": [401, "Sign in first."],
	"auth.not_allowed": [
		403,
		"The web can list devices and remove registered ones, and nothing else.",
	],
	"pass.invalid": [
		401,
		"The pass is missing, or isn't this Mac's here. Its app can read the right one.",
	],
	"signature.invalid": [401, "The signature is missing or wrong."],
	"keys.unknown": [400, "This server doesn't know keys of that kind. It may need an update."],
	"mac.unknown": [401, "This Mac isn't registered here. It was removed, or never was."],
	"signature.clock": [401, "The signature's time is over 60 seconds from ours. Check the clock."],
	"signature.used": [401, "The signature was already used. Sign each request afresh."],
	"device.exists": [409, "That id or key is registered already, with something different."],
	"devices.full": [409, "That is as many devices as one person can have. Remove one first."],
	"devices.leaving": [
		409,
		"Too many removed devices still wait for a Mac to confirm. Turn that Mac on, or remove it.",
	],
	"device.not_found": [404, "There is no such device."],
	"removal.not_found": [404, "That removal has no answer here."],
	"removals.full": [409, "Too many removals are waiting already. Connect a Mac to finish them."],
	"removal.ask_used": [409, "That number was for another removal. Draw a new one."],
	"window.closed": [409, "The pairing window is closed. Open a new one."],
	"windows.full": [409, "Too many pairing windows are open. Wait for one to close."],
	"live.upgrade_required": [426, "Open this as a WebSocket."],
	"tunnel.one_mac": [409, "Another of your Macs already uses Loopback's tunnel."],
	"tunnel.not_found": [404, "This Mac has no tunnel of ours."],
	"tunnel.unavailable": [409, "This server has no tunnels of its own. Use one of yours."],
	"tunnel.stopped": [403, "Loopback has turned off its tunnels for this account."],
	"rate.limited": [429, "Too many requests. Try again in a while."],
	"account.deleted": [410, "The account has been deleted."],
	retry_later: [503, "It couldn't be done just now. Try again."],
	"server.not_configured": [500, "This server isn't set up for Connect yet."],
	"server.defect": [500, "Something went wrong here. It has been logged."],
} as const satisfies Record<ProblemCode, readonly [number, string]>;

/** The codes that say when to try again. */
export type Waits = "rate.limited" | "retry_later";

/** A refusal, by its code. */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- it carries which codes a call may be refused with, which the edge holds to what its route declares
export class Refusal<const C extends ProblemCode = ProblemCode> extends Data.TaggedError(
	"Refusal",
)<{
	readonly code: ProblemCode;
	/** In place of the code's own words, where they can say what was wrong with the request. */
	readonly told?: string;
	/** In seconds: with `rate.limited` and `retry_later` alone. */
	readonly retryAfter?: number;
	/** Our time, in milliseconds: with `signature.clock` alone. */
	readonly now?: number;
}> {
	declare readonly code: C;
}

/** Refuses with `code`. */
export const refuse = <const C extends Exclude<ProblemCode, Waits | "signature.clock">>(
	code: C,
	told?: string,
): Refusal<C> => new Refusal<C>({ code, ...(told !== undefined && { told }) });

/** Refuses with `code`, to be tried again after `retryAfter` seconds. */
export const refuseFor = <const C extends Waits>(code: C, retryAfter: number): Refusal<C> =>
	new Refusal<C>({ code, retryAfter: Math.max(1, Math.ceil(retryAfter)) });

/** A refusal as it is answered: at its status, as a `Problem`. */
export type Refused<C extends ProblemCode> = C extends ProblemCode
	? {
			readonly status: (typeof REFUSALS)[C][0];
			readonly body: Problem;
			readonly headers: C extends Waits ? Said & { readonly "Retry-After": number } : Said;
		}
	: never;

/** What a refusal says in its headers as well as its body. */
interface Said {
	readonly [REFUSAL_HEADER]: ProblemCode;
	readonly [NOW_HEADER]?: string;
}

/** What a refusal is answered as. */
export const refused = <C extends ProblemCode>({
	code,
	told,
	retryAfter,
	now,
}: Refusal<C>): Refused<C> => {
	const [status, words] = REFUSALS[code];

	const ours = now === undefined ? undefined : new Date(now).toISOString();

	const body = problem(code, told ?? words, {
		...(retryAfter !== undefined && { retryAfterSeconds: retryAfter }),
		...(ours !== undefined && { now: ours }),
	});

	// SAFETY: the two refusals that wait are made with a time to wait, and no other is (`refuseFor`).
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above: the code's own type says which of the two it is
	return {
		status,
		body,
		headers: {
			[REFUSAL_HEADER]: code,
			...(ours !== undefined && { [NOW_HEADER]: ours }),
			...(retryAfter !== undefined && { "Retry-After": retryAfter }),
		},
	} as Refused<C>;
};
