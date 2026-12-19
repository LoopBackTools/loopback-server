import { Clock, Effect, Schema } from "effect";
import { CLOSE } from "../contract/index.ts";
import type { Order, Removal, RemovalMessage, RemovalRequest } from "../contract/index.ts";
import type { FromMac } from "../contract/schema.ts";
import { randomHex } from "../domain/bytes.ts";
import { AGAIN_MAX, FINISHED_MAX, STRANGERS_MAX } from "../domain/limits.ts";
import type { May } from "../domain/may.ts";
import { refuse } from "../domain/refusals.ts";
import { EVENTS } from "../log/index.ts";
import { keepSeen, seenOf } from "./macs.ts";
import { close, macTag, Sockets } from "./sockets.ts";
import { change, query } from "./storage.ts";
import { letTunnelsGo } from "./tunnels.ts";
import { settleAll } from "./waiting.ts";
import { closeWindowsOf } from "./windows.ts";

/**
 * Removing a device, or one entry, from the person's Macs. Each Mac is sent its order until it answers,
 * and nothing withdraws one but removing the Mac it is for.
 */

/** A `removed`, as it is read. */
export type Removed = Extract<typeof FromMac.Type, { readonly type: "removed" }>;

interface OrderRow {
	readonly id: string;
	readonly mac: string;
	readonly entry: string | null;
	readonly device: string | null;
	readonly askedAt: number;
	readonly answeredAt: number | null;
	readonly shutOut: string | null;
	readonly number: number | null;
	readonly print: string | null;
	readonly sig: string | null;
	readonly signature: string | null;
}

const REMOVED = "This Mac was removed.";

const ShutOutJson = Schema.fromJsonString(
	Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
);

const target = ({ entry, device }: Pick<OrderRow, "entry" | "device">) => ({
	...(entry !== null && { entry }),
	...(device !== null && { device }),
});

/** Every removal, oldest first: those waiting, and those answered lately. */
export const removalsListed = () =>
	Effect.gen(function* () {
		const rows = yield* query<OrderRow>`
			SELECT id, mac, entry, device, asked_at AS askedAt, answered_at AS answeredAt,
				shut_out AS shutOut, seen_number AS number, seen_print AS print, seen_sig AS sig, signature
			FROM orders ORDER BY asked_at, id
		`;

		return yield* Effect.forEach(rows, (row) =>
			Effect.gen(function* () {
				const { answeredAt, shutOut, number, print, sig, signature } = row;

				const asked: Removal = {
					id: row.id,
					mac: row.mac,
					...target(row),
					askedAt: new Date(row.askedAt).toISOString(),
				};

				if (
					answeredAt === null ||
					shutOut === null ||
					number === null ||
					print === null ||
					sig === null ||
					signature === null
				) {
					return asked;
				}

				return {
					...asked,
					answer: {
						at: new Date(answeredAt).toISOString(),
						out: Array.from(yield* Effect.orDie(Schema.decodeEffect(ShutOutJson)(shutOut))),
						seen: { number, print, sig },
						signature,
					},
				};
			}),
		);
	});

type Target = Pick<OrderRow, "id" | "entry" | "device">;

/** A removal as a Mac is sent it. */
const sent = (row: Target): RemovalMessage => ({ type: "removal", order: row.id, ...target(row) });

/** The removals a Mac hasn't answered, oldest first, for a connection it has just opened. */
export const removalsAfresh = (mac: string) =>
	Effect.gen(function* () {
		yield* query`UPDATE orders SET again = 0 WHERE mac = ${mac} AND answered_at IS NULL`;

		const rows = yield* query<Target>`
			SELECT id, entry, device FROM orders WHERE mac = ${mac} AND answered_at IS NULL
			ORDER BY asked_at, id
		`;

		return rows.map(sent);
	});

/**
 * An order whose answer didn't finish it, to send again: up to a few times on one connection, and then
 * not until the next, so a Mac that always answers wrongly can't keep this going without end.
 */
const onceMore = (mac: string, order: string) =>
	Effect.gen(function* () {
		const [row] = yield* query<Target & { readonly again: number }>`
			UPDATE orders SET again = again + 1 WHERE id = ${order} AND mac = ${mac} AND answered_at IS NULL
			RETURNING id, entry, device, again
		`;

		if (row === undefined || row.again > AGAIN_MAX) {
			if (row?.again === AGAIN_MAX + 1) {
				yield* Effect.logError("A Mac's answers don't finish a removal").pipe(
					Effect.annotateLogs({ event: EVENTS.removalStuck }),
				);
			}

			return undefined;
		}

		return sent(row);
	});

/**
 * Whether a Mac owes an answer to this order: one for each time it was sent on the connection it has,
 * which is once as that opened or as it was asked for, and once more for each answer that didn't finish
 * it. So a Mac that repeats one answer for ever owes nothing soon.
 */
export const isOwed = (mac: string, order: string) =>
	Effect.map(
		query`
			SELECT 1 FROM orders
			WHERE id = ${order} AND mac = ${mac} AND answered_at IS NULL AND again <= ${AGAIN_MAX}
		`,
		(rows) => rows.length > 0,
	);

/** One order for one Mac: the one already waiting for the same thing, or a new one. */
const orderFor = (mac: string, entry: string | null, device: string | null, now: number) =>
	Effect.gen(function* () {
		yield* query`
			INSERT INTO orders (id, mac, entry, device, asked_at)
			VALUES (${randomHex(16)}, ${mac}, ${entry}, ${device}, ${now})
			ON CONFLICT DO NOTHING
		`;

		return yield* query<Order>`
			SELECT id, mac FROM orders
			WHERE mac = ${mac} AND entry IS ${entry} AND device IS ${device} AND answered_at IS NULL
		`;
	});

/** Lets go of each device that is leaving and that no Mac has still to answer for. */
const letGo = () =>
	Effect.gen(function* () {
		const gone = yield* query<{ readonly id: string }>`
			DELETE FROM devices WHERE leaving = 1 AND NOT EXISTS (
				SELECT 1 FROM orders WHERE orders.device = devices.id AND answered_at IS NULL
			)
			RETURNING id
		`;

		for (const { id } of gone) {
			yield* query`DELETE FROM keys WHERE device = ${id}`;
		}
	});

const removeEntry = (mac: string, entry: string, now: number) =>
	Effect.gen(function* () {
		const waiting = yield* query<{ readonly entry: string }>`
			SELECT entry FROM orders WHERE mac = ${mac} AND entry IS NOT NULL AND answered_at IS NULL
		`;

		return waiting.length >= STRANGERS_MAX && !waiting.some((each) => each.entry === entry)
			? yield* refuse("removals.full")
			: yield* orderFor(mac, entry, null, now);
	});

const removeDevice = (device: string, macs: ReadonlyArray<string>, may: May, now: number) =>
	Effect.gen(function* () {
		const [held] = yield* query`SELECT 1 FROM devices WHERE id = ${device}`;

		if (held === undefined) {
			// Only a Mac's own list names one that was never registered, and the web never sees a list. So from
			// there it is one that has gone, as on a second press, and nothing is asked of anybody.
			if (may !== "everything") {
				return [];
			}

			// A device that was never registered, as one read off a Mac's own list. These are counted, so
			// nobody can fill the store with them. A registered device's removal never is.
			const strangers = yield* query<{ readonly device: string }>`
				SELECT DISTINCT device FROM orders WHERE device IS NOT NULL AND answered_at IS NULL
					AND device NOT IN (SELECT id FROM devices)
			`;

			if (
				strangers.length >= STRANGERS_MAX &&
				!strangers.some((stranger) => stranger.device === device)
			) {
				return yield* refuse("removals.full");
			}
		}

		yield* query`UPDATE devices SET leaving = 1 WHERE id = ${device}`;
		// A Mac is forgotten here and now, whatever any other Mac has still to answer. Its list is safe
		// with it: it finds out that it was removed when it next calls, and comes back only with an empty
		// one. A `seen` kept here would tell it that all was well.
		yield* query`DELETE FROM macs WHERE device = ${device}`;
		yield* query`DELETE FROM orders WHERE mac = ${device} AND answered_at IS NULL`;
		yield* letTunnelsGo(device, now);
		yield* settleAll(device, now);

		const orders = yield* Effect.forEach(
			macs.filter((mac) => mac !== device),
			(mac) => orderFor(mac, null, device, now),
		);

		yield* letGo();

		return orders.flat();
	});

/** Removes an entry from one Mac, or a device from every Mac, and answers an order for each. */
export const remove = Effect.fn("Connect.remove")(function* (
	{ mac, entry, device }: RemovalRequest,
	may: May,
) {
	const sockets = yield* Sockets;

	const orders = yield* change(
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;

			const macs = (yield* query<{ readonly id: string }>`
				SELECT id FROM devices WHERE kind = 'mac' AND leaving = 0 ORDER BY registered_at, id
			`).map(({ id }) => id);

			if (device !== undefined && mac === undefined && entry === undefined) {
				return yield* removeDevice(device, macs, may, now);
			}

			if (device !== undefined || mac === undefined || entry === undefined) {
				return yield* refuse("request.invalid", "Name a device, or a Mac and an entry on it.");
			}

			if (may !== "everything") {
				return yield* refuse("auth.not_allowed");
			}

			return macs.includes(mac)
				? yield* removeEntry(mac, entry, now)
				: yield* refuse("device.not_found");
		}),
	);

	if (device !== undefined) {
		yield* closeWindowsOf(device);

		for (const socket of sockets.under(macTag(device))) {
			close(socket, CLOSE.removed, REMOVED);
		}
	}

	for (const { id, mac: at } of orders) {
		sockets.tell(at, {
			type: "removal",
			order: id,
			...(entry !== undefined && { entry }),
			...(device !== undefined && { device }),
		});
	}

	return { orders: Array.from(orders) };
});

/**
 * A Mac's answer to a removal, whose signatures were checked. It finishes the order only when the `seen`
 * beside it stands as ours, so an old list put back can never be taken for one with the device gone.
 * Answers the `seen` we held before, and the order again if the Mac must answer once more.
 */
export const answered = (mac: string, message: Removed) =>
	change(
		Effect.gen(function* () {
			const before = yield* seenOf(mac);

			if (!(yield* keepSeen(mac, message.seen, message.held))) {
				return { before, again: yield* onceMore(mac, message.order) };
			}

			const { number, print, sig } = message.seen;

			yield* query`
				UPDATE orders SET answered_at = ${yield* Clock.currentTimeMillis},
					shut_out = ${JSON.stringify(message.out.map(({ id, name }) => ({ id, name })))},
					seen_number = ${number}, seen_print = ${print}, seen_sig = ${sig},
					signature = ${message.signature}
				WHERE id = ${message.order} AND mac = ${mac} AND answered_at IS NULL
			`;
			yield* query`
				DELETE FROM orders WHERE answered_at IS NOT NULL AND id NOT IN (
					SELECT id FROM orders WHERE answered_at IS NOT NULL
					ORDER BY answered_at DESC, id LIMIT ${FINISHED_MAX}
				)
			`;
			yield* letGo();

			return { before, again: undefined };
		}),
	);
