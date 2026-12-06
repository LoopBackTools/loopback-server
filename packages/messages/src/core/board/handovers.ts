import { Clock, Context, Effect, Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { CANCEL_KEEP_MS } from "../../domain/limits.ts";
import { stored, transaction } from "../storage.ts";
import type { WaitFor } from "../waiting.ts";
import { Entries } from "./entries.ts";
import type { SealedPage } from "./keys.ts";
import { Host, Names } from "./names.ts";
import type { Threads } from "./threads.ts";

/**
 * What a board hands a blocking call whose caller may cancel it on another request, as a 2025-era MCP
 * client does: such a client goes on reading the call's stream and drops whatever the call answers,
 * so what the board handed the call in the moments before the cancel goes back to the name.
 *
 * Follows Loopback's own server (@loopbacktools/server 0.8.7), which takes a reply back per entry (`cancelCall`, with
 * `TAKE_BACK_WINDOW_MS`, in packages/server/src/core/space/operations.ts, and `takeBack` in
 * packages/server/src/core/space/store.ts). A board delivers by each name's cursor, not by entry, so
 * it keeps, for each call it handed something, the name and where the name's cursor stood before,
 * and a cancel of the call within the window moves the cursor back there, never on: what is handed
 * again is safe, what is skipped is not (docs/messages.md, "Claims": nothing addressed to a name is
 * ever skipped). A cancel the board hears before the call's look hands nothing over: the look finds
 * the call cancelled, and answers nothing.
 *
 * What it keeps of a call goes an hour after it was last written (`CANCEL_KEEP_MS`): whatever writes
 * a call lets go of those past it first, and sets the board's alarm for the hour's end, which lets go
 * of them too (`alarm` in operations.ts), so a board that hears no cancel and goes quiet keeps none
 * past it, as the server's one alarm, set for the earliest of all its jobs, does.
 */

/**
 * How long after a board hands a named call what reached its name a cancel of the call still takes
 * it back: 30 s, the server's `TAKE_BACK_WINDOW_MS`. It covers the race between the answer going down
 * the call's stream and the client's cancel coming in on a request of its own, which a client that
 * cancelled sends at once. A cancel later than that is of an answer the client may well have used.
 */
export const TAKE_BACK_WINDOW_MS = 30_000;

/** What a board handed a call: to which name, where its cursor stood before, and when. */
interface Handover {
	readonly name: string;
	readonly before: number;
	readonly at: number;
}

/** What the board keeps of the calls named for a cancel to reach (`call_handovers`). */
export class CallHandovers extends Context.Service<
	CallHandovers,
	{
		/** Whether the call `call` was cancelled. */
		readonly cancelled: (call: string) => Effect.Effect<boolean>;
		/** The call `call` was handed, at `at`, what moved `name`'s cursor on from `before`. */
		readonly handedOver: (
			call: string,
			handover: { readonly name: string; readonly before: number; readonly at: number },
		) => Effect.Effect<void>;
		/**
		 * The call `call` was cancelled at `at`, unless it was before: answers what it was handed, if
		 * anything.
		 */
		readonly cancel: (call: string, at: number) => Effect.Effect<Option.Option<Handover>>;
		/**
		 * Lets go of every call last written of at or before `before`, in ms since the epoch: answers
		 * when the oldest left was last written of, or `null` for none.
		 */
		readonly forget: (before: number) => Effect.Effect<number | null>;
	}
>()("loopback/messages/CallHandovers") {
	static readonly layer = Layer.effect(
		CallHandovers,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			return CallHandovers.of({
				cancelled: (call) =>
					sql`
						SELECT 1 FROM call_handovers WHERE call = ${call} AND cancelled_at IS NOT NULL
					`.pipe(
						Effect.map((rows) => rows.length > 0),
						stored,
					),
				handedOver: (call, { name, before, at }) =>
					sql`
						INSERT INTO call_handovers (call, name, cursor_before, handed_at, kept_at)
						VALUES (${call}, ${name}, ${before}, ${at}, ${at})
						ON CONFLICT (call) DO UPDATE SET
							name = excluded.name,
							cursor_before = excluded.cursor_before,
							handed_at = excluded.handed_at,
							kept_at = excluded.kept_at
					`.pipe(Effect.asVoid, stored),
				cancel: (call, at) =>
					Effect.gen(function* () {
						yield* sql`
							INSERT INTO call_handovers (call, cancelled_at, kept_at) VALUES (${call}, ${at}, ${at})
							ON CONFLICT (call) DO UPDATE SET
								cancelled_at = COALESCE(cancelled_at, excluded.cancelled_at),
								kept_at = excluded.kept_at
						`;

						const rows = yield* sql<{
							readonly name: string | null;
							readonly before: number | null;
							readonly at: number | null;
						}>`
							SELECT name, cursor_before AS before, handed_at AS at
							FROM call_handovers WHERE call = ${call}
						`;

						const [row] = rows;

						return row === undefined || row.name === null || row.before === null || row.at === null
							? Option.none<Handover>()
							: Option.some({ name: row.name, before: row.before, at: row.at });
					}).pipe(stored),
				forget: (before) =>
					Effect.andThen(
						sql`DELETE FROM call_handovers WHERE kept_at <= ${before}`.pipe(stored),
						sql<{ readonly oldest: number | null }>`
							SELECT MIN(kept_at) AS oldest FROM call_handovers
						`.pipe(
							Effect.map((rows) => rows[0]?.oldest ?? null),
							stored,
						),
					),
			});
		}),
	);
}

/**
 * The page a wait takes as `look` gives it, for the call `call` its edge named, if it did: a call
 * the board heard cancelled takes nothing, its page empty at the head; one that moves its name's
 * cursor on is kept as handed it, with where the cursor stood before, for a cancel to take back
 * (`takeBack`), letting go of what is past `CANCEL_KEEP_MS` first and setting the alarm for the hour's
 * end. Run it in a transaction.
 */
export const handingOver = Effect.fn("Board.handingOver")(function* (
	call: string | undefined,
	waitFor: WaitFor,
	look: (
		waitFor: WaitFor,
	) => Effect.Effect<SealedPage, never, Entries | Names | Threads | CallHandovers>,
) {
	if (call === undefined) {
		return yield* look(waitFor);
	}

	const handovers = yield* CallHandovers;
	const names = yield* Names;

	// Nothing comes after the head: a look from there takes nothing, and moves no cursor.
	if (yield* handovers.cancelled(call)) {
		return yield* look({ ...waitFor, after: yield* (yield* Entries).head });
	}

	const name = waitFor.name;
	const before = name === null ? 0 : yield* names.cursorOf(name);
	const page = yield* look(waitFor);

	if (name !== null && (yield* names.cursorOf(name)) > before) {
		const at = yield* Clock.currentTimeMillis;

		yield* handovers.forget(at - CANCEL_KEEP_MS);
		yield* handovers.handedOver(call, { name, before, at });
		yield* (yield* Host).arm(at + CANCEL_KEEP_MS);
	}

	return page;
});

/** What `takeBack` takes: the call, by its hash, as the core names it. */
export const TakeBackArguments = Schema.Struct({ call: Schema.String });

/**
 * The caller cancelled the call `call` on another request (`MessagesCore.cancelCall`): kept, so a
 * look of the call's that comes after takes nothing (`handingOver`), and what the board handed the
 * call at most `TAKE_BACK_WINDOW_MS` before goes back to its name, its cursor moved back to where it
 * stood, never on. Calls older than `CANCEL_KEEP_MS` are let go as it is kept, and the alarm is set
 * for its own hour's end.
 */
export const takeBack = Effect.fn("Board.takeBack")(function* ({
	call,
}: typeof TakeBackArguments.Type) {
	const handovers = yield* CallHandovers;
	const names = yield* Names;
	const host = yield* Host;

	return yield* transaction(
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;

			yield* handovers.forget(now - CANCEL_KEEP_MS);

			const handed = yield* handovers.cancel(call, now);

			yield* host.arm(now + CANCEL_KEEP_MS);

			if (Option.isSome(handed) && handed.value.at >= now - TAKE_BACK_WINDOW_MS) {
				yield* names.rewind(handed.value.name, handed.value.before);
			}

			return null;
		}),
	);
});
