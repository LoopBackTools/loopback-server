/**
 * Who may hold a name or a thread, and when a claim has ended. Every function is pure: the time
 * comes in as `now` and nothing reads a clock, so a test can stand on either side of a boundary.
 */
import { Effect } from "effect";
import { ClaimLost, NameHeld, NameNotHeld, NameOwned, ThreadHeld } from "./errors.ts";
import { RENEW_BELOW_MS } from "./limits.ts";

/** What the board keeps of a name. */
export interface NameState {
	readonly name: string;
	/** The person who owns the name; null once released or never taken. */
	readonly owner: string | null;
	/** Rises with every new holder; 0 before the first. */
	readonly epoch: number;
	readonly holder: { readonly person: string; readonly heardAt: number } | null;
}

/**
 * A name is live while its holder was heard from less than a lease ago: `lease` ms, the lease the
 * board runs with, the plan's two minutes unless its deployment shortens it for a test. Every
 * function here that decides a lease is given it, so none decides one by another length.
 */
export const isLive = (state: NameState, now: number, lease: number): boolean =>
	state.holder !== null && now - state.holder.heardAt < lease;

const newHolder = (name: string, epoch: number, person: string, now: number): NameState => ({
	name,
	owner: person,
	epoch: epoch + 1,
	holder: { person, heardAt: now },
});

/**
 * An agent of `person` asks for a name. `name` is the name asked for, which the state can't give
 * when the board has never seen it. A free or released name goes to anyone; an owned one only to its
 * owner's agents, and while its holder is live only with `take`.
 */
export const takeName = (
	state: NameState | undefined,
	person: string,
	take: boolean,
	now: number,
	name: string,
	lease: number,
): Effect.Effect<
	{ readonly next: NameState; readonly kind: "claimed" | "taken_over" },
	NameHeld | NameOwned
> => {
	if (state === undefined || state.owner === null) {
		return Effect.succeed({
			next: newHolder(name, state?.epoch ?? 0, person, now),
			kind: "claimed",
		});
	}

	if (state.owner !== person) {
		return Effect.fail(new NameOwned({ name }));
	}

	if (!isLive(state, now, lease)) {
		return Effect.succeed({
			next: newHolder(name, state.epoch, person, now),
			kind: "claimed",
		});
	}

	if (!take) {
		return Effect.fail(new NameHeld({ name }));
	}

	return Effect.succeed({
		next: newHolder(name, state.epoch, person, now),
		kind: "taken_over",
	});
};

/**
 * Fencing: a token holds only while its epoch is the name's current one and its holder is live. A
 * token the board doesn't know, or another person's, says nothing of the name; the caller's own
 * token for an epoch that has ended, by take-over, release or lapse, is told so, whoever holds the
 * name now.
 */
export const checkHolder = (
	state: NameState | undefined,
	token: { readonly epoch: number; readonly person: string },
	caller: string,
	now: number,
	lease: number,
): Effect.Effect<NameState, NameNotHeld | ClaimLost> => {
	if (state === undefined || token.person !== caller) {
		return Effect.fail(new NameNotHeld());
	}

	if (token.epoch > state.epoch) {
		return Effect.fail(new NameNotHeld());
	}

	if (token.epoch < state.epoch) {
		return Effect.fail(new ClaimLost({ name: state.name }));
	}

	if (state.owner !== null && state.owner !== caller) {
		return Effect.fail(new NameNotHeld());
	}

	if (!isLive(state, now, lease)) {
		return Effect.fail(new ClaimLost({ name: state.name }));
	}

	return Effect.succeed(state);
};

/**
 * The state with its lease of `lease` ms renewed, or null when more than RENEW_BELOW_MS is left and
 * no write is needed.
 */
export const renewed = (state: NameState, now: number, lease: number): NameState | null => {
	if (state.holder === null || !isLive(state, now, lease)) {
		return null;
	}

	if (lease - (now - state.holder.heardAt) >= RENEW_BELOW_MS) {
		return null;
	}

	return { ...state, holder: { ...state.holder, heardAt: now } };
};

/** A release ends the holder and the owner and keeps the epoch, so the next holder's rises from it. */
export const released = (state: NameState): NameState => ({ ...state, owner: null, holder: null });

/** A lapse ends the holder only: the owner and the epoch stay. */
export const lapsed = (state: NameState): NameState => ({ ...state, holder: null });

/** What the board keeps of a thread's claim. */
export interface ThreadClaim {
	readonly heldBy: string | null;
	readonly epoch: number;
}

/**
 * A name asks to hold a thread (`thread` is its id, for the refusal). Its own claim is kept as it
 * is; a free one, or one whose holder is no longer live, passes to it at a higher epoch.
 */
export const takeThread = (
	claim: ThreadClaim,
	name: string,
	holderLive: (name: string) => boolean,
	thread: string,
): Effect.Effect<ThreadClaim, ThreadHeld> => {
	if (claim.heldBy === name) {
		return Effect.succeed(claim);
	}

	if (claim.heldBy !== null && holderLive(claim.heldBy)) {
		return Effect.fail(new ThreadHeld({ thread }));
	}

	return Effect.succeed({ heldBy: name, epoch: claim.epoch + 1 });
};
