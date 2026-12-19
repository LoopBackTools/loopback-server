import { Effect } from "effect";
import type { ProblemCode } from "../contract/index.ts";
import { refused, refuse } from "../domain/refusals.ts";
import type { Refusal, Refused } from "../domain/refusals.ts";
import type { Store } from "../store/calls.ts";
import type { Operations } from "./generated/app.gen.ts";
import type { Caller } from "./caller.ts";

/** The contract's operations, each an ask of the store it is for. */

/** A call let in as far as the edge can: a person's, or a Mac's by the key that signed it. */
export type Call =
	| { readonly by: "person"; readonly store: Store; readonly caller: Caller }
	| {
			readonly by: "mac";
			readonly store: Store;
			readonly signed: { readonly key: string; readonly nonce: string };
	  };

type PersonCall = Extract<Call, { readonly by: "person" }>;

/** A person's call. The route's own sign-in was checked, so any other is a mistake here. */
const person = (call: Call): PersonCall => {
	if (call.by !== "person") {
		throw new Error("A person's route was reached by a Mac's signature.");
	}

	return call;
};

/** What an ask came to: its answer at `status`, or its refusal at its own. */
const settle = async <A, C extends ProblemCode, const S extends number>(
	status: S,
	ask: Effect.Effect<A, Refusal<C>>,
): Promise<{ readonly status: S; readonly body: A } | Refused<C>> =>
	Effect.runPromise(
		ask.pipe(
			Effect.map((body) => ({ status, body })),
			Effect.catchTag("Refusal", (refusal) => Effect.succeed(refused(refusal))),
		),
	);

/** Runs `ask` for a person whose sign-in allows everything. */
const fully = <A, C extends ProblemCode>(
	{ caller }: PersonCall,
	ask: () => Effect.Effect<A, Refusal<C>>,
): Effect.Effect<A, Refusal<C | "auth.not_allowed">> =>
	caller.may === "everything" ? ask() : Effect.fail(refuse("auth.not_allowed"));

/** What isn't built yet. */
const later = () => refused(refuse("not_found"));

export const operations: Operations<Call> = {
	Person_devices: async (call) => settle(200, call.store.devices()),
	Person_register: async (call, registration) => {
		const by = person(call);

		return settle(
			200,
			fully(by, () => by.store.register(by.caller.person, registration)),
		);
	},
	Person_remove: async (call, removal) => settle(200, call.store.remove(removal)),
	Person_openWindow: async (call, { holder }) => {
		const by = person(call);

		return settle(
			200,
			fully(by, () => by.store.openWindow(holder)),
		);
	},
	// A WebSocket is opened before the generated routes (index.ts): one that comes this far isn't one.
	Person_pair: () => refused(refuse("live.upgrade_required")),
	Mac_live: () => refused(refuse("live.upgrade_required")),
	Mac_setAddress: later,
	Mac_makeTunnel: later,
	Mac_tunnel: later,
	Mac_replaceTunnelKey: later,
	Mac_moveTunnel: later,
	Mac_removeTunnel: later,
	Mac_waiting: later,
	Mac_settled: later,
};
