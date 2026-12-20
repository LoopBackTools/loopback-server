import { Effect } from "effect";
import type { ProblemCode } from "../contract/index.ts";
import { fromBase64url } from "../domain/bytes.ts";
import { passOf } from "../domain/pass.ts";
import type { PassKeys } from "../domain/pass.ts";
import { refused, refuse } from "../domain/refusals.ts";
import type { Refusal, Refused } from "../domain/refusals.ts";
import type { BySignIn, SignedBy, Store } from "../store/calls.ts";
import type { Operations } from "./generated/app.gen.ts";
import type { Caller } from "./caller.ts";

/** The contract's operations, each an ask of the store it is for. */

/** A call let in as far as the edge can: a person's, or a Mac's by the key that signed it. */
export type Call =
	| {
			readonly by: "person";
			readonly store: Store;
			readonly caller: Caller;
			readonly passKeys: PassKeys;
	  }
	| {
			readonly by: "mac";
			readonly store: Store;
			readonly signed: SignedBy;
	  };

type PersonCall = Extract<Call, { readonly by: "person" }>;

/** A person's call. The route's own sign-in was checked, so any other is a mistake here. */
const person = (call: Call): PersonCall => {
	if (call.by !== "person") {
		throw new Error("A person's route was reached by a Mac's signature.");
	}

	return call;
};

/** A Mac's call. The route's own signature was checked, so any other is a mistake here. */
const mac = (call: Call): Extract<Call, { readonly by: "mac" }> => {
	if (call.by !== "mac") {
		throw new Error("A Mac's route was reached by a person's sign-in.");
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

/** What an ask that has nothing to say came to: done, or its refusal at its own status. */
const done = async <C extends ProblemCode, const S extends number>(
	status: S,
	ask: Effect.Effect<void, Refusal<C>>,
): Promise<{ readonly status: S } | Refused<C>> =>
	Effect.runPromise(
		ask.pipe(
			Effect.as({ status }),
			Effect.catchTag("Refusal", (refusal) => Effect.succeed(refused(refusal))),
		),
	);

/** What a person's call came by, for the store to judge as it acts on it. */
export const calledBy = ({ signIn, expiresAt }: Caller): BySignIn => ({
	signIn,
	expiresAt,
});

/** Runs `ask` for a person whose sign-in allows everything. */
const fully = <A, C extends ProblemCode>(
	{ caller }: PersonCall,
	ask: () => Effect.Effect<A, Refusal<C>>,
): Effect.Effect<A, Refusal<C | "auth.not_allowed">> =>
	caller.may === "everything" ? ask() : Effect.fail(refuse("auth.not_allowed"));

/** The pass of the Mac with this machine key in a store, as a field to answer with; none for a phone. */
const withPass = (passKeys: PassKeys, store: string, machine: string | undefined) => {
	const bytes = machine === undefined ? undefined : fromBase64url(machine);

	return bytes === undefined
		? Effect.succeed({})
		: Effect.map(passOf(passKeys, { store, machine: bytes }), (pass) => ({ pass }));
};

export const operations: Operations<Call> = {
	Person_devices: async (call) => {
		const { store, caller, passKeys } = person(call);
		const listed = store.devices(calledBy(caller), caller.may);

		// The store has no key to make a pass with, so each Mac's is put in here, and the machine key it is made
		// with goes no further. The web has no Mac to hand one to, and is given none.
		const withPasses = Effect.flatMap(listed, ({ machines, ...answer }) =>
			Effect.map(
				Effect.forEach(answer.devices, ({ mac: state, ...device }) =>
					state === undefined
						? Effect.succeed(device)
						: Effect.map(withPass(passKeys, answer.store, machines[device.id]), (pass) => ({
								...device,
								mac: { ...state, ...pass },
							})),
				),
				(devices) => ({ ...answer, devices }),
			),
		);

		return settle(200, withPasses);
	},
	Person_register: async (call, registration) => {
		const by = person(call);
		const { person: id } = by.caller;

		return settle(
			200,
			fully(by, () =>
				Effect.gen(function* () {
					const registered = yield* by.store.register(
						{ person: id, ...calledBy(by.caller) },
						registration,
					);

					const { machine } = registration.statement.keys;

					return { ...registered, ...(yield* withPass(by.passKeys, registered.store, machine)) };
				}),
			),
		);
	},
	Person_remove: async (call, removal) => {
		const { store, caller } = person(call);

		return settle(200, store.remove(calledBy(caller), removal, caller.may));
	},
	Person_removal: async (call, { order }) => {
		const { store, caller } = person(call);

		return settle(200, store.removal(calledBy(caller), order, caller.may));
	},
	Person_openWindow: async (call, { holder }) => {
		const by = person(call);

		return settle(
			200,
			fully(by, () => by.store.openWindow(calledBy(by.caller), holder)),
		);
	},
	// A WebSocket is opened before the generated routes (index.ts): one that comes this far isn't one.
	Person_pair: () => refused(refuse("live.upgrade_required")),
	Mac_live: () => refused(refuse("live.upgrade_required")),
	Mac_macs: async (call) => {
		const { store, signed } = mac(call);

		return settle(200, store.macs(signed));
	},
	Mac_setAddress: async (call, { way, address }) => {
		const { store, signed } = mac(call);

		return done(204, store.setAddress(signed, { way, address }));
	},
	Mac_makeTunnel: async (call) => {
		const { store, signed } = mac(call);

		return done(202, store.makeTunnel(signed));
	},
	Mac_tunnel: async (call) => {
		const { store, signed } = mac(call);

		return settle(200, store.tunnel(signed));
	},
	Mac_replaceTunnelKey: async (call) => {
		const { store, signed } = mac(call);

		return settle(200, store.replaceTunnelKey(signed));
	},
	Mac_moveTunnel: async (call) => {
		const { store, signed } = mac(call);

		return done(202, store.moveTunnel(signed));
	},
	Mac_removeTunnel: async (call) => {
		const { store, signed } = mac(call);

		return done(204, store.removeTunnel(signed));
	},
	Mac_waiting: async (call, { id }) => {
		const { store, signed } = mac(call);

		return done(202, store.waiting(signed, id));
	},
	Mac_settled: async (call, { waiting }) => {
		const { store, signed } = mac(call);

		return done(204, store.settled(signed, waiting));
	},
};
