import { SafeMessage } from "@loopbacktools/server/log";
import { buildOf, Outdated, restartReason, storeCalls } from "@loopbacktools/server/restart";
import type { Calling } from "@loopbacktools/server/restart";
import { Data, Effect, Exit, Schema } from "effect";
import type {
	Devices,
	ProblemCode,
	Registered,
	Registration,
	RemovalRequest,
	Removals,
	WindowOpened,
} from "../contract/index.ts";
import { REVISION } from "../contract/schema.ts";
import { Refusal, refuseFor } from "../domain/refusals.ts";

/**
 * How the edge and the store call each other, inside the one Worker that serves both. Everything that
 * crosses is plain data: the store answers a value or a refusal, and never throws.
 */

/** Everything the store opens a WebSocket for. */
const DialTo = Schema.Union([
	Schema.Struct({
		to: Schema.Literal("window"),
		window: Schema.String,
		seat: Schema.optionalKey(Schema.String),
	}),
	Schema.Struct({
		to: Schema.Literal("live"),
		by: Schema.Struct({ key: Schema.String, nonce: Schema.String }),
	}),
]);

export type Dial = typeof DialTo.Type;

/** What opens a WebSocket, as it crosses in its header: what for, and the code that asks. */
export const Dialling = Schema.fromJsonString(
	Schema.Struct({
		dial: DialTo,
		calling: Schema.Struct({
			revision: Schema.optionalKey(Schema.Number),
			build: Schema.optionalKey(Schema.String),
		}),
	}),
);

/** The refusals a WebSocket may be answered with. */
export type DialRefuses =
	| "not_found"
	| "window.closed"
	| "signature.invalid"
	| "signature.used"
	| "account.deleted";

/** A refusal, as it crosses. */
interface Refusing {
	readonly code: ProblemCode;
	readonly told?: string;
	readonly retryAfter?: number;
}

/** What the store answers with. */
export type Answer<A> =
	| { readonly value: A }
	| { readonly refused: Refusing }
	/** Newer code called: nothing ran, and the store is restarting onto it. */
	| { readonly outdated: true };

export const REFUSED = <C extends ProblemCode>({ code, told, retryAfter }: Refusal<C>) => ({
	refused: {
		code,
		...(told !== undefined && { told }),
		...(retryAfter !== undefined && { retryAfter }),
	},
});

/**
 * The header that carries a `Dial`. Its name has `token` in it, so a request log hides the value, which
 * may hold the holder's seat.
 */
export const DIAL_HEADER = "Loopback-Connect-Dial-Token";

/** What a store that has been called by newer code restarts with. */
export const RESTART_REASON = restartReason("store");

/** The store as the edge reaches it. Each call names the code that makes it. */
export interface StoreStub {
	readonly devices: (calling: Calling) => Promise<Answer<Devices>>;
	readonly register: (
		person: string,
		registration: Registration,
		calling: Calling,
	) => Promise<Answer<Registered>>;
	readonly remove: (removal: RemovalRequest, calling: Calling) => Promise<Answer<Removals>>;
	readonly openWindow: (holder: string, calling: Calling) => Promise<Answer<WindowOpened>>;
	/** Opens a WebSocket (`Dialling`). */
	readonly fetch: (request: Request) => Promise<Response>;
}

/** The store never answered: it was reset, overloaded or restarting, each time it was asked. */
export class StoreUnanswered extends Data.TaggedError("StoreUnanswered")<{
	readonly cause: unknown;
}> {
	static readonly [SafeMessage] = "A store didn't answer.";
	override readonly message = StoreUnanswered[SafeMessage];
}

/** The store failed, and logged why. */
export class StoreFailed extends Data.TaggedError("StoreFailed") {
	static readonly [SafeMessage] = "A store failed, and logged why.";
	override readonly message = StoreFailed[SafeMessage];
}

const { answer } = storeCalls(RESTART_REASON, (cause) => new StoreUnanswered({ cause }));

const exitOf = <A, C extends ProblemCode>(
	answered: Answer<A>,
): Exit.Exit<A, Refusal<C | "retry_later"> | Outdated> => {
	if ("value" in answered) {
		return Exit.succeed(answered.value);
	}

	if ("outdated" in answered) {
		return Exit.fail(new Outdated());
	}

	return answered.refused.code === "server.defect"
		? Exit.die(new StoreFailed())
		: Exit.fail(new Refusal<C>(answered.refused));
};

/** A store that never answered is asked again later, by whoever called. */
const later = <A, E>(call: Effect.Effect<A, E>) =>
	Effect.catchDefect(call, (defect) =>
		// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
		defect instanceof StoreUnanswered
			? Effect.fail(refuseFor("retry_later", 1))
			: Effect.die(defect),
	);

/** One person's store, as the edge calls it. `stub` makes a fresh one each time, as a reset spoils one. */
export const storeOf = (
	stub: () => StoreStub,
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the deployment's env, read for its build alone
	env: unknown,
) => {
	const build = buildOf(env);
	const calling = { revision: REVISION, ...(build !== undefined && { build }) };

	/** Asks the store once, or again when it didn't answer and asking twice comes to the same. */
	const ask = <A, C extends ProblemCode>(
		send: (store: StoreStub) => Promise<Answer<A>>,
		safeTwice: boolean,
	): Effect.Effect<A, Refusal<C | "retry_later">> =>
		later(answer(async () => send(stub()), safeTwice, exitOf<A, C>));

	return {
		devices: () => ask<Devices, "account.deleted">(async (store) => store.devices(calling), true),
		register: (person: string, registration: Registration) =>
			ask<
				Registered,
				| "request.invalid"
				| "signature.invalid"
				| "device.exists"
				| "devices.full"
				| "account.deleted"
			>(async (store) => store.register(person, registration, calling), true),
		remove: (removal: RemovalRequest) =>
			ask<Removals, "request.invalid" | "device.not_found" | "removals.full" | "account.deleted">(
				async (store) => store.remove(removal, calling),
				true,
			),
		openWindow: (holder: string) =>
			ask<WindowOpened, "device.not_found" | "windows.full" | "account.deleted">(
				async (store) => store.openWindow(holder, calling),
				false,
			),
		dial: (dial: Dial) =>
			ask<Response, DialRefuses>(async (store) => {
				const response = await store.fetch(
					new Request("https://store/", {
						headers: {
							Upgrade: "websocket",
							[DIAL_HEADER]: Schema.encodeSync(Dialling)({ dial, calling }),
						},
					}),
				);

				return response.webSocket === null ? response.json() : { value: response };
			}, false),
	};
};

/** One person's store. */
export type Store = ReturnType<typeof storeOf>;
