import { log } from "@loopbacktools/server/log";
import { Clock, Data, Effect } from "effect";
import { Hono } from "hono";
import type { Context } from "hono";
import { RegExpRouter } from "hono/router/reg-exp-router";
import { API_PATH, PREFIX, REVISION_HEADER, SEAT_HEADER } from "../contract/index.ts";
import { REVISION } from "../contract/schema.ts";
import { readBody } from "../domain/body.ts";
import { ACTS_WITHIN, LIVE_WITHIN } from "../domain/limits.ts";
import { passOf } from "../domain/pass.ts";
import type { PassKeys } from "../domain/pass.ts";
import { FLAG_UNSET } from "../domain/keys.ts";
import { refuse, refused, refuseFor } from "../domain/refusals.ts";
import type { Refusal } from "../domain/refusals.ts";
import { hasUnknownKeys } from "../domain/statement.ts";
import { CONNECT, EVENTS } from "../log/index.ts";
import { clockHook, storeOf } from "../store/calls.ts";
import type { Dial, Store, StoreStub, StubOptions } from "../store/calls.ts";
import type { Callers, Limit, OfKey } from "./caller.ts";
import { registerRoutes } from "./generated/app.gen.ts";
import type { AppEnv, RouteDeps } from "./generated/runtime.gen.ts";
import { calledBy, operations } from "./handlers.ts";
import type { Call } from "./handlers.ts";
import { KEY_UNSET, passKeysOf } from "./passes.ts";
import type { ConnectBindings } from "./passes.ts";
import { AGAIN_SOON, counted, signedCall } from "./signed.ts";

/**
 * Connect's fetch handler (`@loopbacktools/connect/edge`), in front of one store for each person. A
 * deployment says who a person's request is from (`Callers`); a Mac's says so itself, by its pass and its
 * signature, which are checked here, so a request that isn't one of either reaches no store.
 */

export { CannotSay, Unauthorized } from "./caller.ts";

export type { Caller, Callers, Counted, Limit } from "./caller.ts";

export type { ConnectBindings } from "./passes.ts";

/** The paths a deployment that serves files too must send to its Worker before looking for a file. */
export const WORKER_FIRST = ["/connect/*"] as const;

/** The stores, as a Durable Object's namespace gives them. */
export interface Stores {
	readonly idFromName: (name: string) => DurableObjectId;
	readonly idFromString: (id: string) => DurableObjectId;
	// oxlint-disable-next-line anti-slop/no-unknown-returns, quality/no-unknown-returns -- the platform types a stub's calls through its own RPC mapping, which no interface of ours can name; `storeOf` takes it as the calls the class declares
	readonly get: (id: DurableObjectId, options?: StubOptions) => unknown;
}

/** What a deployment makes Connect of. */
export interface ConnectOptions<Env> {
	/** The namespace of the class `connectStore` answered. */
	readonly store: (env: Env, ctx: ExecutionContext) => Stores;
	readonly callers: (env: Env) => Callers;
	/** Without one, no call is limited here. */
	readonly limit?: (env: Env) => Limit;
	/** Where a test gives the calls to one store a clock of its own, as it gives the store. */
	readonly [clockHook]?: (store: string) => Clock.Clock;
}

/** Connect, as a deployment serves it. */
export interface Connect<Env> {
	readonly fetch: (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response>;
	/** Whether a path is Connect's. */
	readonly isConnectPath: (path: string) => boolean;
}

/** What one request is served with. */
interface Serving {
	readonly personStore: (person: string) => Store;
	/** The store at an address, if it is one of this deployment's. */
	readonly storeAt: (address: string) => Store | undefined;
	readonly callers: Callers;
	readonly limit: Limit;
	readonly passKeys: PassKeys;
	/** The clock that a call is judged by here, for a Mac's by its store's address and for a person's by them. */
	readonly clockAt: (address: string) => Clock.Clock;
	readonly clockOf: (person: string) => Clock.Clock;
}

declare module "./generated/runtime.gen.ts" {
	interface AppEnv {
		readonly Bindings: Serving;
		/** The call, and what a person's came with, as it was sent. */
		readonly Variables: { call: Call; sent?: Uint8Array };
	}
}

const write = log(CONNECT);

/** Answers a refusal as a response. */
const answerRefusal = (refusal: Refusal, more: Record<string, string> = {}): Response => {
	const { status, body, headers } = refused(refusal);
	const all = new Headers(more);

	for (const [name, value] of Object.entries(headers)) {
		all.set(name, String(value));
	}

	return Response.json(body, { status, headers: all });
};

/** A request answered already, before its route: it was refused. */
class Answered extends Data.TaggedError("Answered")<{ readonly response: Response }> {}

/** Ends a request with a refusal. */
const turnAway = (refusal: Refusal, headers?: Record<string, string>) =>
	Effect.fail(new Answered({ response: answerRefusal(refusal, headers) }));

/** Hands a request on with the body that was read off it. None of ours that reads anything has one. */
const withBody = (c: Context<AppEnv>, body: Uint8Array<ArrayBuffer>) =>
	Effect.suspend(() => {
		const { raw } = c.req;

		if (body.length === 0) {
			return Effect.void;
		}

		// The platform lets one in with a body, and lets nobody make another like it.
		if (raw.method === "GET" || raw.method === "HEAD") {
			return Effect.fail(refuse("request.invalid", `A ${raw.method} has no body.`));
		}

		c.req.raw = new Request(raw.url, { method: raw.method, headers: raw.headers, body });

		return Effect.void;
	});

/** Where removals are asked for, which is the one thing there. */
const REMOVALS = `${API_PATH}/removals`;

/**
 * A person's call: who the deployment says they are. The body is read here, so none is ever read past
 * the most one may be.
 */
const personCall = (c: Context<AppEnv>) =>
	Effect.gen(function* () {
		const said = yield* c.env.callers(c.req.raw);
		const now = yield* c.env.clockOf(said.person).currentTimeMillis;
		const caller = { ...said, expiresAt: Math.min(said.expiresAt, now + ACTS_WITHIN) };
		const of = c.req.path === REMOVALS ? "removals" : "calls";
		yield* counted(c.env.limit, { per: "sign-in", id: caller.signIn, of });
		const sent = yield* readBody(c.req.raw);
		c.set("sent", sent);
		yield* withBody(c, sent);

		return {
			by: "person" as const,
			store: c.env.personStore(caller.person),
			caller,
			passKeys: c.env.passKeys,
		};
	}).pipe(
		Effect.catchTags({
			Unauthorized: ({ challenge }) =>
				turnAway(
					refuse("auth.unauthorized"),
					challenge === undefined ? {} : { "WWW-Authenticate": challenge },
				),
			CannotSay: () => turnAway(refuseFor("retry_later", AGAIN_SOON)),
			Refusal: (refusal) => turnAway(refusal),
			BodyTooLarge: () => turnAway(refuse("request.invalid", "The body is too large.")),
			BodyLost: () => turnAway(refuse("request.invalid", "The body was broken off.")),
			BodyLate: () => turnAway(refuse("request.timeout")),
		}),
	);

/** A Mac's call: its pass and its signature checked, and the store it names one of ours. */
const macCall = (c: Context<AppEnv>, of: OfKey) =>
	Effect.gen(function* () {
		const taken = yield* Clock.currentTimeMillis;
		const address = c.req.param("store") ?? "";
		const signed = yield* signedCall(c.req.raw, c.env, address, of);
		const store = c.env.storeAt(address);

		if (store === undefined) {
			return yield* refuse("not_found");
		}

		yield* withBody(c, signed.body);

		return {
			by: "mac" as const,
			store,
			signed: { key: signed.key.id, nonce: signed.nonce, created: signed.created },
			/** When the call came. */
			taken,
			// Its new one, for the first `seen` to carry, where the key has changed since it was given the last.
			pass: signed.hasOlderPass
				? yield* passOf(c.env.passKeys, { store: address, machine: signed.key.bytes })
				: undefined,
		};
	}).pipe(
		Effect.tapErrorTag("Refusal", ({ code }) =>
			Effect.sync(() => {
				if (code === "server.not_configured") {
					write.error(EVENTS.notConfigured, FLAG_UNSET);
				}
			}),
		),
		Effect.catchTag("Refusal", (refusal) => turnAway(refusal)),
		Effect.provideService(Clock.Clock, c.env.clockAt(c.req.param("store") ?? "")),
	);

/** Whether a Mac asks how its tunnel is, which is its answer to having been told that it changed. */
const isOfTunnel = ({ method, path }: Context<AppEnv>["req"]) =>
	method === "GET" && path.endsWith("/tunnel");

const deps: RouteDeps<AppEnv, Call> = {
	authorize: (requirements) => {
		const byPerson = requirements.some((requirement) => "BearerAuth" in requirement);

		return async (c, next) =>
			Effect.runPromise(
				Effect.gen(function* () {
					c.set(
						"call",
						yield* byPerson ? personCall(c) : macCall(c, isOfTunnel(c.req) ? "tunnel" : "calls"),
					);
					yield* Effect.promise(next);

					return undefined;
				}).pipe(Effect.catchTag("Answered", ({ response }) => Effect.succeed(response))),
			);
	},
	context: (c) => c.get("call"),
	noContext: () => answerRefusal(refuse("auth.unauthorized")),
	notAcceptable: (_c, offered) =>
		answerRefusal(refuse("request.invalid", `This answers with ${offered.join(", ")}.`)),
	invalid: (result, c) => {
		if (result.success) {
			return undefined;
		}

		const sent = c.get("sent");

		return answerRefusal(
			refuse(sent !== undefined && hasUnknownKeys(sent) ? "keys.unknown" : "request.invalid"),
		);
	},
};

const app = new Hono<AppEnv>({ router: new RegExpRouter() });

const isUpgrade = (request: Request) =>
	request.headers.get("Upgrade")?.toLowerCase() === "websocket";

/** Opens a socket to a store, answering the caller's end of it. */
const dialled = (store: Store, dial: Dial) =>
	store.dial(dial).pipe(
		// Made afresh: what a store answers is for the edge, and its headers are too.
		Effect.map(({ webSocket }) => new Response(null, { status: 101, webSocket })),
		Effect.catchTag("Refusal", (refusal) => turnAway(refusal)),
	);

const answered = async (opening: Effect.Effect<Response, Answered>): Promise<Response> =>
	Effect.runPromise(
		Effect.catchTag(opening, "Answered", ({ response }) => Effect.succeed(response)),
	);

// The two WebSockets, before the generated routes, which can't hand a socket back. A request that isn't
// an upgrade, or whose id isn't one, goes on to them, and is refused as the contract says.
app.get(`${API_PATH}/windows/:window/live`, async (c, next) => {
	const window = c.req.param("window");
	const seat = c.req.header(SEAT_HEADER);

	return isUpgrade(c.req.raw) && /^[0-9a-f]{32}$/.test(window)
		? answered(
				Effect.flatMap(personCall(c), ({ caller, store }) =>
					caller.may === "everything"
						? dialled(store, {
								to: "window",
								by: calledBy(caller),
								window,
								...(seat !== undefined && { seat }),
							})
						: turnAway(refuse("auth.not_allowed")),
				),
			)
		: next();
});

app.get(`${API_PATH}/stores/:store/live`, async (c, next) =>
	isUpgrade(c.req.raw) && /^[0-9a-f]{64}$/.test(c.req.param("store"))
		? answered(
				Effect.gen(function* () {
					const { store, signed, taken, pass } = yield* macCall(c, "live");

					return yield* dialled(store, {
						to: "live",
						by: signed,
						taken,
						...(pass !== undefined && { pass }),
					});
				}).pipe(
					// In time, whatever it waits for. A Mac that hears nothing takes us to be out of reach, and a
					// store that is asked too much at once only keeps its callers waiting.
					Effect.timeoutOrElse({
						duration: LIVE_WITHIN,
						orElse: () => turnAway(refuseFor("retry_later", AGAIN_SOON)),
					}),
				),
			)
		: next(),
);

registerRoutes(app, () => operations, deps);

app.notFound(() => answerRefusal(refuse("not_found")));

/** Our own answer to a request that failed, whatever was thrown. */
const failed = (cause: unknown): Response => {
	write.error(EVENTS.callFailed, "A request failed, and was answered with fixed text", {}, cause);

	return answerRefusal(refuse("server.defect"));
};

app.onError(failed);

const ALLOW_ALL: Limit = () => Effect.succeed(true);

const systemClock = () => Clock.Clock.defaultValue();

/**
 * An answer as it leaves: it names the latest revision this code speaks, and nobody keeps a copy, as it
 * may hold a tunnel's key or say where a person's Macs are. A socket's 101 goes as it is.
 */
const named = (response: Response): Response => {
	if (response.webSocket !== null) {
		return response;
	}

	const headers = new Headers(response.headers);
	headers.set(REVISION_HEADER, String(REVISION));
	headers.set("Cache-Control", "no-store");
	headers.set("X-Content-Type-Options", "nosniff");
	headers.set("Referrer-Policy", "no-referrer");

	return new Response(response.body, { status: response.status, headers });
};

/** Makes Connect of a deployment's parts. */
export const createConnect = <Env extends ConnectBindings>(
	options: ConnectOptions<Env>,
): Connect<Env> => {
	// One environment's are made once, as a gate reads its settings when it is made.
	const made = new WeakMap<
		Env,
		Pick<Serving, "callers" | "limit"> & { readonly passKeys: PassKeys | undefined }
	>();

	const partsOf = (env: Env) => {
		const parts = made.get(env) ?? {
			callers: options.callers(env),
			limit: options.limit?.(env) ?? ALLOW_ALL,
			passKeys: passKeysOf(env),
		};

		made.set(env, parts);

		return parts;
	};

	const serve: Connect<Env>["fetch"] = async (request, env, ctx) => {
		const { passKeys, ...parts } = partsOf(env);

		if (passKeys === undefined) {
			write.error(EVENTS.notConfigured, "The deployment has no CONNECT_KEY it can use");

			return answerRefusal(refuse("server.not_configured", KEY_UNSET));
		}

		const stores = options.store(env, ctx);

		const clockAt = options[clockHook] ?? systemClock;

		const stubOf = (id: DurableObjectId, stubOptions?: StubOptions) =>
			// SAFETY: the namespace is of the class `connectStore` answers, which is a `StoreStub`.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above: the platform's own types for a stub can't be named here
			stores.get(id, stubOptions) as StoreStub;

		const at = (id: DurableObjectId) =>
			storeOf(
				(stubOptions) => stubOf(id, stubOptions),
				env,
				(work) => {
					ctx.waitUntil(work);
				},
			);

		return app.fetch(
			request,
			{
				personStore: (person) => at(stores.idFromName(person)),
				storeAt: (address) => {
					try {
						return at(stores.idFromString(address));
					} catch {
						return undefined;
					}
				},
				...parts,
				passKeys,
				clockAt,
				clockOf: (person) => clockAt(stores.idFromName(person).toString()),
			},
			ctx,
		);
	};

	return {
		// ⛔ Nothing gets out but as an answer of ours. Thrown, a failure would be answered by whatever is in
		// front of this, with a 5xx that doesn't say it is ours. A Mac takes that for silence, by which it
		// may open its door to a device that was removed.
		fetch: async (request, env, ctx) => named(await serve(request, env, ctx).catch(failed)),
		isConnectPath: (path) => path.startsWith(PREFIX),
	};
};
