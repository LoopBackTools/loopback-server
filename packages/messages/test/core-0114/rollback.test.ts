import { describe, expect, it } from "@effect/vitest";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import {
	Page as Page0114,
	Posted as Posted0114,
} from "@loopbacktools/messages-0114/contract/schema";
import { messagesCoreOf } from "@loopbacktools/messages-0114/edge";
import { messagesCalls } from "@loopbacktools/messages-0114/rpc";
import { Effect } from "effect";
import { boardName } from "../../src/core/rpc.ts";
import { NAME_LEASE_MS } from "../../src/domain/limits.ts";
import { ADA, BO } from "../core/board.ts";
import { holdAlarms } from "../core/clock.ts";
import { answered, core, freshSpace, postVia, TEST_CALLER, tokenVia } from "../core/messages.ts";
import { claimNow, r2In } from "../core/owed.ts";
import { replaceIn, tablesIn } from "../core/tables.ts";

/**
 * A rollback to 0.11.4, which production runs before this code, and a roll forward again, on real
 * code: a board this code wrote, its newer migrations recorded, is moved into 0.11.4's own Board of
 * the same name; 0.11.4's core reads and writes there; and the board is moved back.
 */

/** 0.11.4's core over 0.11.4's stores, as 0.11.4's own edge calls it. */
const core0114 = () => messagesCalls(messagesCoreOf(env.MESSAGES_CORE_0114), TEST_CALLER);

/** Which code's object a board is: this code's, or 0.11.4's. */
type Code = "Board" | "Board0114";

const objectOf = (code: Code, space: string) => exports[code].getByName(boardName(space, "b"));

/** Moves the board `b` of `space` whole from one code's object to the other's, which starts on it. */
const moveBoard = (space: string, from: Code, to: Code) =>
	Effect.promise(async () => {
		const tables = await runInDurableObject(objectOf(from, space), (_board, state) =>
			tablesIn(state),
		);

		await runInDurableObject(objectOf(to, space), (_board, state) => {
			replaceIn(state, tables);
		});
		await evictDurableObject(objectOf(to, space));
	});

/** Leaves the name `name` last heard from a lease ago, as one whose agent stopped is. */
const quieten = (code: Code, space: string, name: string) =>
	Effect.promise(() =>
		runInDurableObject(objectOf(code, space), (_board, state) => {
			state.storage.sql.exec(
				"UPDATE names SET heard_at = heard_at - ? WHERE name = ?",
				NAME_LEASE_MS,
				name,
			);
		}),
	);

describe("a board rolled back to 0.11.4 and forward again", () => {
	it.live("reads a lapse this code wrote as 0.11.4's own, and one 0.11.4 wrote after it", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			holdAlarms(space);
			const ada = r2In(space, ADA);
			const bo = r2In(space, BO);
			yield* claimNow(ada, "b", "quiet");
			yield* claimNow(ada, "b", "later");
			const atmos = yield* tokenVia(bo, "b", "atmos");
			const asked = yield* postVia(bo, { as: atmos, text: "For you", to: ["quiet"] });
			yield* quieten("Board", space, "quiet");

			/** What this code's core says beside each lapse on the board, by its holder. */
			const lapses = Effect.promise(async () => {
				const answer = await core().read(ada, { board: "b", after: 0 });

				if (answer.status !== 200 || !("entries" in answer.body)) {
					throw new Error(`No page: ${JSON.stringify(answer)}`);
				}

				return answer.body.entries.flatMap((entry) =>
					entry.kind === "lapsed" ? [[entry.holder, answer.lapses?.[String(entry.seq)]]] : [],
				);
			});

			const told = ["quiet", { waiting: 1, leaseMs: NAME_LEASE_MS }];
			expect(yield* lapses).toEqual([told]);

			// Rolled back: 0.11.4 runs the board, reads the lapse by its strict schemas, and writes on.
			yield* moveBoard(space, "Board", "Board0114");
			yield* quieten("Board0114", space, "later");

			const posted = yield* answered(
				core0114().post(bo, { as: atmos, thread: asked.thread, text: "Still here" }),
				Posted0114,
			);

			const page = yield* answered(core0114().read(ada, { board: "b", after: 0 }), Page0114);
			expect(page.entries.at(-1)).toMatchObject({ kind: "reply", seq: posted.seq });
			expect(
				page.entries.flatMap((entry) =>
					entry.kind === "lapsed" ? [[entry.key, entry.holder, entry.epoch]] : [],
				),
			).toEqual([
				["name:quiet", "quiet", 1],
				["name:later", "later", 1],
			]);

			// Forward again: 0.11.4's lapse says nothing of what was waiting, and this code's still does.
			yield* moveBoard(space, "Board0114", "Board");
			expect(yield* lapses).toEqual([told, ["later", undefined]]);
		}),
	);
});
