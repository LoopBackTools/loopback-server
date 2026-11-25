import { readerPrincipals } from "@loopbacktools/contract";
import type { Paused, ServerEvent } from "@loopbacktools/contract";
import { Clock, Effect } from "effect";
import type { Pause } from "../domain/pause.ts";
import { Reader, StoreOwner } from "../domain/reader.ts";
import { PauseStore, PauseWords } from "./pauses.ts";
import { Host } from "./services.ts";

/**
 * What the inboxes hear of pauses: whose asks are paused, and until when, never why. A person's own
 * feed hears of theirs, and the workspace's, of whoever shares asks with the reader. A socket's first
 * frame says whose are, and a `paused` frame each change after it.
 */

/** Someone's asks, paused until a time, as a frame says it. */
const pausedOf = (owner: string, { until }: Pick<Pause, "until">): Paused => ({
	owner,
	until: new Date(until).toISOString(),
});

const pausedEvent = (owner: string, pause: Pick<Pause, "until"> | null): ServerEvent =>
	pause === null ? { type: "paused", owner } : { type: "paused", ...pausedOf(owner, pause) };

/** Tells the inboxes of the store's own person whether its asks are paused now. */
export const tellOwn = Effect.gen(function* () {
	const { person } = yield* StoreOwner;

	if (person !== null) {
		const pause = yield* (yield* PauseStore).current;
		yield* (yield* Host).tell(person, pausedEvent(person, pause));
	}
});

/** What an inbox of the store's own person starts with: that its asks are paused, if they are. */
export const pausedOwn = Effect.gen(function* () {
	const { person } = yield* StoreOwner;
	const pause = yield* (yield* PauseStore).current;

	return person === null || pause === null ? [] : [pausedOf(person, pause)];
});

/** The pause the workspace's last word on a person has them in now, if any. */
export const pauseInForce = Effect.fnUntraced(function* (person: string) {
	const word = yield* (yield* PauseWords).of(person);
	const at = yield* Clock.currentTimeMillis;

	return word !== null && word.pause !== null && word.pause.until > at ? word.pause : null;
});

/**
 * Tells the inboxes under `principals`, with which a person's asks are or were shared, whether they are
 * paused now, as the workspace's last word on them says: each reader under one they still are shared
 * with (`held`), and anyone else that they aren't, so no wall is left on what someone no longer holds.
 */
export const tellShared = Effect.fnUntraced(function* (
	owner: string,
	principals: ReadonlyArray<string>,
	held: ReadonlyArray<string>,
) {
	if (principals.length === 0) {
		return;
	}

	const shared = new Set(held);
	const said = pausedEvent(owner, yield* pauseInForce(owner));
	const none = pausedEvent(owner, null);

	yield* (yield* Host).broadcast(principals, (reader) => {
		if (reader.id === owner) {
			return undefined;
		}

		return readerPrincipals(reader).some((principal) => shared.has(principal)) ? said : none;
	});
});

/** What an inbox of the workspace's feed starts with: whose asks, shared with its reader, are paused. */
export const pausedShared = Effect.gen(function* () {
	const reader = yield* Reader;
	const at = yield* Clock.currentTimeMillis;
	const paused = yield* (yield* PauseWords).sharedWith(readerPrincipals(reader), at);

	return paused
		.filter(({ owner }) => owner !== reader.id)
		.map(({ owner, until }) => pausedOf(owner, { until }));
});
