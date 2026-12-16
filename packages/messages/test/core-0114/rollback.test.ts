import { describe, expect, it } from "@effect/vitest";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import {
	Boards as Boards0114,
	Claimed as Claimed0114,
	Page as Page0114,
	Posted as Posted0114,
} from "@loopbacktools/messages-0114/contract/schema";
import { messagesCoreOf } from "@loopbacktools/messages-0114/edge";
import { messagesCalls, StartedWait as StartedWait0114 } from "@loopbacktools/messages-0114/rpc";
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

/** The directory of `space`, in this code's object or 0.11.4's. */
const directoryOf = (code: "Directory" | "Directory0114", space: string) =>
	exports[code].getByName(space);

/** Moves the directory of `space` whole from one code's object to the other's, which starts on it. */
const moveDirectory = (
	space: string,
	from: "Directory" | "Directory0114",
	to: "Directory" | "Directory0114",
) =>
	Effect.promise(async () => {
		const tables = await runInDurableObject(directoryOf(from, space), (_directory, state) =>
			tablesIn(state),
		);

		await runInDurableObject(directoryOf(to, space), (_directory, state) => {
			replaceIn(state, tables);
		});
		await evictDurableObject(directoryOf(to, space));
	});

/** The names of the migrations `state`'s store has run, and of the tables it holds. */
const storeOf = (state: DurableObjectState) => ({
	migrations: state.storage.sql
		.exec<{ name: string }>("SELECT name FROM effect_sql_migrations")
		.toArray()
		.map(({ name }) => name),
	tables: state.storage.sql
		.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
		.toArray()
		.map(({ name }) => name),
});

/** The tables this release drops, which 0.11.4 never reads. */
const DROPPED: ReadonlySet<string> = new Set([
	"call_handovers",
	"cancelled_calls",
	"waiting_calls",
]);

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

	it.live(
		"runs on 0.11.4 with its workspace's directory, though both stores dropped their old tables",
		() =>
			Effect.gen(function* () {
				const space = freshSpace();
				holdAlarms(space);
				const ada = r2In(space, ADA);
				const bo = r2In(space, BO);
				yield* claimNow(ada, "b", "quiet");
				const atmos = yield* tokenVia(bo, "b", "atmos");
				yield* postVia(bo, { as: atmos, text: "For you", to: ["quiet"] });

				yield* moveBoard(space, "Board", "Board0114");
				yield* moveDirectory(space, "Directory", "Directory0114");
				yield* quieten("Board0114", space, "quiet");

				// 0.11.4 opens the board and writes on it, lapsing a name, then opens another board, which it
				// tells the directory of, and lists both.
				yield* answered(core0114().post(bo, { as: atmos, text: "Still here" }), Posted0114);
				const page = yield* answered(core0114().read(ada, { board: "b", after: 0 }), Page0114);
				expect(page.entries.filter((entry) => entry.kind === "lapsed")).toHaveLength(1);

				const claimed = yield* answered(
					core0114().claim(bo, { board: "c", name: "atmos" }),
					Claimed0114,
				);

				yield* answered(core0114().post(bo, { as: claimed.token, text: "Opened" }), Posted0114);
				const listed = yield* answered(core0114().boards(ada), Boards0114);
				expect(listed.boards.map(({ name }) => name)).toEqual(["b", "c"]);

				// Its wait tasks and its alarm run there too, which read the board's other tables.
				yield* answered(core0114().startWait(bo, { as: atmos }), StartedWait0114);
				yield* Effect.promise(() => runDurableObjectAlarm(objectOf("Board0114", space)));

				// Both stores are ones the drop had run on, and 0.11.4 left them so.
				const board = yield* Effect.promise(() =>
					runInDurableObject(objectOf("Board0114", space), (_board, state) => storeOf(state)),
				);

				const directory = yield* Effect.promise(() =>
					runInDurableObject(directoryOf("Directory0114", space), (_directory, state) =>
						storeOf(state),
					),
				);

				expect(board.migrations).toContain("drop_call_handovers");
				expect(directory.migrations).toContain("drop_cancelled_calls");
				expect([...board.tables, ...directory.tables].filter((name) => DROPPED.has(name))).toEqual(
					[],
				);

				// Forward again: this code lists the board 0.11.4 opened.
				yield* moveDirectory(space, "Directory0114", "Directory");
				expect(yield* Effect.promise(() => core().boards(ada))).toMatchObject({
					status: 200,
					body: { boards: [{ name: "b" }, { name: "c" }] },
				});
			}),
	);
});
