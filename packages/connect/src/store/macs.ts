import { Clock, Effect } from "effect";
import type { Seen } from "../contract/index.ts";
import { NONCE_KEPT } from "../domain/limits.ts";
import { refuse } from "../domain/refusals.ts";
import { change, query } from "./storage.ts";

/** A signed call as the edge hands it on: the key that signed it, proved, and its number. */
export interface SignedBy {
	/** The key's id. */
	readonly key: string;
	readonly nonce: string;
}

/** Forgets the numbers of calls that are too old to be taken again. */
export const forgetOldNonces = (now: number) => query`DELETE FROM nonces WHERE until <= ${now}`;

/**
 * The Mac whose call this is: one of the person's, by the key that signed it, and its number never
 * used before. A key it doesn't know leaves nothing written. A signature is known by its number, not
 * its own bytes, as anybody can write one good signature as another.
 */
export const admitMac = ({ key, nonce }: SignedBy) =>
	change(
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;

			const [mac] = yield* query<{ readonly id: string }>`
				SELECT d.id FROM devices d JOIN keys k ON k.device = d.id
				WHERE k.id = ${key} AND k.role = 'machine' AND d.leaving = 0
			`;

			if (mac === undefined) {
				return yield* refuse("mac.unknown");
			}

			yield* forgetOldNonces(now);

			const taken = yield* query`
				INSERT INTO nonces (key, nonce, until) VALUES (${key}, ${nonce}, ${now + NONCE_KEPT})
				ON CONFLICT DO NOTHING RETURNING nonce
			`;

			return taken.length === 0 ? yield* refuse("signature.used") : mac.id;
		}),
	);

/**
 * Holds a change to a Mac that is the person's still. Its call was admitted in a change of its own, and
 * the Mac may have been removed since: nothing new may be begun for it then.
 */
export const stillTheirs = (mac: string) =>
	Effect.gen(function* () {
		const held = yield* query`SELECT 1 FROM macs WHERE device = ${mac}`;

		if (held.length === 0) {
			return yield* refuse("mac.unknown");
		}

		return undefined;
	});

interface SeenRow {
	readonly number: number | null;
	readonly print: string | null;
	readonly sig: string | null;
}

/** The last `seen` we hold for a Mac, if any. */
export const seenOf = (mac: string) =>
	Effect.map(
		query<SeenRow>`
			SELECT seen_number AS number, seen_print AS print, seen_sig AS sig FROM macs WHERE device = ${mac}
		`,
		([row]): Seen | undefined =>
			row === undefined || row.number === null || row.print === null || row.sig === null
				? undefined
				: { number: row.number, print: row.print, sig: row.sig },
	);

/**
 * Keeps a Mac's new `seen`, whose signature was checked, and answers whether it stands as ours now:
 * only one that names the one we hold, by its print or as empty, and is higher than it or that same one.
 */
export const keepSeen = (mac: string, seen: Seen, named: string | undefined) =>
	Effect.gen(function* () {
		const ours = yield* seenOf(mac);

		if (ours?.print !== named) {
			return false;
		}

		if (ours !== undefined && seen.number <= ours.number) {
			return seen.number === ours.number && seen.print === ours.print;
		}

		yield* query`
			UPDATE macs SET seen_number = ${seen.number}, seen_print = ${seen.print}, seen_sig = ${seen.sig}
			WHERE device = ${mac}
		`;

		return true;
	});
