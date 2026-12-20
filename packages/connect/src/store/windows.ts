import { Clock, Effect, Option, Predicate, Schema } from "effect";
import type { Window, WindowOpened } from "../contract/index.ts";
import { CLOSE } from "../contract/index.ts";
import { hex, randomHex, sha256 } from "../domain/bytes.ts";
import { MESSAGE_MAX, MESSAGES_EACH, WINDOW_OPEN, WINDOWS_MAX } from "../domain/limits.ts";
import { refuse } from "../domain/refusals.ts";
import type { BySignIn } from "./calls.ts";
import { stillGood } from "./ended.ts";
import { close, send, Sockets } from "./sockets.ts";
import { change, query } from "./storage.ts";

/**
 * Pairing windows. What passes between the two sides is for them alone: it is counted and measured here,
 * and never read, logged or kept, but for one message that waits for the side that hasn't come yet.
 */

type Seat = "holder" | "joiner";

const other = (seat: Seat): Seat => (seat === "holder" ? "joiner" : "holder");

const tagFor = (window: string, seat: Seat) => `window:${window}:${seat}`;

/** The window and the side a socket's tag names, for a pairing window's socket. */
const readTag = (tag: string): { readonly window: string; readonly seat: Seat } | undefined => {
	const [, window, seat] = /^window:([0-9a-f]{32}):(holder|joiner)$/.exec(tag) ?? [];

	return window === undefined || (seat !== "holder" && seat !== "joiner")
		? undefined
		: { window, seat };
};

const ENDED = "The pairing window's time is up.";
const LEFT = "The other side left.";
const UNREADABLE = "That message couldn't be taken.";

const seatHash = (seat: string) =>
	Effect.promise(async () => hex(await sha256(new Uint8Array(new TextEncoder().encode(seat)))));

/** The windows that are open. */
export const windowsListed = () =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis;

		const rows = yield* query<{
			readonly id: string;
			readonly holder: string;
			readonly closesAt: number;
			readonly joined: number;
		}>`
			SELECT id, holder, closes_at AS closesAt, joined_by IS NOT NULL AS joined FROM windows
			WHERE closes_at > ${now} ORDER BY closes_at, id
		`;

		return rows.map((row): Window => ({
			id: row.id,
			holder: row.holder,
			closesAt: new Date(row.closesAt).toISOString(),
			joined: row.joined !== 0,
		}));
	});

/**
 * Opens a window for one of the person's devices, by one of their sign-ins, and answers the seat only its
 * holder is given.
 */
export const openWindow = Effect.fn("Connect.openWindow")(function* (by: BySignIn, holder: string) {
	const id = randomHex(16);
	const seat = randomHex(32);
	const hash = yield* seatHash(seat);

	return yield* change(
		Effect.gen(function* () {
			yield* stillGood(by);
			const closesAt = (yield* Clock.currentTimeMillis) + WINDOW_OPEN;

			const [held] = yield* query`SELECT 1 FROM devices WHERE id = ${holder} AND leaving = 0`;

			if (held === undefined) {
				return yield* refuse("device.not_found");
			}

			if ((yield* windowsListed()).length >= WINDOWS_MAX) {
				return yield* refuse("windows.full");
			}

			yield* query`
				INSERT INTO windows (id, holder, seat, closes_at, opened_by)
				VALUES (${id}, ${holder}, ${hash}, ${closesAt}, ${by.signIn})
			`;

			return { id, seat, closesAt: new Date(closesAt).toISOString() } satisfies WindowOpened;
		}),
	);
});

/** Hangs up on whoever is still in a window that is over, and tells them why. */
const hangUp = (window: string, code: number, reason: string) =>
	Effect.map(Sockets, (sockets) => {
		for (const seat of ["holder", "joiner"] as const) {
			for (const socket of sockets.under(tagFor(window, seat))) {
				close(socket, code, reason);
			}
		}
	});

/** Ends a window for good: it is forgotten, and whoever is still in it is told why. */
const end = (window: string, code: number, reason: string) =>
	Effect.andThen(query`DELETE FROM windows WHERE id = ${window}`, hangUp(window, code, reason));

/**
 * Forgets each window that a sign-in opened or took a place in, and answers them. Once that is written,
 * whoever is in one is to be hung up on (`hangUpOn`).
 */
export const forgetWindowsBy = (signIn: string) => query<{ readonly id: string }>`
	DELETE FROM windows
	WHERE opened_by = ${signIn} OR held_by = ${signIn} OR joined_by = ${signIn}
	RETURNING id
`;

/** Hangs up on both sides of windows that were forgotten. */
export const hangUpOn = (windows: ReadonlyArray<{ readonly id: string }>) =>
	Effect.forEach(windows, ({ id }) => hangUp(id, CLOSE.left, LEFT), { discard: true });

/** Closes a removed device's windows. */
export const closeWindowsOf = (holder: string) =>
	Effect.gen(function* () {
		const rows = yield* query<{ readonly id: string }>`
			SELECT id FROM windows WHERE holder = ${holder}
		`;

		yield* Effect.forEach(rows, ({ id }) => end(id, CLOSE.left, LEFT));
	});

/** Closes every window whose time is up. */
export const endWindows = (now: number) =>
	Effect.gen(function* () {
		const rows = yield* query<{ readonly id: string }>`
			SELECT id FROM windows WHERE closes_at <= ${now}
		`;

		yield* Effect.forEach(rows, ({ id }) => end(id, CLOSE.ended, ENDED));
	});

/**
 * Takes one side's place in a window, by one of the person's sign-ins, and answers its socket. With the
 * seat it is the holder, once; without it, the joiner, once. Nobody is told which of the two was taken.
 */
export const pair = Effect.fn("Connect.pair")(function* (
	by: BySignIn,
	window: string,
	seat: string | undefined,
) {
	const sockets = yield* Sockets;
	const hash = seat === undefined ? undefined : yield* seatHash(seat);

	return yield* change(
		Effect.gen(function* () {
			yield* stillGood(by);

			const [row] = yield* query<{
				readonly seat: string;
				readonly closesAt: number;
				readonly held: number;
				readonly joined: number;
				readonly waiting: string | null;
			}>`
				SELECT seat, closes_at AS closesAt, held_by IS NOT NULL AS held,
					joined_by IS NOT NULL AS joined, waiting
				FROM windows WHERE id = ${window}
			`;

			if (row === undefined) {
				return yield* refuse("not_found");
			}

			const side: Seat = hash === undefined ? "joiner" : "holder";
			const taken = side === "holder" ? row.held !== 0 || row.seat !== hash : row.joined !== 0;

			if (taken || row.closesAt <= (yield* Clock.currentTimeMillis)) {
				return yield* refuse("window.closed");
			}

			yield* side === "holder"
				? query`UPDATE windows SET held_by = ${by.signIn}, waiting = NULL WHERE id = ${window}`
				: query`UPDATE windows SET joined_by = ${by.signIn}, waiting = NULL WHERE id = ${window}`;

			const { client, ours } = sockets.accept(tagFor(window, side));
			ours.serializeAttachment(0);

			// What the other side sent before this one came: nobody else could have left it.
			if (row.waiting !== null) {
				send(ours, row.waiting);
			}

			return client;
		}),
	);
});

const Sent = Schema.decodeUnknownOption(Schema.Number);

/** Passes one side's message to the other as it came, or ends the window if it can't be one. */
export const passOn = (socket: WebSocket, tag: string, message: string | ArrayBuffer) =>
	Effect.gen(function* () {
		const at = readTag(tag);

		if (at === undefined) {
			return false;
		}

		const { window, seat } = at;
		const sockets = yield* Sockets;
		const now = yield* Clock.currentTimeMillis;

		const [row] = yield* query<{ readonly closesAt: number; readonly waiting: number }>`
			SELECT closes_at AS closesAt, waiting IS NOT NULL AS waiting FROM windows WHERE id = ${window}
		`;

		if (row === undefined) {
			close(socket, CLOSE.left, LEFT);

			return true;
		}

		if (row.closesAt <= now) {
			yield* end(window, CLOSE.ended, ENDED);

			return true;
		}

		const sent = Sent(socket.deserializeAttachment());
		const count = Option.getOrElse(sent, () => MESSAGES_EACH) + 1;
		const [to] = sockets.under(tagFor(window, other(seat)));

		const taken =
			Predicate.isString(message) &&
			new TextEncoder().encode(message).length <= MESSAGE_MAX &&
			count <= MESSAGES_EACH &&
			(to !== undefined || row.waiting === 0);

		if (!taken) {
			close(socket, CLOSE.unreadable, UNREADABLE);
			yield* end(window, CLOSE.left, LEFT);

			return true;
		}

		socket.serializeAttachment(count);

		if (to === undefined) {
			yield* query`UPDATE windows SET waiting = ${message} WHERE id = ${window}`;
		} else {
			send(to, message);
		}

		return true;
	});

/** One side left, so the window is over. */
export const leftWindow = (tag: string) =>
	Effect.gen(function* () {
		const at = readTag(tag);

		if (at !== undefined) {
			yield* end(at.window, CLOSE.left, LEFT);
		}
	});
