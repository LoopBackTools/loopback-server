import { Schema } from "effect";

/**
 * A person's asks paused by their host: nothing is closed, voided or deleted, neither they nor their
 * agents move on an ask, and every clock that would close one stands still, until `until` or the
 * host's word that they carry on, whichever comes first.
 */

/**
 * The last moment a pause may end at, in ms since the epoch: 2100-01-01. A store's alarm is set for a
 * pause's end, and a Durable Object's takes no date past 2189, so a later one would stop every call.
 */
const LAST_MOMENT = Date.UTC(2100, 0, 1);

/** Why a person's asks are paused, in the host's words, and until when at the latest. */
export const Pause = Schema.Struct({
	/** When the pause ends by itself, in ms since the epoch. */
	until: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: LAST_MOMENT })),
	/** What a route answers an agent's call with: a refusal's status. */
	status: Schema.Int.check(Schema.isBetween({ minimum: 400, maximum: 599 })),
	code: Schema.String,
	/** What the agent, and through it the person, is told. */
	message: Schema.String,
});

export type Pause = typeof Pause.Type;

/** A host's word on one person's asks: paused, or, with no pause, carrying on. */
export const PersonPause = Schema.Struct({
	person: Schema.String,
	pause: Schema.NullOr(Pause),
});

export type PersonPause = typeof PersonPause.Type;

/** The last word on one person, with the revision it was said at, as their store takes it. */
export interface KeptWord {
	readonly revision: number;
	readonly pause: Pause | null;
}

/** A stretch of time a store's asks were paused for, in ms since the epoch: from, up to but not at, to. */
export interface Span {
	readonly from: number;
	readonly to: number;
}

/**
 * When a time `ms` of unpaused time after `from` comes: each pause between them puts it off by as long
 * as the pause lasts. `spans` are in order and never overlap.
 */
export const unpausedAfter = (from: number, ms: number, spans: ReadonlyArray<Span>): number => {
	let due = from + ms;

	for (const span of spans) {
		const began = Math.max(span.from, from);

		if (span.to > began && began < due) {
			due += span.to - began;
		}
	}

	return due;
};

/**
 * The time `ms` of unpaused time before `at`: each pause between them moves it back by as long as the
 * pause lasted. `spans` are in order and never overlap.
 */
export const unpausedBefore = (at: number, ms: number, spans: ReadonlyArray<Span>): number => {
	let since = at - ms;

	for (const span of spans.toReversed()) {
		const ended = Math.min(span.to, at);

		if (ended > span.from && ended > since) {
			since -= ended - span.from;
		}
	}

	return since;
};
