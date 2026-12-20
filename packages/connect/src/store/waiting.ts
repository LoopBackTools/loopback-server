import { Clock, Context, Effect } from "effect";
import { TELL_FOR, TOLD_KEPT, WAITING_AN_HOUR, WAITING_MAX } from "../domain/limits.ts";
import { refuseFor } from "../domain/refusals.ts";
import { EVENTS } from "../log/index.ts";
import { stillTheirs } from "./macs.ts";
import { dueOnceDone, outside, start, waitAfter } from "./outside.ts";
import { PhoneUnavailable } from "./ports.ts";
import type { Phone } from "./ports.ts";
import { change, query } from "./storage.ts";

/**
 * "Something needs you": what waits for the person on each of their Macs, by an id that only the Mac
 * understands. Their phone is told once, and told again when it was settled. Nothing about what it is
 * ever comes here, so nothing about it can leave.
 */

/** The deployment's way to the person's phone, if it has one. */
export class PersonsPhone extends Context.Service<
	PersonsPhone,
	{ readonly port: Phone | undefined }
>()("loopback/connect/PersonsPhone") {}

/** How long a Mac is told to wait, in seconds, when too much waits for the person already. */
const WHILE_FULL = 60;

const HOUR = 3_600_000;

interface WaitingRow {
	readonly mac: string;
	readonly id: string;
	readonly stage: "telling" | "told" | "settling";
	/** Whether the phone may have heard of it. */
	readonly begun: number;
	/** Goes up with every change of `stage`, so what came of an earlier one is known. */
	readonly turn: number;
	readonly tries: number;
	readonly until: number;
}

/** Puts one at another stage, to be seen to from now. */
const put = (mac: string, id: string, stage: WaitingRow["stage"], now: number) =>
	query`
		UPDATE waiting SET stage = ${stage}, turn = turn + 1, due_at = ${now}, tries = 0,
			until = ${now + TELL_FOR}
		WHERE mac = ${mac} AND id = ${id}
	`;

/** Forgets what is counted no more: what was new an hour ago. */
export const forgetOldNews = (now: number) =>
	query`DELETE FROM waiting_new WHERE at <= ${now - HOUR}`;

/** Counts one more new thing of a Mac's, which is refused where it had its hour's worth already. */
const countNew = (mac: string, now: number) =>
	Effect.gen(function* () {
		yield* forgetOldNews(now);

		const made = yield* query<{ readonly at: number }>`
			SELECT at FROM waiting_new WHERE mac = ${mac} ORDER BY at
		`;

		const [first] = made;

		if (first !== undefined && made.length >= WAITING_AN_HOUR) {
			return yield* refuseFor("rate.limited", (first.at + HOUR - now) / 1000);
		}

		yield* query`INSERT INTO waiting_new (mac, at) VALUES (${mac}, ${now})`;

		return undefined;
	});

/** Something on a Mac needs the person. Said twice, it is the same thing. */
export const needsPerson = (mac: string, id: string) =>
	Effect.gen(function* () {
		const { port } = yield* PersonsPhone;

		if (port === undefined) {
			return;
		}

		yield* change(
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				yield* stillTheirs(mac);

				const held = yield* query<Pick<WaitingRow, "id" | "stage">>`
					SELECT id, stage FROM waiting WHERE mac = ${mac}
				`;

				const same = held.find((row) => row.id === id);

				if (same !== undefined && same.stage !== "settling") {
					return;
				}

				if (same === undefined && held.length >= WAITING_MAX) {
					yield* refuseFor("rate.limited", WHILE_FULL);
				}

				// One settled a moment ago is new too, or settling and asking in turn would never end.
				yield* countNew(mac, now);

				if (same !== undefined) {
					yield* put(mac, id, "telling", now);

					return;
				}

				yield* query`
					INSERT INTO waiting (mac, id, stage, due_at, until)
					VALUES (${mac}, ${id}, 'telling', ${now}, ${now + TELL_FOR})
				`;
			}),
		);
	});

/** Settles what waits on a Mac, of one id or of every one. What no phone heard of is only dropped. */
const settling = (mac: string, id: string | undefined, now: number) =>
	Effect.gen(function* () {
		yield* query`
			DELETE FROM waiting WHERE mac = ${mac} AND id = COALESCE(${id ?? null}, id) AND begun = 0
		`;

		const told = yield* query<Pick<WaitingRow, "id">>`
			SELECT id FROM waiting
			WHERE mac = ${mac} AND id = COALESCE(${id ?? null}, id) AND stage <> 'settling'
		`;

		for (const row of told) {
			yield* put(mac, row.id, "settling", now);
		}
	});

/** It no longer needs them. */
export const settled = (mac: string, id: string) =>
	change(Effect.flatMap(Clock.currentTimeMillis, (now) => settling(mac, id, now)));

/** Settles everything that waits on a Mac, which is going. */
export const settleAll = (mac: string, now: number) => settling(mac, undefined, now);

/** The sign-ins that registered the person's phones, but for phones that are being removed. */
const phonesSignIns = Effect.map(
	query<{ readonly signIn: string }>`
		SELECT DISTINCT sign_in AS signIn FROM devices
		WHERE kind <> 'mac' AND leaving = 0 ORDER BY sign_in
	`,
	(rows) => rows.map(({ signIn }) => signIn),
);

/** Tells the phone what a row's stage asks, or finds that it can't be told now. */
const told = (port: Phone | undefined, { mac, id, stage }: WaitingRow) =>
	Effect.gen(function* () {
		const [of] = yield* query<{ readonly person: string; readonly by: string | null }>`
			SELECT id AS person, (SELECT sign_in FROM devices WHERE id = ${mac}) AS "by"
			FROM person WHERE erased_until IS NULL
		`;

		if (port === undefined || of === undefined) {
			return yield* new PhoneUnavailable();
		}

		const { person, by } = of;
		const signIns = yield* phonesSignIns;

		return yield* outside(
			"phone",
			// What waits on a Mac is settled as it is removed, so one that has gone has nothing to tell.
			stage === "settling" || by === null
				? port.settled({ person, mac, id })
				: port.waiting({ person, signIns, by, mac, id }),
			() => new PhoneUnavailable(),
		);
	});

/** Writes down what came of telling the phone, if nothing else was asked of the row meanwhile. */
const written = ({ mac, id, stage, turn, tries, until }: WaitingRow, done: boolean) =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis;
		// The last try is as the time is up, however long the wait before it would have been.
		const next = Math.min(now + waitAfter(tries), until);
		const over = done ? stage === "settling" : now >= until;

		if (!over) {
			yield* query`
				UPDATE waiting SET stage = ${done ? "told" : stage}, tries = ${done ? 0 : tries + 1},
					due_at = ${done ? now + TOLD_KEPT : next}
				WHERE mac = ${mac} AND id = ${id} AND turn = ${turn}
			`;

			return;
		}

		const dropped = yield* query`
			DELETE FROM waiting WHERE mac = ${mac} AND id = ${id} AND turn = ${turn} RETURNING id
		`;

		if (!done && dropped.length > 0) {
			yield* Effect.logError("The person's phone couldn't be told something for an hour").pipe(
				Effect.annotateLogs({ event: EVENTS.phoneUntold }),
			);
		}
	});

/** What telling the phone of one that waits goes by, while it is under way. */
const callOf = ({ mac, id }: Pick<WaitingRow, "mac" | "id">) => `waiting ${mac} ${id}`;

/** When each one is next to be seen to. */
export const waitingNext = Effect.flatMap(
	query<Pick<WaitingRow, "mac" | "id"> & { readonly at: number }>`
		SELECT mac, id, due_at AS at FROM waiting
	`,
	(rows) => dueOnceDone(rows.map((row) => ({ name: callOf(row), at: row.at }))),
);

/** Has the phone told everything that is due. */
export const runWaiting = Effect.fn("Connect.waiting")(function* (now: number) {
	const { port } = yield* PersonsPhone;
	yield* query`DELETE FROM waiting WHERE stage = 'told' AND due_at <= ${now}`;

	// Written before the phone is asked, so one it may have heard of is never only dropped.
	const due = yield* query<WaitingRow>`
		UPDATE waiting SET begun = 1 WHERE due_at <= ${now}
		RETURNING mac, id, stage, begun, turn, tries, until
	`;

	yield* Effect.forEach(
		due,
		(row) =>
			start(
				callOf(row),
				told(port, row).pipe(
					Effect.as(true),
					Effect.catchTag("PhoneUnavailable", () => Effect.succeed(false)),
					Effect.flatMap((done) => written(row, done)),
				),
			),
		{ discard: true },
	);
});
