import { describe, expect, it } from "vitest";
import { breaking, checkModel } from "./check.ts";
import type { Caller, Found } from "./check.ts";

/**
 * What PromptReplay.tla finds, for the core as it is and for each design it tries. Each promise kept
 * is also shown broken, by the same run on a design or a model that lacks what keeps it, so no check
 * here passes for want of a way to fail. A break the core has is pinned to its steps, the shortest the
 * checker found, so a model that drifts from what it found says so. See README.md.
 */

/** The mod's prompt for the call, in the first turn. */
const PROMPT_1: Caller = ["prompt1", 1, "p1"];

/** The mod's prompt for the same call, in the second turn. */
const PROMPT_2: Caller = ["prompt2", 2, "p2"];

/** A settings hook's call for it, which names no prompt, in the first turn. */
const HOOK_1: Caller = ["hook1", 1, "none"];

/** A settings hook's call for it, in the second turn. */
const HOOK_2: Caller = ["hook2", 2, "none"];

/** Every promise kept, over however many states. */
const KEPT = { kept: true } as const;

/** `promise` broken, by these steps. */
const breaks = (promise: string, steps: ReadonlyArray<string>): Found => ({
	broken: promise,
	steps,
});

/** `promise` broken, by whichever steps. */
const broken = (promise: string) => ({ broken: promise });

describe("the core as it is", () => {
	it("lets a call run at all", () => {
		expect(checkModel({ callers: [PROMPT_1], promises: ["NobodyRuns"] })).toEqual(
			breaks("NobodyRuns", ["Ask", "Arrive", "PersonDecides", "ServerTakes", "ServerHands"]),
		);
	});

	it("asks a prompt once in its turn, runs one call on its Allow, and hands over nothing voided, however its requests fare", () => {
		expect(
			checkModel({
				callers: [PROMPT_1],
				promises: ["NotAskedTwice", "OneAllowOneRun", "NothingLate"],
				sends: 3,
			}),
		).toMatchObject(KEPT);
	});

	// One request each: two each keeps it too, in about a minute (README.md).
	it("runs one call on an Allow when two prompts ask at once, or a prompt and a settings hook", () => {
		expect(
			checkModel({
				callers: [PROMPT_1, ["prompt1b", 1, "p1b"]],
				promises: ["OneAllowOneRun"],
				sends: 1,
			}),
		).toMatchObject(KEPT);

		expect(
			checkModel({ callers: [PROMPT_1, HOOK_1], promises: ["OneAllowOneRun"], sends: 1 }),
		).toMatchObject(KEPT);
	});

	it("runs two settings hooks' calls on one Allow, as before prompt ids (docs/agent-tools.md)", () => {
		expect(
			checkModel({ callers: [HOOK_1, ["hook1b", 1, "none"]], promises: ["OneAllowOneRun"] }),
		).toEqual(
			breaks("OneAllowOneRun", [
				"Ask",
				"Arrive",
				"Ask",
				"Arrive",
				"PersonDecides",
				"ServerTakes",
				"ServerTakes",
				"ServerHands",
				"ServerHands",
			]),
		);
	});

	it("keeps each turn's prompts to that turn: one call on an Allow, none on an earlier turn's, nothing voided handed over", () => {
		expect(
			checkModel({
				callers: [PROMPT_1, PROMPT_2],
				promises: ["OneAllowOneRun", "NoStaleRun", "NothingLate"],
				asks: 2,
			}),
		).toMatchObject(KEPT);
	});

	it("runs one call on an Allow however late the last turn's Stop, a prompt's and a settings hook's", () => {
		expect(
			checkModel({ callers: [PROMPT_2, HOOK_2], promises: ["OneAllowOneRun"], sends: 1 }),
		).toMatchObject(KEPT);
	});

	it("asks the next turn's prompt once, however late the last turn's Stop", () => {
		expect(
			checkModel({ callers: [PROMPT_1, PROMPT_2], promises: ["NotAskedTwice"], asks: 2 }),
		).toMatchObject(KEPT);
	});

	describe("can't tell a late call or a late Stop from the next turn's, as it has no turn's id", () => {
		it("leaves a prompt open when a call first reaches it after its turn's Stop", () => {
			expect(checkModel({ callers: [PROMPT_1], promises: ["NoLeftoverAsk"], sends: 3 })).toEqual(
				breaks("NoLeftoverAsk", ["Ask", "EndTurn", "StopReaches", "Arrive"]),
			);
		});

		it("closes the next turn's prompt when the last turn's Stop is late", () => {
			expect(checkModel({ callers: [PROMPT_1, PROMPT_2], promises: ["NoWrongEnd"] })).toEqual(
				breaks("NoWrongEnd", ["EndTurn", "Ask", "Arrive", "StopReaches"]),
			);
		});

		it("so refuses that prompt's next try as over", () => {
			expect(checkModel({ callers: [PROMPT_1, PROMPT_2], promises: ["NoWrongRefusal"] })).toEqual(
				breaks("NoWrongRefusal", ["EndTurn", "Ask", "Ask", "Arrive", "StopReaches", "Arrive"]),
			);
		});

		it("runs the next turn's settings hook call on the last turn's Allow, before that turn's Stop", () => {
			expect(checkModel({ callers: [PROMPT_1, HOOK_2], promises: ["NoStaleRun"] })).toEqual(
				breaks("NoStaleRun", [
					"Ask",
					"Arrive",
					"PersonDecides",
					"EndTurn",
					"Ask",
					"Arrive",
					"ServerTakes",
					"ServerHands",
				]),
			);
		});
	});
});

describe("the core before 0.8.1, without each of its fixes", () => {
	/** The model with every call's first request reaching the server before its turn's Stop. */
	const seenFirst = breaking([
		String.raw`/\ wire[c] > 0 /\ wire' = [wire EXCEPT ![c] = @ - 1]`,
		String.raw`/\ (TurnOf[c] \notin ended \/ IdOf[c] \in seen) /\ wire[c] > 0 /\ wire' = [wire EXCEPT ![c] = @ - 1]`,
	]);

	it("refusing an ended prompt's try: no prompt left open by a late repeat, as /exit sends one, or asked twice", () => {
		const late = { callers: [PROMPT_1], promises: ["NoLeftoverAsk"], sends: 3, model: seenFirst };
		expect(checkModel(late)).toMatchObject(KEPT);
		expect(checkModel({ ...late, refuse: "no" })).toMatchObject(broken("NoLeftoverAsk"));

		expect(
			checkModel({ callers: [PROMPT_1, PROMPT_2], promises: ["NotAskedTwice"], refuse: "no" }),
		).toMatchObject(broken("NotAskedTwice"));
	});

	it("markDelivered refusing a voided reply: none handed over", () => {
		expect(
			checkModel({ callers: [PROMPT_1], promises: ["NothingLate"], sends: 3, checkVoid: false }),
		).toEqual(
			breaks("NothingLate", [
				"Ask",
				"Arrive",
				"PersonDecides",
				"ServerTakes",
				"EndTurn",
				"StopReaches",
				"ServerHands",
			]),
		);
	});

	it("an ended prompt's decision spent: no settings hook's call runs on the Allow the prompt took", () => {
		expect(
			checkModel({
				callers: [PROMPT_2, HOOK_2],
				promises: ["OneAllowOneRun"],
				sends: 1,
				forget: "none",
			}),
		).toEqual(
			breaks("OneAllowOneRun", [
				"EndTurn",
				"Ask",
				"Arrive",
				"Ask",
				"Arrive",
				"PersonDecides",
				"ServerTakes",
				"ServerTakes",
				"ServerHands",
				"StopReaches",
				"ServerHands",
			]),
		);
	});
});

describe("turn ids: the mod names its turn in its calls and in Stop (TurnIds, Refuse turn)", () => {
	const turnIds = { refuse: "turn", turnIds: true, asks: 2 } as const;

	it("keeps every promise for the mod's prompts, however late Stop or a call", () => {
		expect(
			checkModel({
				callers: [PROMPT_1, PROMPT_2],
				promises: ["NoWrongEnd", "NoLeftoverAsk", "NoWrongRefusal", "NotAskedTwice", "NoStaleRun"],
				...turnIds,
			}),
		).toMatchObject(KEPT);
	});

	it("can't keep them for a settings hook's call, which names no turn", () => {
		const late = { callers: [PROMPT_1, HOOK_2], ...turnIds } as const;
		expect(checkModel({ ...late, promises: ["NoWrongEnd"] })).toMatchObject(broken("NoWrongEnd"));

		expect(checkModel({ ...late, promises: ["NoLeftoverAsk"] })).toMatchObject(
			broken("NoLeftoverAsk"),
		);

		expect(checkModel({ ...late, promises: ["NoStaleRun"] })).toMatchObject(broken("NoStaleRun"));
	});
});

describe("refusing every id once a Stop has come (Refuse all)", () => {
	it("refuses the next turn's prompt", () => {
		expect(
			checkModel({ callers: [PROMPT_1, PROMPT_2], promises: ["NoWrongRefusal"], refuse: "all" }),
		).toMatchObject(broken("NoWrongRefusal"));
	});
});

describe("each promise kept can break", () => {
	it("NotAskedTwice, without the replay of a prompt's decision (answeredFor)", () => {
		const noReplay = breaking(["ELSE Answered(k)", "ELSE {}"]);

		expect(
			checkModel({ callers: [PROMPT_1], promises: ["NotAskedTwice"], sends: 3, model: noReplay }),
		).toMatchObject(broken("NotAskedTwice"));
	});

	it("OneAllowOneRun, without the check of who took a decision (decidedFor)", () => {
		const noSpent = breaking([String.raw`(a.taken /\ a.to # k)`, "FALSE"]);

		expect(
			checkModel({ callers: [PROMPT_1, HOOK_1], promises: ["OneAllowOneRun"], model: noSpent }),
		).toMatchObject(broken("OneAllowOneRun"));
	});

	it("OneAllowOneRun and NoStaleRun, with every call taken for one prompt's", () => {
		const onePrompt = breaking(
			["LET k == IdOf[c]", 'LET k == "p1"'],
			["LET a == asks[w.a]\n        k == IdOf[w.c]", 'LET a == asks[w.a]\n        k == "p1"'],
		);

		expect(
			checkModel({
				callers: [PROMPT_1, ["prompt1b", 1, "p1b"]],
				promises: ["OneAllowOneRun"],
				model: onePrompt,
			}),
		).toMatchObject(broken("OneAllowOneRun"));

		expect(
			checkModel({
				callers: [PROMPT_1, PROMPT_2],
				promises: ["NoStaleRun"],
				asks: 2,
				model: onePrompt,
			}),
		).toMatchObject(broken("NoStaleRun"));
	});
});
