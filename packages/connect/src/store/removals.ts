import { Clock, Effect, Schema } from "effect";
import { CLOSE } from "../contract/index.ts";
import type {
	Order,
	Removal,
	RemovalAnswer,
	RemovalMessage,
	RemovalRequest,
	Removals,
} from "../contract/index.ts";
import type { FromMac } from "../contract/schema.ts";
import { randomHex } from "../domain/bytes.ts";
import {
	AGAIN_MAX,
	ASK_KEPT,
	FINISHED_EACH_MAC,
	FINISHED_MAX,
	ORDERS_EACH_MAX,
	STRANGERS_MAX,
} from "../domain/limits.ts";
import type { May } from "../domain/may.ts";
import { refuse } from "../domain/refusals.ts";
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
 * Removing a device from the person's Macs, or from one of them. Each Mac is sent its order until it answers,
 * and nothing withdraws one but removing the Mac it is for.
 */

/** A `removed`, as it is read. */
export type Removed = Extract<typeof FromMac.Type, { readonly type: "removed" }>;

interface OrderRow {
	readonly id: string;
	readonly mac: string;
	readonly ask: string;
	readonly device: string;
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
	readonly device: string;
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

/**
 * Every removal, oldest first: those waiting, and those answered lately. Of an answer it says how many
 * were shut out and no more, as with names and signatures a full store's would be megabytes.
 */
export const removalsListed = () =>
	Effect.map(
		query<OrderRow>`
			SELECT id, mac, device, asked_at AS askedAt, answered_at AS answeredAt,
				json_array_length(shut_out) AS shutOut
			FROM orders ORDER BY asked_at, rowid
		`,
		(rows) =>
			rows.map((row): Removal => ({
				id: row.id,
				mac: row.mac,
				device: row.device,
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
		SELECT orders.id, orders.mac, ask, device, answered_at AS answeredAt, shut_out AS shutOut,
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
		device: row.device,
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

type Asked = Pick<OrderRow, "id" | "ask" | "device">;

/** A removal as a Mac is sent it. */
const sent = ({ id, ask, device }: Asked): RemovalMessage => ({
	type: "removal",
	order: id,
	ask,
	device,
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

		const rows = yield* query<Asked>`
			SELECT id, ask, device FROM orders WHERE mac = ${mac} AND answered_at IS NULL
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
		const [row] = yield* query<Asked & { readonly again: number }>`
			UPDATE orders SET again = again + 1, sent_at = NULL, place = NULL
			WHERE id = ${order} AND mac = ${mac} AND answered_at IS NULL
			RETURNING id, ask, device, again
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

/** What is asked for: the number drawn for it, and the device. */
type Wanted = Pick<OrderRow, "ask" | "device">;

/**
 * One new order for one Mac, whatever waits for the same device already, as each is answered to whoever
 * asked for it. Those wait on: the Mac may have answered one, and the device been added back since, and that
 * answer, as it comes late, must finish nothing that was asked after it. It can't take another's place
 * either, as whom that shut out is kept under its number. Where too many wait, the newest goes for it.
 */
const orderFor = (mac: string, { ask, device }: Wanted, now: number) =>
	Effect.gen(function* () {
		const sockets = yield* Sockets;
		const isSent = sockets.under(macTag(mac)).length > 0;

		const waiting = yield* query<{ readonly id: string }>`
			SELECT id FROM orders
			WHERE mac = ${mac} AND device = ${device} AND answered_at IS NULL
			ORDER BY rowid DESC
		`;

		const [newest] = waiting;
		const id = randomHex(16);

		if (newest !== undefined && waiting.length >= ORDERS_EACH_MAX) {
			yield* query`DELETE FROM orders WHERE id = ${newest.id}`;
		}

		yield* query`
			INSERT INTO orders (id, mac, ask, device, asked_at)
			VALUES (${id}, ${mac}, ${ask}, ${device}, ${now})
		`;

		if (isSent) {
			yield* owing(mac, id);
		}

		return { id, mac, isSent } satisfies Ordered;
	});

/** An order as whoever asked is told of it. */
const asAnswered = ({ id, mac }: Ordered): Order => ({ id, mac });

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

/**
 * Whether one of these Macs has as many waiting as it may of devices that aren't registered, without this
 * one: anybody can make those up, and so nobody can fill the store with them. A registered device's
 * removal is never held back by them, and needs no limit, as a person has few.
 */
const isFull = (macs: ReadonlyArray<string>, device: string) =>
	Effect.map(
		query<{ readonly mac: string }>`
			SELECT mac FROM orders
			WHERE answered_at IS NULL AND device <> ${device} AND device NOT IN (SELECT id FROM devices)
			GROUP BY mac HAVING COUNT(DISTINCT device) >= ${STRANGERS_MAX}
		`,
		(full) => full.some(({ mac }) => macs.includes(mac)),
	);

/** Takes a registered device out of the account: it is leaving until no Mac has still to answer for it. */
const leaves = (device: string, now: number) =>
	Effect.gen(function* () {
		yield* query`UPDATE devices SET leaving = 1 WHERE id = ${device}`;
		// A Mac is forgotten here and now, whatever any other Mac has still to answer. Its list is safe
		// with it: it finds out that it was removed when it next calls, and comes back only with an empty
		// one. A `seen` kept here would tell it that all was well.
		yield* query`DELETE FROM macs WHERE device = ${device}`;
		yield* query`DELETE FROM orders WHERE mac = ${device} AND answered_at IS NULL`;
		yield* letTunnelsGo(device, now);
		yield* settleAll(device, now);
	});

/** Makes an order for each of these Macs. Where no Mac was named, the device leaves the account too. */
const removeFrom = (
	macs: ReadonlyArray<string>,
	{ ask, mac, device }: RemovalRequest,
	may: May,
	now: number,
) =>
	Effect.gen(function* () {
		const [held] = yield* query<{ readonly leaving: number }>`
			SELECT leaving FROM devices WHERE id = ${device}
		`;

		const wasRegistered = held?.leaving === 0;

		if (held === undefined) {
			// Only a Mac's own list names one that was never registered, and the web never sees a list. So from
			// there it is one that has gone, as on a second press, and nothing is asked of anybody.
			if (may !== "everything") {
				return { orders: [], wasRegistered };
			}

			if (yield* isFull(macs, device)) {
				return yield* refuse("removals.full");
			}
		}

		if (mac === undefined) {
			yield* leaves(device, now);
		}

		const orders = yield* Effect.forEach(macs, (each) => orderFor(each, { ask, device }, now));
		yield* letGo();

		return { orders, wasRegistered };
	});

/** Forgets each number that was asked for with long enough ago, and that no order is left of. */
export const forgetOldAsks = (now: number) => query`
	DELETE FROM asks WHERE until <= ${now} AND ask NOT IN (SELECT ask FROM orders)
`;

/** Writes down what a number was asked for with, and whether the person had that device then. */
const keepAsk = (
	{ ask, mac, device }: RemovalRequest,
	wasRegistered: boolean,
	now: number,
) => query`
	INSERT INTO asks (ask, device, mac, was_registered, until)
	VALUES (${ask}, ${device}, ${mac ?? null}, ${Number(wasRegistered)}, ${now + ASK_KEPT})
`;

/**
 * What this number was answered before, where it was for this device at this Mac or at every one: the call
 * came then, and its answer was lost. For anything else it is refused. The first answer stays the answer, whatever it was, or a
 * second try would take out a device that was added back in between.
 */
const answeredBefore = ({ ask, mac, device }: RemovalRequest) =>
	Effect.gen(function* () {
		const [asked] = yield* query<{
			readonly device: string;
			readonly mac: string | null;
			readonly wasRegistered: number;
		}>`
			SELECT device, mac, was_registered AS wasRegistered FROM asks WHERE ask = ${ask}
		`;

		if (asked === undefined) {
			return undefined;
		}

		if (asked.device !== device || asked.mac !== (mac ?? null)) {
			return yield* refuse("removal.ask_used");
		}

		return {
			orders: Array.from(
				yield* query<Order>`SELECT id, mac FROM orders WHERE ask = ${ask} ORDER BY rowid`,
			),
			wasRegistered: asked.wasRegistered !== 0,
		} satisfies Removals;
	});

/**
 * Removes a device, from one Mac where one is named and otherwise from the account and every Mac. Answers an
 * order for each Mac, and whether the person had the device.
 */
export const remove = Effect.fn("Connect.remove")(function* (
	by: BySignIn,
	asked: RemovalRequest,
	may: May,
) {
	const { ask, mac, device } = asked;
	const sockets = yield* Sockets;

	const { isAgain, ordered, answer } = yield* change(
		Effect.gen(function* () {
			yield* stillGood(by);
			const now = yield* Clock.currentTimeMillis;

			// The web is never shown a Mac's list, so it has no one Mac to take a device off.
			if (mac !== undefined && may !== "everything") {
				return yield* refuse("auth.not_allowed");
			}

			yield* forgetOldAsks(now);
			const answered = yield* answeredBefore(asked);

			if (answered !== undefined) {
				return { isAgain: true, ordered: [], answer: answered };
			}

			const macs = (yield* query<{ readonly id: string }>`
				SELECT id FROM devices WHERE kind = 'mac' AND leaving = 0 ORDER BY registered_at, id
			`).map(({ id }) => id);

			if (mac !== undefined && !macs.includes(mac)) {
				return yield* refuse("device.not_found");
			}

			const from = mac === undefined ? macs.filter((each) => each !== device) : [mac];
			const { orders, wasRegistered } = yield* removeFrom(from, asked, may, now);
			yield* keepAsk(asked, wasRegistered, now);

			return {
				isAgain: false,
				ordered: orders,
				answer: { orders: orders.map(asAnswered), wasRegistered } satisfies Removals,
			};
		}),
	);

	// The device may have been added back since then, so nothing is done to it again.
	if (isAgain) {
		return answer;
	}

	// It is written, and nothing after this may fail before every Mac that is connected was told.
	for (const { id, mac: at, isSent } of ordered) {
		if (isSent) {
			sockets.tell(at, sent({ id, ask, device }));
		}
	}

	if (mac === undefined) {
		for (const socket of sockets.under(macTag(device))) {
			close(socket, CLOSE.removed, REMOVED);
		}

		yield* closeWindowsOf(device);
	}

	return answer;
});

/**
 * A Mac's answer to a removal, whose signatures were checked. It finishes the order only when the `seen`
 * beside it stands as ours, so an old list put back can never be taken for one with the device gone.
 * Answers the `seen` we held before, and the order again if the Mac must answer once more. One that has
 * another number or device than its order changes nothing, and is answered with nothing.
 *
 * A Mac answers its orders in the order they were sent. So where it passed over one that was sent before
 * this, that one was lost, or couldn't be carried out: `isBehind`, and nothing more is sent on this
 * connection.
 */
export const answered = (mac: string, message: Removed) =>
	change(
		Effect.gen(function* () {
			const [asked] = yield* query<Wanted & { readonly isBehind: number }>`
				SELECT ask, device, answered_at IS NULL AND EXISTS (
					SELECT 1 FROM orders AS before
					WHERE before.mac = orders.mac AND before.answered_at IS NULL AND before.place < orders.place
				) AS isBehind
				FROM orders WHERE id = ${message.order} AND mac = ${mac}
			`;

			if (asked !== undefined && (asked.ask !== message.ask || asked.device !== message.device)) {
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
