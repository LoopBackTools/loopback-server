import { describe, it } from "@effect/vitest";
import { runInDurableObject } from "cloudflare:test";
import { Effect, Schema } from "effect";
import { stubOf } from "../board.ts";
import { holdWorkspace } from "../clock.ts";
import {
	answered,
	boardIn,
	callerIn,
	core,
	postVia,
	readVia,
	recording,
	releaseVia,
	tokenVia,
	waitVia,
} from "../messages.ts";
import { ADA, BO } from "../board.ts";

// Run once as a test file of the core project on c3a56e7 (0.9.1), with `--silent=false`, its printed
// line saved as board-0.9.1.json. It builds the 0.9.1 histories the upgrade test loads, through c3a56e7's own operations, and
// prints every table of each board as JSON, its blobs base64, for the frozen fixture.

const SPACE = "fixture-091";

const dump = (board: string) =>
	Effect.promise(() =>
		runInDurableObject(stubOf(boardIn(SPACE, board)), (_board, state) => {
			const tables = state.storage.sql
				.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
				.toArray()
				.map(({ name }) => name)
				.filter((name) => !name.startsWith("_cf_") && !name.startsWith("sqlite_"));

			return Object.fromEntries(
				tables.map((table) => [
					table,
					state.storage.sql
						.exec(`SELECT * FROM "${table}"`)
						.toArray()
						.map((row) =>
							Object.fromEntries(
								Object.entries(row).map(([column, value]) => [
									column,
									// oxlint-disable-next-line @nkzw/no-instanceof -- a stored value is a string, a number, null or an ArrayBuffer, told apart for the blob by its class
									value instanceof ArrayBuffer
										? { base64: new Uint8Array(value).toBase64() }
										: value,
								]),
							),
						),
				]),
			);
		}),
	);

const briefly = () => recording(200, 100).wait;

describe("the 0.9.1 fixture", () => {
	it.live(
		"is built through 0.9.1's operations",
		() =>
			Effect.gen(function* () {
				holdWorkspace(SPACE, Date.UTC(2026, 11, 1, 12));
				const ada = callerIn(SPACE, ADA);
				const bo = callerIn(SPACE, BO);

				// The incident: implementer's cursor stays at 12 while alchemy's reply 13 reaches it.
				const implementer = yield* tokenVia(ada, "incident", "implementer"); // 1
				const atmos = yield* tokenVia(ada, "incident", "atmos"); // 2
				const alchemy = yield* tokenVia(bo, "incident", "alchemy"); // 3
				const x = yield* postVia(ada, { as: implementer, text: "X: the plan" }); // 4 opened, 5
				yield* postVia(ada, { as: atmos, text: "Y: a question", to: ["implementer"] }); // 6
				yield* waitVia(ada, { as: implementer }, briefly()); // cursor 6

				for (let index = 0; index < 6; index++) {
					yield* postVia(bo, { as: alchemy, text: `Z${index}: for everyone` }); // 7 to 12
				}

				yield* readVia(ada, { for: implementer }); // cursor 12
				yield* postVia(bo, { as: alchemy, thread: x.thread, text: "On X: done" }); // 13
				const filtered = yield* readVia(ada, { board: "incident", thread: "t6" });
				yield* waitVia(ada, { as: implementer, after: filtered.head }, briefly());

				// A name that only ever waited with a label, cursor 0; a stuck cursor shown 15 to 40.
				const labelled = yield* tokenVia(ada, "incident", "labelled"); // 14
				const stuck = yield* tokenVia(ada, "incident", "stuck"); // 15
				yield* readVia(ada, { for: stuck }); // stuck's cursor 15

				for (let index = 0; index < 26; index++) {
					yield* postVia(ada, {
						as: atmos,
						text: `To both ${index}`,
						to: ["labelled", "stuck"],
						labels: { state: "open" },
					});
				}

				yield* waitVia(ada, { as: labelled, label: "state=open" }, briefly());
				yield* waitVia(ada, { as: stuck, label: "state=open" }, briefly());
				yield* waitVia(ada, { as: stuck, after: 40 }, briefly());

				// Participants: implementer starts P, alchemy replies, implementer replies.
				const p = yield* postVia(ada, { as: implementer, text: "P: participants" });
				yield* postVia(bo, { as: alchemy, thread: p.thread, text: "alchemy on P" });
				yield* postVia(ada, { as: implementer, thread: p.thread, text: "implementer on P" });

				// A reply written after a claim reaches the holder of that moment.
				const holder = yield* tokenVia(bo, "incident", "holder");
				const h = yield* postVia(ada, { as: atmos, text: "H: to be held" });
				yield* answered(core().claim(bo, { as: holder, thread: h.thread }), Schema.Unknown);
				yield* postVia(ada, { as: implementer, thread: h.thread, text: "while held" });
				yield* releaseVia(bo, { as: holder, thread: h.thread });

				// A released name keeps what it is owed; a removed entry owes nothing.
				const leaver = yield* tokenVia(bo, "incident", "leaver");
				yield* postVia(ada, { as: atmos, text: "For the leaver", to: ["leaver"] });
				yield* releaseVia(bo, { as: leaver });
				const gone = yield* postVia(ada, { as: atmos, text: "Removed", to: ["implementer"] });
				yield* answered(core().removeEntry(ada, "incident", gone.seq), Schema.Null);

				// A name addressed and never claimed; a name at the head.
				yield* postVia(ada, { as: atmos, text: "For a name never claimed", to: ["nobody"] });
				const caught = yield* tokenVia(ada, "incident", "caught");
				yield* postVia(ada, { as: atmos, text: "For caught", to: ["caught"] });
				yield* readVia(ada, { for: caught });

				// A board with no names: nothing but its opening, as a board's first post opens it, written
				// by a name released at once.
				const once = yield* tokenVia(ada, "nameless", "once");
				yield* postVia(ada, { as: once, text: "For everyone" });
				yield* releaseVia(ada, { as: once });

				const incident = yield* dump("incident");
				const nameless = yield* dump("nameless");

				// oxlint-disable-next-line no-console -- the fixture is read from this line of the run's output
				console.log(`FIXTURE091 ${JSON.stringify({ incident, nameless })}`);
			}),
		60_000,
	);
});
