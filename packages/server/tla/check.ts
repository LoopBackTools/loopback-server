import { readFileSync } from "node:fs";
import { check } from "everystate";

/**
 * Runs PromptReplay.tla on the everystate model checker, which tries every order of its steps, and
 * says what it found: every promise kept in every state, or the shortest way to break one. See
 * README.md beside it.
 */

/** The model as it stands in this folder. */
export const MODEL = readFileSync(new URL("PromptReplay.tla", import.meta.url), "utf8");

/** One caller of the tool call: its name, the turn it calls in, and the promptId it names, or "none". */
export type Caller = readonly [name: string, turn: 1 | 2, id: string];

/** A run: who calls, the promises to check, and the design, the core's as it is where left out. */
export interface Run {
	readonly callers: ReadonlyArray<Caller>;
	readonly promises: ReadonlyArray<string>;
	/** What the person may answer: an Allow alone, unless given. */
	readonly decisions?: ReadonlyArray<"allow" | "deny">;
	/** Whether the edge names each call (`Wait.call`). */
	readonly named?: boolean;
	/** Requests one caller sends, repeats included: 2 unless given. */
	readonly sends?: number;
	/** Prompts the store may hold: 3 unless given. */
	readonly asks?: number;
	/** Which calls the server refuses after a Stop: "known", as the core does, unless given. */
	readonly refuse?: "no" | "known" | "turn" | "all";
	readonly turnIds?: boolean;
	/** Whether `markDelivered` refuses a voided reply: as the core does, unless given. */
	readonly checkVoid?: boolean;
	/** What a turn's end leaves of a decision a prompt took: "spent", as the core does, unless given. */
	readonly forget?: "none" | "spent";
	/** The model's text, for a run on a model broken on purpose. */
	readonly model?: string;
}

/** What a run found: every promise kept, over how many states; or the one broken, and how. */
export type Found =
	| { readonly kept: true; readonly states: number }
	| { readonly broken: string; readonly steps: ReadonlyArray<string> };

const string = (value: string) => JSON.stringify(value);
const bool = (value: boolean) => (value ? "TRUE" : "FALSE");
const set = (values: ReadonlyArray<string>) => `{${values.map(string).join(", ")}}`;

/** A function of the callers, as TLC writes one. */
const ofCallers = (callers: ReadonlyArray<Caller>, value: (caller: Caller) => string) =>
	`(${callers.map((caller) => `${string(caller[0])} :> ${value(caller)}`).join(" @@ ")})`;

/** Runs the model once, as `run` says, deadlock not being a fault: a run of the model just ends. */
export const checkModel = (run: Run): Found => {
	const root = [
		"---- MODULE MC ----",
		"EXTENDS PromptReplay, TLC",
		`CCallers == ${set(run.callers.map(([name]) => name))}`,
		`CTurnOf == ${ofCallers(run.callers, ([, turn]) => String(turn))}`,
		`CIdOf == ${ofCallers(run.callers, ([, , id]) => string(id))}`,
		`CDecisions == ${set(run.decisions ?? ["allow"])}`,
		"====",
	].join("\n");

	const config = [
		"SPECIFICATION Spec",
		"CONSTANTS",
		"  Callers <- CCallers",
		"  TurnOf <- CTurnOf",
		"  IdOf <- CIdOf",
		"  Decisions <- CDecisions",
		`  Named = ${bool(run.named ?? false)}`,
		`  MaxSends = ${run.sends ?? 2}`,
		`  MaxAsks = ${run.asks ?? 3}`,
		`  Refuse = ${string(run.refuse ?? "known")}`,
		`  TurnIds = ${bool(run.turnIds ?? false)}`,
		`  CheckVoid = ${bool(run.checkVoid ?? true)}`,
		`  Forget = ${string(run.forget ?? "spent")}`,
		...run.promises.map((promise) => `INVARIANT ${promise}`),
	].join("\n");

	const { result } = check({
		root: "MC",
		modules: { PromptReplay: run.model ?? MODEL, MC: root },
		config,
		deadlock: false,
	});

	if (result.status === "ok") {
		return { kept: true, states: result.distinct };
	}

	if (result.status !== "invariant" || result.name === undefined || result.trace === undefined) {
		throw new Error(`The model didn't run: ${result.status} ${result.message ?? ""}`);
	}

	return {
		broken: result.name,
		steps: result.trace.slice(1).map((step) => step.action?.name ?? "?"),
	};
};

/** A change to the model: text it holds once, and what to put in its place. */
export type Change = readonly [from: string, to: string];

/** The model with each change made: a test of a check, which must then fail. */
export const breaking = (...changes: ReadonlyArray<Change>) =>
	changes.reduce((model, [from, to]) => {
		if (model.split(from).length !== 2) {
			throw new Error(`The model holds ${from} other than once.`);
		}

		return model.replace(from, to);
	}, MODEL);
