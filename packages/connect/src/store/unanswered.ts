import { Clock, Effect } from "effect";
import { ANSWERS_WITHIN } from "../domain/limits.ts";
import { EVENTS } from "../log/index.ts";
import { close, macTag, Sockets } from "./sockets.ts";
import { change, eachByItself, query } from "./storage.ts";

/**
 * What a Mac owes an answer to on the connection it has: the `removed` for each removal it was sent on it,
 * and its call for its tunnel for a `tunnel`. One that was lost on the way would otherwise stay lost for as
 * long as the connection holds, and a removal's phone be let in meanwhile: the platform answers a Mac's
 * `ping`s by itself, so they go on as if all were well. So the connection ends. Nothing is said again on
 * the same one: the Mac connects anew, and is sent what is still open.
 */

const UNANSWERED = "Something we sent went unanswered. Connect again.";

/**
 * When each Mac that owes an answer is late with it, if it says nothing more. Each answer to a removal gives
 * it time for the next, so one working through many isn't cut off. Nothing else would show that a `tunnel`
 * was lost while those go on being answered, so its time is its own.
 */
export const unansweredNext = query<{ readonly mac: string; readonly at: number }>`
	SELECT mac, MIN(since) + ${ANSWERS_WITHIN} AS at FROM (
		SELECT mac, MAX(sent_at, COALESCE(macs.answered_at, 0)) AS since
		FROM orders JOIN macs ON macs.device = orders.mac
		WHERE orders.answered_at IS NULL AND sent_at IS NOT NULL
		UNION ALL SELECT device, told_at FROM macs WHERE told_at IS NOT NULL
	)
	GROUP BY mac
`;

/** Ends the connection of a Mac that owes an answer which won't come. Nothing is owed on it after that. */
export const cutOff = (mac: string) =>
	change(
		Effect.gen(function* () {
			const sockets = yield* Sockets;
			const open = sockets.under(macTag(mac));

			yield* query`
				UPDATE orders SET sent_at = NULL, place = NULL WHERE mac = ${mac} AND answered_at IS NULL
			`;
			yield* query`UPDATE macs SET told_at = NULL WHERE device = ${mac}`;

			// It may have left by itself.
			if (open.length === 0) {
				return;
			}

			for (const socket of open) {
				close(socket, 1011, UNANSWERED);
			}

			const first = yield* query`
				UPDATE macs SET silent = 1 WHERE device = ${mac} AND silent = 0 RETURNING device
			`;

			// Once, until it answers something: one that never does connects again about every minute.
			if (first.length > 0) {
				yield* Effect.logWarning(
					"A Mac didn't answer something it was sent, so its connection was closed",
				).pipe(Effect.annotateLogs({ event: EVENTS.unanswered }));
			}
		}),
	);

/** The Macs whose answer is late by now. */
const late = (now: number) =>
	Effect.map(unansweredNext, (owing) => owing.filter(({ at }) => at <= now).map(({ mac }) => mac));

/**
 * Ends the connection of each Mac whose answer is late, each in a change of its own. Whether it is late is
 * looked up again there, as a Mac that connects again in between would lose its new connection for what it
 * owed on the old.
 */
export const cutOffLate = (now: number) =>
	Effect.flatMap(late(now), (macs) =>
		eachByItself(macs, (mac) =>
			change(
				Effect.flatMap(late(now), (still) => (still.includes(mac) ? cutOff(mac) : Effect.void)),
			),
		),
	);

/**
 * Notes that a Mac's tunnel changed, and says so if the Mac is connected. One that isn't, or that the
 * message doesn't reach, is told on its next connection, until it asks how its tunnel is. It is noted on the
 * Mac and not on the tunnel, as the change may be that there is none any more.
 */
export const tunnelChanged = (mac: string) =>
	Effect.gen(function* () {
		const sockets = yield* Sockets;
		yield* query`UPDATE macs SET tunnel_news = 1 WHERE device = ${mac}`;

		if (sockets.under(macTag(mac)).length > 0) {
			const now = yield* Clock.currentTimeMillis;
			yield* query`UPDATE macs SET told_at = COALESCE(told_at, ${now}) WHERE device = ${mac}`;
			sockets.tell(mac, { type: "tunnel" });
		}
	});

/** Whether a Mac that connects now is to be told that its tunnel changed, which it then owes an answer to. */
export const tunnelNewsAfresh = (mac: string, now: number) =>
	Effect.map(
		query<{ readonly news: number }>`
			UPDATE macs SET told_at = CASE tunnel_news WHEN 1 THEN ${now} END WHERE device = ${mac}
			RETURNING tunnel_news AS news
		`,
		([row]) => row?.news === 1,
	);

/** A Mac asked how its tunnel is, which answers every `tunnel` it was sent, whatever comes of the call. */
export const askedOfTunnel = (mac: string) =>
	query`UPDATE macs SET tunnel_news = 0, told_at = NULL, silent = 0 WHERE device = ${mac}`;
