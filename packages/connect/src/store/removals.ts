import { Clock, Effect, Schema } from "effect";
import { CLOSE } from "../contract/index.ts";
import type {
	Order,
	Removal,
	RemovalAnswer,
	RemovalMessage,
	RemovalRequest,
} from "../contract/index.ts";
import type { FromMac } from "../contract/schema.ts";
import { randomHex } from "../domain/bytes.ts";
import {
	AGAIN_MAX,
	FINISHED_EACH_MAC,
	FINISHED_MAX,
	ORDERS_EACH_MAX,
	STRANGERS_MAX,
} from "../domain/limits.ts";
import type { May } from "../domain/may.ts";
import { refuse } from "../domain/refusals.ts";
import { targetOf } from "../domain/statement.ts";
import type { Target as Named } from "../domain/statement.ts";
import { EVENTS } from "../log/index.ts";
import type { BySignIn } from "./calls.ts";
import { stillGood } from "./ended.ts";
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
	readonly ask: string;
	readonly entry: string | null;
	readonly device: string | null;
	readonly askedAt: number;
	readonly answeredAt: number | null;
	/** How many it shut out. */
	readonly shutOut: number | null;
}

/** An order that was answered, with what the answer is checked with. */
interface AnsweredRow {
	readonly id: string;
	readonly mac: string;
	readonly ask: string;
	readonly entry: string | null;
	readonly device: string | null;
	readonly answeredAt: number;
	readonly shutOut: string;
	readonly number: number;
	readonly print: string;
	readonly sig: string;
	readonly signature: string;
	readonly alg: string;
	readonly machine: string;
}

const REMOVED = "This Mac was removed.";

const ShutOutJson = Schema.fromJsonString(
	Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
);

const target = ({ entry, device }: Pick<OrderRow, "entry" | "device">) => ({
	...(entry !== null && { entry }),
	...(device !== null && { device }),
});

/** Whether an order is for this one thing. */
const isOf = (order: Pick<OrderRow, "entry" | "device">, named: Named) =>
	"device" in named ? order.device === named.device : order.entry === named.entry;

/**
 * Every removal, oldest first: those waiting, and those answered lately. Of an answer it says how many
 * were shut out and no more, as with names and signatures a full store's would be megabytes.
 */
export const removalsListed = () =>
	Effect.map(
		query<OrderRow>`
			SELECT id, mac, entry, device, asked_at AS askedAt, answered_at AS answeredAt,
				json_array_length(shut_out) AS shutOut
			FROM orders ORDER BY asked_at, rowid
		`,
		(rows) =>
			rows.map((row): Removal => ({
				id: row.id,
				mac: row.mac,
				...target(row),
				askedAt: new Date(row.askedAt).toISOString(),
				...(row.answeredAt !== null &&
					row.shutOut !== null && {
						finished: { at: new Date(row.answeredAt).toISOString(), out: row.shutOut },
					}),
			})),
	);

/** What a Mac answered one removal with, as a sign-in that `may` sees it. */
export const removalAnswer = Effect.fn("Connect.removal")(function* (
	by: BySignIn,
	order: string,
	may: May,
) {
	yield* stillGood(by);

	const [row] = yield* query<AnsweredRow>`
		SELECT orders.id, orders.mac, ask, entry, device, answered_at AS answeredAt, shut_out AS shutOut,
			seen_number AS number, seen_print AS print, seen_sig AS sig, signature, alg, machine
		FROM orders JOIN signers ON signers.mac = orders.mac
		WHERE orders.id = ${order} AND answered_at IS NOT NULL
	`;

	if (row === undefined) {
		return yield* refuse("removal.not_found");
	}

	const { id, mac, answeredAt, shutOut, number, print, sig, signature, alg, machine } = row;

	return {
		id,
		mac,
		ask: row.ask,
		...target(row),
		at: new Date(answeredAt).toISOString(),
		out: Array.from(yield* Effect.orDie(Schema.decodeEffect(ShutOutJson)(shutOut))),
		...(may === "everything" && {
			proof: { alg, machine, seen: { number, print, sig }, signature },
		}),
	} satisfies RemovalAnswer;
});

/** Forgets the key of each Mac that has no answer left. */
export const letSignersGo = () => query`
	DELETE FROM signers WHERE mac NOT IN (SELECT mac FROM orders WHERE answered_at IS NOT NULL)
`;

type Target = Pick<OrderRow, "id" | "ask" | "entry" | "device">;

/** A removal as a Mac is sent it. */
const sent = (row: Target): RemovalMessage => ({
	type: "removal",
	order: row.id,
	ask: row.ask,
	...target(row),
});

/** The removals a Mac hasn't answered, oldest first, to send on a connection it has just opened. */
export const removalsAfresh = (mac: string) =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis;

		yield* query`
			UPDATE orders SET again = 0, sent_at = ${now}, place = waiting.place FROM (
				SELECT id, ROW_NUMBER() OVER (ORDER BY asked_at, rowid) AS place FROM orders
				WHERE mac = ${mac} AND answered_at IS NULL
			) AS waiting
			WHERE orders.id = waiting.id
		`;

		const rows = yield* query<Target>`
			SELECT id, ask, entry, device FROM orders WHERE mac = ${mac} AND answered_at IS NULL
			ORDER BY place
		`;

		yield* query`UPDATE macs SET owed = ${rows.length} WHERE device = ${mac}`;

		return rows.map(sent);
	});

/**
 * A removal is about to be sent on the connection a Mac has: one more answer it owes, after those for all
 * that it was sent before.
 */
const owing = (mac: string, order: string) =>
	Effect.gen(function* () {
		yield* query`UPDATE macs SET owed = owed + 1 WHERE device = ${mac}`;
		yield* query`
			UPDATE orders SET sent_at = ${yield* Clock.currentTimeMillis}, place = 1 + (
				SELECT COALESCE(MAX(place), 0) FROM orders WHERE mac = ${mac} AND answered_at IS NULL
			)
			WHERE id = ${order}
		`;
	});

/**
 * Whether a Mac still owed an answer, which it now gave: one for each time it was sent a removal on the
 * connection it has, whichever that was and whatever became of it since. So a Mac that repeats one answer
 * for ever owes nothing soon.
 */
export const takeOwed = (mac: string) =>
	Effect.map(
		query`UPDATE macs SET owed = owed - 1 WHERE device = ${mac} AND owed > 0 RETURNING owed`,
		(rows) => rows.length > 0,
	);

/**
 * An order whose answer didn't finish it, to send again: up to a few times on one connection, and then
 * not until the next, so a Mac that always answers wrongly can't keep this going without end.
 */
const onceMore = (mac: string, order: string) =>
	Effect.gen(function* () {
		const [row] = yield* query<Target & { readonly again: number }>`
			UPDATE orders SET again = again + 1, sent_at = NULL, place = NULL
			WHERE id = ${order} AND mac = ${mac} AND answered_at IS NULL
			RETURNING id, ask, entry, device, again
		`;

		if (row === undefined || row.again > AGAIN_MAX) {
			if (row?.again === AGAIN_MAX + 1) {
				yield* Effect.logError("A Mac's answers don't finish a removal").pipe(
					Effect.annotateLogs({ event: EVENTS.removalStuck }),
				);
			}

			return undefined;
		}

		yield* owing(mac, order);

		return sent(row);
	});

/** An order for one Mac, and whether to send it now, on the connection the Mac has. */
interface Ordered extends Order {
	readonly isSent: boolean;
}

/** What is asked for: the number drawn for it, and a device or an entry. */
type Wanted = Pick<OrderRow, "ask" | "entry" | "device">;

/**
 * One new order for one Mac, whatever waits for the same thing already, as each is answered to whoever
 * asked for it. Those wait on: the Mac may have answered one, and the device been added back since, and that
 * answer, as it comes late, must finish nothing that was asked after it. It can't take another's place
 * either, as whom that shut out is kept under its number. Where too many wait, the newest goes for it.
 */
const orderFor = (mac: string, { ask, entry, device }: Wanted, now: number) =>
	Effect.gen(function* () {
		const sockets = yield* Sockets;
		const isSent = sockets.under(macTag(mac)).length > 0;

		const waiting = yield* query<{ readonly id: string }>`
			SELECT id FROM orders
			WHERE mac = ${mac} AND entry IS ${entry} AND device IS ${device} AND answered_at IS NULL
			ORDER BY rowid DESC
		`;

		const [newest] = waiting;
		const id = randomHex(16);

		if (newest !== undefined && waiting.length >= ORDERS_EACH_MAX) {
			yield* query`DELETE FROM orders WHERE id = ${newest.id}`;
		}

		yield* query`
			INSERT INTO orders (id, mac, ask, entry, device, asked_at)
			VALUES (${id}, ${mac}, ${ask}, ${entry}, ${device}, ${now})
		`;

		if (isSent) {
			yield* owing(mac, id);
		}

		return { id, mac, isSent } satisfies Ordered;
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

const removeEntry = (mac: string, entry: string, ask: string, now: number) =>
	Effect.gen(function* () {
		const waiting = yield* query<{ readonly entry: string }>`
			SELECT DISTINCT entry FROM orders WHERE mac = ${mac} AND entry IS NOT NULL AND answered_at IS NULL
		`;

		return waiting.length >= STRANGERS_MAX && !waiting.some((each) => each.entry === entry)
			? yield* refuse("removals.full")
			: [yield* orderFor(mac, { ask, entry, device: null }, now)];
	});

const removeDevice = (
	device: string,
	ask: string,
	macs: ReadonlyArray<string>,
	may: May,
	now: number,
) =>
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
			(mac) => orderFor(mac, { ask, entry: null, device }, now),
		);

		yield* letGo();

		return orders;
	});

/**
 * The orders that this number was for, where it was for this very thing: the call came before, and its
 * answer was lost. For any other thing it is refused. Nothing where no order of it is kept.
 */
const madeBefore = (ask: string, named: Named, mac: string | undefined) =>
	Effect.gen(function* () {
		const made = yield* query<Target & { readonly mac: string }>`
			SELECT id, mac, ask, entry, device FROM orders WHERE ask = ${ask} ORDER BY rowid
		`;

		return made.every((order) => isOf(order, named) && (mac === undefined || order.mac === mac))
			? made
			: yield* refuse("removal.ask_used");
	});

/** Removes an entry from one Mac, or a device from every Mac, and answers an order for each. */
export const remove = Effect.fn("Connect.remove")(function* (
	by: BySignIn,
	{ ask, mac, entry, device }: RemovalRequest,
	may: May,
) {
	const sockets = yield* Sockets;

	const { before, orders } = yield* change(
		Effect.gen(function* () {
			yield* stillGood(by);
			const now = yield* Clock.currentTimeMillis;
			const named = targetOf({ device, entry });

			if (named === undefined || "entry" in named !== (mac !== undefined)) {
				return yield* refuse("request.invalid", "Name a device, or a Mac and an entry on it.");
			}

			if ("entry" in named && may !== "everything") {
				return yield* refuse("auth.not_allowed");
			}

			const made = yield* madeBefore(ask, named, mac);

			if (made.length > 0) {
				return { before: made, orders: [] };
			}

			const macs = (yield* query<{ readonly id: string }>`
				SELECT id FROM devices WHERE kind = 'mac' AND leaving = 0 ORDER BY registered_at, id
			`).map(({ id }) => id);

			if ("device" in named) {
				return { before: [], orders: yield* removeDevice(named.device, ask, macs, may, now) };
			}

			return mac !== undefined && macs.includes(mac)
				? { before: [], orders: yield* removeEntry(mac, named.entry, ask, now) }
				: yield* refuse("device.not_found");
		}),
	);

	// The device may have been added back since then, so nothing is done to it again.
	if (before.length > 0) {
		return { orders: before.map(({ id, mac: at }) => ({ id, mac: at })) };
	}

	// It is written, and nothing after this may fail before every Mac that is connected was told.
	for (const { id, mac: at, isSent } of orders) {
		if (isSent) {
			sockets.tell(at, {
				type: "removal",
				order: id,
				ask,
				...(entry !== undefined && { entry }),
				...(device !== undefined && { device }),
			});
		}
	}

	if (device !== undefined) {
		for (const socket of sockets.under(macTag(device))) {
			close(socket, CLOSE.removed, REMOVED);
		}

		yield* closeWindowsOf(device);
	}

	return { orders: orders.map(({ id, mac: at }) => ({ id, mac: at })) };
});

/**
 * A Mac's answer to a removal, whose signatures were checked. It finishes the order only when the `seen`
 * beside it stands as ours, so an old list put back can never be taken for one with the device gone.
 * Answers the `seen` we held before, and the order again if the Mac must answer once more. One that has
 * another number or target than its order changes nothing, and is answered with nothing.
 *
 * A Mac answers its orders in the order they were sent. So where it passed over one that was sent before
 * this, that one was lost, or couldn't be carried out: `isBehind`, and nothing more is sent on this
 * connection.
 */
export const answered = (mac: string, message: Removed, named: Named) =>
	change(
		Effect.gen(function* () {
			const [asked] = yield* query<Wanted & { readonly isBehind: number }>`
				SELECT ask, entry, device, answered_at IS NULL AND EXISTS (
					SELECT 1 FROM orders AS before
					WHERE before.mac = orders.mac AND before.answered_at IS NULL AND before.place < orders.place
				) AS isBehind
				FROM orders WHERE id = ${message.order} AND mac = ${mac}
			`;

			if (asked !== undefined && (asked.ask !== message.ask || !isOf(asked, named))) {
				return undefined;
			}

			yield* query`
				UPDATE macs SET silent = 0, answered_at = ${yield* Clock.currentTimeMillis} WHERE device = ${mac}
			`;

			const isBehind = asked !== undefined && asked.isBehind !== 0;
			const before = yield* seenOf(mac);

			if (!(yield* keepSeen(mac, message.seen, message.held))) {
				return {
					before,
					again: isBehind ? undefined : yield* onceMore(mac, message.order),
					isBehind,
				};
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
				DELETE FROM orders WHERE id IN (
					SELECT id FROM (
						SELECT id, shut_out <> '[]' AS named,
							EXISTS (SELECT 1 FROM devices WHERE devices.id = mac AND leaving = 0) AS theirs,
							ROW_NUMBER() OVER (
								PARTITION BY shut_out <> '[]' ORDER BY answered_at DESC, rowid DESC
							) AS place,
							ROW_NUMBER() OVER (
								PARTITION BY shut_out <> '[]', mac ORDER BY answered_at DESC, rowid DESC
							) AS among
						FROM orders WHERE answered_at IS NOT NULL
					)
					WHERE place > ${FINISHED_MAX} AND NOT (named AND theirs AND among <= ${FINISHED_EACH_MAC})
				)
			`;
			// The key goes with the answer from here on, as the Mac may be removed while its answer is kept. An id
			// is of one key, so one that is there already is this one.
			yield* query`
				INSERT INTO signers (mac, alg, machine)
				SELECT devices.id, alg, text FROM devices JOIN keys ON keys.device = devices.id
				WHERE devices.id = ${mac} AND role = 'machine'
				ON CONFLICT DO NOTHING
			`;
			yield* letGo();
			yield* letSignersGo();

			return { before, again: undefined, isBehind };
		}),
	);
