import { describe, expect, it } from "vitest";
import { breaking, checkModel } from "./check.ts";
import type { Caller, Found } from "./check.ts";

/**
 * What PromptReplay.tla finds, for today's server and for each design it tries. Each promise kept is
 * also shown broken, by the same run on a design or a model that lacks what keeps it, so no check here
 * passes for want of a way to fail. A break is pinned to its steps, the shortest the checker found, so
 * a model that drifts from what it found says so. See README.md.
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

describe("today's server", () => {
	it("lets a call run at all", () => {
		expect(checkModel({ callers: [PROMPT_1], promises: ["NobodyRuns"] })).toEqual(
			breaks("NobodyRuns", ["Ask", "Arrive", "PersonDecides", "ServerTakes", "ServerHands"]),
		);
	});

	it("asks a prompt once in its turn, and runs one call on its Allow, however its requests fare", () => {
		expect(
			checkModel({ callers: [PROMPT_1], promises: ["NotAskedTwice", "OneAllowOneRun"], sends: 3 }),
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

	it("leaves a prompt open when a call first reaches the server after its turn's Stop, as /exit sends one", () => {
		expect(checkModel({ callers: [PROMPT_1], promises: ["NoLeftoverAsk"], sends: 3 })).toEqual(
			breaks("NoLeftoverAsk", ["Ask", "EndTurn", "StopReaches", "Arrive"]),
		);
	});

	it("hands over an Allow its turn's end voided while the call was handing it over", () => {
		expect(checkModel({ callers: [PROMPT_1], promises: ["NothingLate"], sends: 3 })).toEqual(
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

	it("keeps each turn's prompts to that turn, when Stop reaches the server before the next turn's calls", () => {
		expect(
			checkModel({
				callers: [PROMPT_1, PROMPT_2],
				promises: ["OneAllowOneRun", "NoStaleRun"],
				asks: 2,
			}),
		).toMatchObject(KEPT);
	});

	it("closes the next turn's prompt when the last turn's Stop reaches the server late", () => {
		expect(checkModel({ callers: [PROMPT_1, PROMPT_2], promises: ["NoWrongEnd"] })).toEqual(
			breaks("NoWrongEnd", ["EndTurn", "Ask", "Arrive", "StopReaches"]),
		);
	});

	it("so asks the next turn's prompt twice", () => {
		expect(checkModel({ callers: [PROMPT_1, PROMPT_2], promises: ["NotAskedTwice"] })).toEqual(
			breaks("NotAskedTwice", ["EndTurn", "Ask", "Ask", "Arrive", "StopReaches", "Arrive"]),
		);
	});

	it("so runs a prompt's Allow and a settings hook's call on it too, in the next turn", () => {
		expect(
			checkModel({ callers: [PROMPT_2, HOOK_2], promises: ["OneAllowOneRun"], sends: 1 }),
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

	it("so runs the next turn's settings hook call on the last turn's Allow", () => {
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

describe("markDelivered refusing a voided reply (CheckVoid)", () => {
	it("hands over no Allow a turn's end voided", () => {
		expect(
			checkModel({ callers: [PROMPT_1], promises: ["NothingLate"], sends: 3, checkVoid: true }),
		).toMatchObject(KEPT);
		expect(
			checkModel({
				callers: [PROMPT_1, PROMPT_2],
				promises: ["NothingLate"],
				asks: 2,
				checkVoid: true,
			}),
		).toMatchObject(KEPT);
	});

	it("still runs a settings hook's call on a prompt's Allow when the last turn's Stop is late", () => {
		expect(
			checkModel({
				callers: [PROMPT_2, HOOK_2],
				promises: ["OneAllowOneRun"],
				sends: 1,
				checkVoid: true,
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

	it("stops that only for a named call, and only within the take-back window", () => {
		expect(
			checkModel({
				callers: [PROMPT_2, HOOK_2],
				promises: ["OneAllowOneRun"],
				sends: 1,
				checkVoid: true,
				named: true,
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
				"ThirtySecondsPass",
				"StopReaches",
				"ServerHands",
			]),
		);
	});
});

describe("endPrompts leaving a decision it forgets spent, not a settings hook's (Forget)", () => {
	it("runs one call on an Allow, however late the last turn's Stop", () => {
		expect(
			checkModel({
				callers: [PROMPT_2, HOOK_2],
				promises: ["OneAllowOneRun"],
				sends: 1,
				forget: "spent",
			}),
		).toMatchObject(KEPT);
	});
});

describe("the agreed /exit fix: refusing an id the server saw before a Stop (Refuse known)", () => {
	/** The model with every call's first request reaching the server before its turn's Stop. */
	const seenFirst = breaking([
		String.raw`/\ wire[c] > 0 /\ wire' = [wire EXCEPT ![c] = @ - 1]`,
		String.raw`/\ (TurnOf[c] \notin ended \/ IdOf[c] \in seen) /\ wire[c] > 0 /\ wire' = [wire EXCEPT ![c] = @ - 1]`,
	]);

	it("leaves no prompt open when the late call is one the server saw before", () => {
		expect(
			checkModel({
				callers: [PROMPT_1],
				promises: ["NoLeftoverAsk"],
				sends: 3,
				refuse: "known",
				model: seenFirst,
			}),
		).toMatchObject(KEPT);
		expect(
			checkModel({ callers: [PROMPT_1], promises: ["NoLeftoverAsk"], sends: 3, model: seenFirst }),
		).toEqual(
			breaks("NoLeftoverAsk", ["Ask", "Ask", "Arrive", "EndTurn", "StopReaches", "Arrive"]),
		);
	});

	it("still leaves one open when the late call is the first the server hears of it", () => {
		expect(
			checkModel({ callers: [PROMPT_1], promises: ["NoLeftoverAsk"], sends: 3, refuse: "known" }),
		).toEqual(breaks("NoLeftoverAsk", ["Ask", "EndTurn", "StopReaches", "Arrive"]));
	});

	it("refuses the next turn's prompt when the last turn's Stop is late", () => {
		expect(
			checkModel({ callers: [PROMPT_1, PROMPT_2], promises: ["NoWrongRefusal"], refuse: "known" }),
		).toEqual(
			breaks("NoWrongRefusal", ["EndTurn", "Ask", "Ask", "Arrive", "StopReaches", "Arrive"]),
		);
	});
});

describe("refusing every id once a Stop has come (Refuse all)", () => {
	it("refuses the next turn's prompt", () => {
		expect(
			checkModel({ callers: [PROMPT_1, PROMPT_2], promises: ["NoWrongRefusal"], refuse: "all" }),
		).toEqual(breaks("NoWrongRefusal", ["EndTurn", "Ask", "StopReaches", "Arrive"]));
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
		expect(checkModel({ ...late, promises: ["NoWrongEnd"] })).toEqual(
			breaks("NoWrongEnd", ["EndTurn", "Ask", "Arrive", "StopReaches"]),
		);

		expect(checkModel({ ...late, promises: ["NoLeftoverAsk"] })).toEqual(
			breaks("NoLeftoverAsk", ["EndTurn", "Ask", "EndTurn", "StopReaches", "Arrive"]),
		);

		expect(checkModel({ ...late, promises: ["NoStaleRun"] })).toEqual(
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

describe("each promise kept can break", () => {
	it("NotAskedTwice, without the replay of a prompt's decision (answeredFor)", () => {
		const noReplay = breaking(["ELSE Answered(k)", "ELSE {}"]);

		expect(
			checkModel({ callers: [PROMPT_1], promises: ["NotAskedTwice"], sends: 3, model: noReplay }),
		).toEqual(
			breaks("NotAskedTwice", [
				"Ask",
				"Ask",
				"Arrive",
				"PersonDecides",
				"ServerTakes",
				"ServerHands",
				"Arrive",
			]),
		);
	});

	it("OneAllowOneRun, without the check of who took a decision (decidedFor)", () => {
		const noSpent = breaking([String.raw`(a.taken /\ a.to # k)`, "FALSE"]);

		expect(
			checkModel({ callers: [PROMPT_1, HOOK_1], promises: ["OneAllowOneRun"], model: noSpent }),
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
		).toMatchObject({ broken: "OneAllowOneRun" });

		expect(
			checkModel({
				callers: [PROMPT_1, PROMPT_2],
				promises: ["NoStaleRun"],
				asks: 2,
				model: onePrompt,
			}),
		).toMatchObject({ broken: "NoStaleRun" });
	});
});
