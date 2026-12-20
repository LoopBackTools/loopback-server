import { SafeMessage } from "@loopbacktools/server/log";
import { buildOf, Outdated, restartReason, storeCalls } from "@loopbacktools/server/restart";
import type { Calling } from "@loopbacktools/server/restart";
import { Data, Effect, Exit, Schema } from "effect";
import type {
	AddressRequest,
	Devices,
	OtherMacs,
	ProblemCode,
	Registered,
	Registration,
	RemovalAnswer,
	RemovalRequest,
	Removals,
	Tunnel,
	WindowOpened,
} from "../contract/index.ts";
import { REVISION } from "../contract/schema.ts";
import type { May } from "../domain/may.ts";
import { Refusal, refuseFor } from "../domain/refusals.ts";

/**
 * How the edge and the store call each other, inside the one Worker that serves both. Everything that
 * crosses is plain data: the store answers a value or a refusal, and never throws.
 */

/** Where a test gives the store, and the edge for the calls to it, a clock of its own. */
export const clockHook: unique symbol = Symbol("loopback/connect/clock");

/**
 * What became of a word that stops an account, or lifts its stop: it stands, or it came too late, as
 * another was said after it. One that stands already stands again.
 */
export type StopWord = "stands" | "late";

/**
 * When a Mac's call was made, in milliseconds: when the Mac signed it, and when the edge took it. Two may
 * reach a store in another order, and by these it knows the newer.
 */
export const Called = Schema.Struct({ signed: Schema.Number, taken: Schema.Number });

export type Called = typeof Called.Type;

/**
 * What an erased store still has to do: `left` while a tunnel of the person's isn't gone yet. It goes on with
 * that by itself. What it only keeps until its time is up, the mark that refuses every call and the sign-ins
 * that were ended, is no work, and is never `left`.
 */
export interface Erased {
	readonly left: boolean;
}

/** What a person's call came by: one of their sign-ins, and when its token ends (`Caller`). */
const BySignIn = Schema.Struct({ signIn: Schema.String, expiresAt: Schema.Number });

export type BySignIn = typeof BySignIn.Type;

/** Who registers a device: the person, and by which of their sign-ins. */
export interface Registrar extends BySignIn {
	readonly person: string;
}

/**
 * What a Mac's call came by, once its signature was checked: the key that made it, the number it may use
 * once, and when the Mac signed it, in milliseconds.
 */
const SignedBy = Schema.Struct({
	key: Schema.String,
	nonce: Schema.String,
	created: Schema.Number,
});

export type SignedBy = typeof SignedBy.Type;

/** Everything the store opens a WebSocket for. */
const DialTo = Schema.Union([
	Schema.Struct({
		to: Schema.Literal("window"),
		by: BySignIn,
		window: Schema.String,
		seat: Schema.optionalKey(Schema.String),
	}),
	Schema.Struct({
		to: Schema.Literal("live"),
		by: SignedBy,
		/** When the edge took the call. */
		taken: Schema.Number,
		/** The Mac's new pass, where the one it called with is of an older key. */
		pass: Schema.optionalKey(Schema.String),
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
	| "auth.unauthorized"
	| "not_found"
	| "window.closed"
	| "mac.unknown"
	| "signature.clock"
	| "signature.used"
	| "account.deleted";

/** The refusals any call of the person's may be answered with. */
type PersonRefuses = "auth.unauthorized" | "account.deleted";

/** The refusals any call of a Mac's may be answered with. */
export type MacRefuses = "mac.unknown" | "signature.clock" | "signature.used" | "account.deleted";

/** The refusals any call about a tunnel of ours may be answered with, but the one that lets it go. */
type TunnelRefuses = MacRefuses | "tunnel.unavailable" | "tunnel.stopped";

/** A refusal, as it crosses. */
interface Refusing<C extends ProblemCode> {
	readonly code: C;
	readonly told?: string;
	readonly retryAfter?: number;
	readonly now?: number;
}

interface Refused<C extends ProblemCode> {
	readonly refused: Refusing<C>;
}

/** The refusals any call at all may be answered with. */
type AnyRefuses = "server.defect" | "retry_later";

/**
 * What the store answers with: a value, or one of the refusals its call is declared with below. Each
 * method of the store is held to those, and the edge's routes to the same.
 */
export type Answer<A, C extends ProblemCode = never> =
	| { readonly value: A }
	| Refused<C | AnyRefuses>
	/** Newer code called: nothing ran, and the store is restarting onto it. */
	| { readonly outdated: true };

export const REFUSED = <C extends ProblemCode>({
	code,
	told,
	retryAfter,
	now,
}: Refusal<C>): Refused<C> => ({
	refused: {
		code,
		...(told !== undefined && { told }),
		...(retryAfter !== undefined && { retryAfter }),
		...(now !== undefined && { now }),
	},
});

/**
 * The header that carries a `Dial`. Its name has `token` in it, so a request log hides the value, which
 * may hold the holder's seat.
 */
export const DIAL_HEADER = "Loopback-Connect-Dial-Token";

/** What a store that has been called by newer code restarts with. */
export const RESTART_REASON = restartReason("store");

/** A person's devices as the edge is given them: with each Mac's machine key, to make its pass with. */
export interface Listed extends Devices {
	/** By the Mac's id. None for the web, which is shown no pass. */
	readonly machines: Readonly<Record<string, string>>;
}

/**
 * The store as the edge reaches it. Each call names the code that makes it, and each of the person's the
 * sign-in it comes by.
 */
export interface StoreStub {
	readonly devices: (
		by: BySignIn,
		may: May,
		calling: Calling,
	) => Promise<Answer<Listed, PersonRefuses>>;
	readonly register: (
		by: Registrar,
		registration: Registration,
		calling: Calling,
	) => Promise<
		Answer<
			Registered,
			| "request.invalid"
			| "signature.invalid"
			| "server.not_configured"
			| "device.exists"
			| "devices.full"
			| "devices.leaving"
			| "rate.limited"
			| PersonRefuses
		>
	>;
	readonly remove: (
		by: BySignIn,
		removal: RemovalRequest,
		may: May,
		calling: Calling,
	) => Promise<
		Answer<
			Removals,
			"auth.not_allowed" | "device.not_found" | "removals.full" | "removal.ask_used" | PersonRefuses
		>
	>;
	readonly removal: (
		by: BySignIn,
		order: string,
		may: May,
		calling: Calling,
	) => Promise<Answer<RemovalAnswer, "removal.not_found" | PersonRefuses>>;
	readonly openWindow: (
		by: BySignIn,
		holder: string,
		calling: Calling,
	) => Promise<Answer<WindowOpened, "device.not_found" | "windows.full" | PersonRefuses>>;
	readonly setAddress: (
		by: SignedBy,
		address: AddressRequest,
		calling: Calling,
	) => Promise<Answer<void, MacRefuses>>;
	readonly macs: (by: SignedBy, calling: Calling) => Promise<Answer<OtherMacs, MacRefuses>>;
	readonly makeTunnel: (
		by: SignedBy,
		calling: Calling,
	) => Promise<Answer<void, TunnelRefuses | "tunnel.one_mac" | "rate.limited">>;
	readonly tunnel: (
		by: SignedBy,
		calling: Calling,
	) => Promise<Answer<Tunnel, TunnelRefuses | "tunnel.not_found">>;
	readonly replaceTunnelKey: (
		by: SignedBy,
		calling: Calling,
	) => Promise<Answer<Tunnel, TunnelRefuses | "tunnel.not_found" | "rate.limited">>;
	readonly moveTunnel: (
		by: SignedBy,
		calling: Calling,
	) => Promise<Answer<void, TunnelRefuses | "tunnel.not_found" | "rate.limited">>;
	readonly removeTunnel: (by: SignedBy, calling: Calling) => Promise<Answer<void, MacRefuses>>;
	readonly waiting: (
		by: SignedBy,
		id: string,
		calling: Calling,
	) => Promise<Answer<void, MacRefuses | "rate.limited">>;
	readonly settled: (
		by: SignedBy,
		id: string,
		calling: Calling,
	) => Promise<Answer<void, MacRefuses>>;
	/** `goodFor` is for how many milliseconds more a token may still be let in. So it is of `endSignIn`. */
	readonly erase: (goodFor: number, calling: Calling) => Promise<Answer<Erased>>;
	readonly endSignIn: (signIn: string, goodFor: number, calling: Calling) => Promise<Answer<void>>;
	readonly stop: (saidAt: number, calling: Calling) => Promise<Answer<StopWord, "not_found">>;
	readonly lift: (saidAt: number, calling: Calling) => Promise<Answer<StopWord, "not_found">>;
	/** Opens a WebSocket (`Dialling`). */
	readonly fetch: (request: Request) => Promise<Response>;
}

/**
 * What a stub is made with: how often the platform itself may try a call again that never reached the store,
 * and until when, in ms from its start. It runs nothing twice. Without it, that is 4 times in 10 seconds.
 */
export interface StubOptions extends DurableObjectNamespaceGetDurableObjectOptions {
	readonly retry: { readonly maxRetries: number; readonly timeoutMs?: number };
}

/** Never, as we try again ourselves: each of our tries would otherwise be up to five. */
const OURS: StubOptions = { retry: { maxRetries: 0 } };

/** Once, and soon: a Mac is told within 5 seconds that its store can't be reached. */
const DIALLING: StubOptions = { retry: { maxRetries: 1, timeoutMs: 2000 } };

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
	answered: Answer<A, C>,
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

/**
 * One person's store, as the edge calls it. `stub` makes a fresh one each time, as a reset spoils one, made
 * with `options`.
 */
export const storeOf = (
	stub: (options?: StubOptions) => StoreStub,
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the deployment's env, read for its build alone
	env: unknown,
	/** Keeps the Worker going for what its request no longer waits for, which would end with it. */
	seeOut: (work: Promise<unknown>) => void = () => {},
) => {
	const build = buildOf(env);
	const calling = { revision: REVISION, ...(build !== undefined && { build }) };

	/** Asks the store once, or again when it didn't answer and asking twice comes to the same. */
	const ask = <A, C extends ProblemCode>(
		send: (store: StoreStub) => Promise<Answer<A, C>>,
		safeTwice: boolean,
		options = safeTwice ? OURS : undefined,
	): Effect.Effect<A, Refusal<C | "retry_later">> =>
		later(answer(async () => send(stub(options)), safeTwice, exitOf<A, C>));

	return {
		devices: (by: BySignIn, may: May) =>
			ask(async (store) => store.devices(by, may, calling), true),
		register: (by: Registrar, registration: Registration) =>
			ask(async (store) => store.register(by, registration, calling), true),
		remove: (by: BySignIn, removal: RemovalRequest, may: May) =>
			ask(async (store) => store.remove(by, removal, may, calling), true),
		removal: (by: BySignIn, order: string, may: May) =>
			ask(async (store) => store.removal(by, order, may, calling), true),
		openWindow: (by: BySignIn, holder: string) =>
			ask(async (store) => store.openWindow(by, holder, calling), false),
		// A Mac's call carries a number that is taken once, so none of them is ever asked twice.
		setAddress: (by: SignedBy, address: AddressRequest) =>
			ask(async (store) => store.setAddress(by, address, calling), false),
		macs: (by: SignedBy) => ask(async (store) => store.macs(by, calling), false),
		makeTunnel: (by: SignedBy) => ask(async (store) => store.makeTunnel(by, calling), false),
		tunnel: (by: SignedBy) => ask(async (store) => store.tunnel(by, calling), false),
		replaceTunnelKey: (by: SignedBy) =>
			ask(async (store) => store.replaceTunnelKey(by, calling), false),
		moveTunnel: (by: SignedBy) => ask(async (store) => store.moveTunnel(by, calling), false),
		removeTunnel: (by: SignedBy) => ask(async (store) => store.removeTunnel(by, calling), false),
		waiting: (by: SignedBy, id: string) =>
			ask(async (store) => store.waiting(by, id, calling), false),
		settled: (by: SignedBy, id: string) =>
			ask(async (store) => store.settled(by, id, calling), false),
		erase: (goodFor: number) => ask(async (store) => store.erase(goodFor, calling), true),
		endSignIn: (signIn: string, goodFor: number) =>
			ask(async (store) => store.endSignIn(signIn, goodFor, calling), true),
		stop: (saidAt: number) => ask(async (store) => store.stop(saidAt, calling), true),
		lift: (saidAt: number) => ask(async (store) => store.lift(saidAt, calling), true),
		/** Opens a WebSocket. One that opens after its caller stopped waiting is hung up on at once. */
		dial: (dial: Dial) =>
			Effect.suspend(() => {
				let isLate = false;
				let opening: Promise<unknown> = Promise.resolve();

				const open = async (store: StoreStub): Promise<Answer<Response, DialRefuses>> => {
					const response = await store.fetch(
						new Request("https://store/", {
							headers: {
								Upgrade: "websocket",
								[DIAL_HEADER]: Schema.encodeSync(Dialling)({ dial, calling }),
							},
						}),
					);

					if (isLate) {
						// Nobody is at this end of it, and the store would take the Mac for connected.
						response.webSocket?.accept();
						response.webSocket?.close(1001, "This end stopped waiting.");
					}

					return response.webSocket === null ? response.json() : { value: response };
				};

				return ask(
					async (store) => {
						const opened = open(store);
						opening = opened;

						return opened;
					},
					false,
					DIALLING,
				).pipe(
					Effect.onInterrupt(() =>
						Effect.sync(() => {
							isLate = true;
							seeOut(Promise.allSettled([opening]));
						}),
					),
				);
			}),
	};
};

/** One person's store. */
export type Store = ReturnType<typeof storeOf>;
