import { describe, expect, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import { ApiError, make } from "../src/index.ts";
import type { InboxState } from "../src/index.ts";
import { recording } from "./fakes.ts";
import type { SocketClass } from "./fakes.ts";

/**
 * A socket whose connection is always refused: an error, then a close, once listeners are on. Each
 * attempt is kept as the ticket it offered.
 */
const refusing = () => {
	const attempts: Array<string> = [];

	class Refused extends EventTarget {
		static readonly OPEN = 1;
		readyState: WebSocket["readyState"] = 0;
		constructor(_url: string, protocols: Array<string>) {
			super();
			attempts.push(protocols[1] ?? "");
			queueMicrotask(() => {
				this.readyState = 3;
				this.dispatchEvent(new Event("error"));
				this.dispatchEvent(new Event("close"));
			});
		}
		send() {}
		close() {}
	}

	const standIn: SocketClass = Refused;

	// SAFETY: the client opens a socket with a URL and its protocols, listens on it, and sends,
	// closes and reads the state of it, which these sockets do.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the fake has the members of a WebSocket the client uses; giving it every member would answer, with what the fake made up, a call the client makes by mistake, which throws today
	return { attempts, WebSocket: standIn as typeof globalThis.WebSocket };
};

const notFetching: typeof globalThis.fetch = () => Promise.reject(new Error("no network"));

/**
 * A server that hands out event tickets, each naming the feed it was asked for, and nothing else.
 *
 * SAFETY: the client fetches with a URL as a string, which is what this takes.
 */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the stand-in takes the URL string the client fetches with; taking any fetch input would have it read a Request or a URL in ways of its own, where new URL refuses a Request today
const ticketing = (async (input: string) =>
	Response.json(
		{
			ticket: `${new URL(input).searchParams.get("feed")}.pass`,
			expiresAt: "2026-01-01T00:01:00.000Z",
		},
		{ status: 201 },
	)) as typeof globalThis.fetch;

/**
 * A server that answers every request at once with `status` and the first part of a body, and holds
 * the rest open, as a large one is while it downloads, until the request's signal aborts it, as
 * `fetch` does. It keeps the signal each request was given, and `reading` is done once the client
 * has taken that first part.
 */
const holding = (status: number) => {
	const signals: Array<AbortSignal | undefined> = [];
	const reading = Deferred.makeUnsafe<void>();

	const fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
		const signal = init?.signal ?? undefined;
		signals.push(signal);

		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("{"));
				signal?.addEventListener("abort", () => controller.error(signal.reason));
			},
			// Called only once the first part is taken, since it fills the stream's queue.
			pull() {
				Deferred.doneUnsafe(reading, Exit.void);
			},
		});

		return new Response(body, { status });
	};

	return { signals, reading, fetch };
};

const shownBy = { id: "a", owner: "ada" };

/**
 * Whether each request `read` made of a `holding` server answering `status` was aborted, once it
 * was interrupted having taken the first part of the body.
 */
const abortedMidBody = (
	status: number,
	read: (client: ReturnType<typeof make>) => Effect.Effect<unknown, ApiError>,
) =>
	Effect.gen(function* () {
		const server = holding(status);
		const client = make({ baseUrl: "https://loopback.test", token: "t", fetch: server.fetch });
		const reading = yield* Effect.forkChild(read(client));
		yield* Deferred.await(server.reading);
		yield* Fiber.interrupt(reading);

		return server.signals.map((signal) => signal?.aborted);
	});

/** How many attempts were made on each feed. */
const perFeed = (attempts: ReadonlyArray<string>) => ({
	own: attempts.filter((ticket) => ticket === "loopback.ticket.own.pass").length,
	workspace: attempts.filter((ticket) => ticket === "loopback.ticket.workspace.pass").length,
});

/** Lets the test clock's moves and the socket's microtasks play out. */
const advance = (millis: number) =>
	Effect.gen(function* () {
		for (let step = 0; step < millis / 50; step += 1) {
			yield* TestClock.adjust("50 millis");
			yield* Effect.promise(
				() =>
					new Promise<void>((resolve) => {
						queueMicrotask(resolve);
					}),
			);
		}
	});

/** A refusal from a sign-in service, as the error its client throws carries the status it answered. */
class TokenRefused extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

/**
 * Both feeds followed by a client whose token source is refused with `status` every time it's
 * asked, onto `socket`: the fiber following them, and how many times a token was asked for.
 */
const followingRefused = (status: number, socket: ReturnType<typeof refusing>) =>
	Effect.gen(function* () {
		let asked = 0;

		const client = make({
			baseUrl: "https://loopback.test",
			token: () => {
				asked += 1;

				return Promise.reject(new TokenRefused(status, "No token was issued."));
			},
			fetch: ticketing,
			WebSocket: socket.WebSocket,
		});

		const following = yield* Effect.forkChild(Stream.runDrain(client.events));

		return { following, asked: () => asked };
	});

/** What a token source's error carries of the refusal it met, read or not. */
interface RefusalFields {
	readonly status?: number | string;
	readonly code?: number | string;
}

/** The `ApiError` a whoami fails with when the token source throws an error carrying `refusal`. */
const refusedWith = (refusal: RefusalFields) =>
	Effect.flip(
		make({
			baseUrl: "https://loopback.test",
			token: () => Promise.reject(Object.assign(new Error("No token was issued."), refusal)),
			fetch: notFetching,
		}).whoami,
	);

/** For a case that plays a minute or more of reconnects on the test's clock: past the usual limit on a busy Mac. */
const LONG_ON_ITS_CLOCK = 30_000;

describe("the client, when things go wrong", () => {
	it.effect("waits longer after each refused connection", () =>
		Effect.gen(function* () {
			const socket = refusing();

			const client = make({
				baseUrl: "https://loopback.test",
				token: "t",
				fetch: ticketing,
				WebSocket: socket.WebSocket,
			});

			const following = yield* Effect.forkChild(Stream.runDrain(client.events));
			// Retries start at half a second and double, with jitter of at most a fifth either way,
			// so two seconds hold each feed's first attempt and two retries, never a third.
			yield* advance(2000);
			expect(perFeed(socket.attempts)).toEqual({ own: 3, workspace: 3 });
			expect(socket.attempts).toHaveLength(6);
			yield* Fiber.interrupt(following);
		}),
	);

	it.effect("keeps reconnecting when a fresh token cannot be had", () =>
		Effect.gen(function* () {
			const socket = refusing();
			let asked = 0;

			const client = make({
				baseUrl: "https://loopback.test",
				token: () => {
					asked += 1;

					return asked === 1 ? Promise.reject(new Error("signed out")) : "t";
				},
				fetch: ticketing,
				WebSocket: socket.WebSocket,
			});

			const following = yield* Effect.forkChild(Stream.runDrain(client.events));
			yield* advance(1000);
			expect(asked).toBeGreaterThan(1);
			expect(socket.attempts.length).toBeGreaterThan(0);
			yield* Fiber.interrupt(following);
		}),
	);

	it.effect("stops following the feeds when a token is refused for good, as 403", () =>
		Effect.gen(function* () {
			const socket = refusing();
			const followed = yield* followingRefused(403, socket);
			// The backoff alone would have asked for a token three times on each feed by now.
			yield* advance(2000);
			// One attempt on each feed, and none of them got as far as a socket.
			expect(followed.asked()).toBe(2);
			expect(socket.attempts).toEqual([]);
			const exit = yield* Fiber.await(followed.following);
			const failure = Exit.isFailure(exit) && Cause.squash(exit.cause);
			expect(failure).toBeInstanceOf(ApiError);
			expect(failure).toMatchObject({ status: 403, code: "token" });
		}),
	);

	it.effect("stops following the feeds once six tokens in a row are refused as stale, as 401", () =>
		Effect.gen(function* () {
			const followed = yield* followingRefused(401, refusing());
			// Five refusals on each feed, half a second, one, two and four apart: a fresh one may yet do.
			yield* advance(6000);
			expect(followed.following.pollUnsafe()).toBeUndefined();
			// The sixth comes eight seconds after the fifth, give or take the jitter.
			yield* advance(14_000);
			expect(followed.asked()).toBeLessThanOrEqual(12);
			const exit = followed.following.pollUnsafe();
			const failure = exit !== undefined && Exit.isFailure(exit) && Cause.squash(exit.cause);
			expect(failure).toMatchObject({ status: 401, code: "token" });
			const askedByThen = followed.asked();
			yield* advance(20_000);
			expect(followed.asked()).toBe(askedByThen);
		}),
	);

	it.effect(
		"counts the credentials refused as stale afresh after anything else goes wrong",
		() =>
			Effect.gen(function* () {
				const asked = { own: 0, workspace: 0 };

				const client = make({
					baseUrl: "https://loopback.test",
					token: "t",
					// Each feed's every fifth ticket is refused by a fault of the server's, and the rest as stale.
					fetch: async (input) => {
						const { searchParams } = new URL(new Request(input).url);
						const feed = searchParams.get("feed") === "own" ? "own" : "workspace";
						asked[feed] += 1;

						return Response.json({}, { status: asked[feed] % 5 === 0 ? 503 : 401 });
					},
					WebSocket: refusing().WebSocket,
				});

				const following = yield* Effect.forkChild(Stream.runDrain(client.events));
				yield* advanceThrough(90_000);
				expect(asked.own).toBeGreaterThan(10);
				expect(asked.workspace).toBeGreaterThan(10);
				expect(following.pollUnsafe()).toBeUndefined();
				yield* Fiber.interrupt(following);
			}),
		LONG_ON_ITS_CLOCK,
	);

	it.effect("says the inbox has stopped, and why, before it fails with a refusal for good", () =>
		Effect.gen(function* () {
			const client = make({
				baseUrl: "https://loopback.test",
				token: () => Promise.reject(new TokenRefused(403, "You're not in this workspace.")),
				fetch: ticketing,
				WebSocket: refusing().WebSocket,
			});

			const states: Array<InboxState> = [];

			const following = yield* Effect.forkChild(
				Stream.runForEach(client.inbox, (state) => Effect.sync(() => states.push(state))),
			);

			yield* advance(500);
			const exit = yield* Fiber.await(following);
			expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({ status: 403 });
			expect(states.at(-1)?.status).toBe("stopped");
			expect(states.at(-1)?.refusal).toMatchObject({
				status: 403,
				message: "You're not in this workspace.",
			});
		}),
	);

	for (const status of [503, 429, 401]) {
		it.effect(`keeps reconnecting when a token is refused for now, as ${status}`, () =>
			Effect.gen(function* () {
				const socket = refusing();
				const followed = yield* followingRefused(status, socket);
				yield* advance(2000);
				// Two seconds hold each feed's first attempt and two retries, never a third.
				expect(followed.asked()).toBeGreaterThanOrEqual(4);
				expect(followed.following.pollUnsafe()).toBeUndefined();
				yield* Fiber.interrupt(followed.following);
			}),
		);
	}

	it.effect("fails with the status and code a token source's refusal carries", () =>
		Effect.gen(function* () {
			expect(yield* refusedWith({ status: 403 })).toMatchObject({
				status: 403,
				code: "token",
				message: "No token was issued.",
			});
			expect(yield* refusedWith({ status: 403, code: "not_a_member" })).toMatchObject({
				status: 403,
				code: "not_a_member",
			});
			// A status that isn't one, or a code that isn't a string, says nothing.
			expect(yield* refusedWith({ status: "403", code: 7 })).toMatchObject({
				status: 0,
				code: "token",
			});
		}),
	);

	it.effect("fails with an ApiError, never a defect, when a token or a body is unusable", () =>
		Effect.gen(function* () {
			const noToken = make({
				baseUrl: "https://loopback.test",
				token: () => Promise.reject(new Error("signed out")),
				fetch: notFetching,
			});

			const garbled = make({
				baseUrl: "https://loopback.test",
				token: "t",
				fetch: async () => new Response("<html>", { status: 200 }),
			});

			const attempts: ReadonlyArray<Effect.Effect<unknown, ApiError>> = [
				noToken.whoami,
				garbled.whoami,
				noToken.reply({ id: "a", owner: "ada" }, { outcome: "dismissed" }),
			];

			for (const attempt of attempts) {
				const exit = yield* Effect.exit(attempt);
				expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(false);
				expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(ApiError);
			}
		}),
	);
});

/** A refusal as a core on its way answers, with `Retry-After` when it's given. */
const retryLater = (retryAfter: string | undefined) =>
	Response.json(
		{ code: "core.retry_later", message: "The workspace's core is on its way." },
		{ status: 503, headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter } },
	);

/** The test clock's time as these tests start it: Thu, 06 Nov 2031 08:49:07 GMT. */
const NOW = Date.UTC(2031, 10, 6, 8, 49, 7);

/** The `retryAfter` of the `ApiError` a whoami answered with `response` fails with, at `NOW`. */
const waitAskedBy = (response: () => Response) =>
	Effect.gen(function* () {
		yield* TestClock.setTime(NOW);

		const client = make({
			baseUrl: "https://loopback.test",
			token: "t",
			fetch: async () => response(),
		});

		const error = yield* Effect.flip(client.whoami);
		expect(error).toBeInstanceOf(ApiError);

		return error.retryAfter;
	});

/** One turn of the platform's tasks, as a request over the network takes at least. */
const aTask = () =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, 0);
	});

/**
 * A server that refuses every event ticket with `retryLater(retryAfter)`, a task after it is asked,
 * and the feeds it was asked for, one for each request. Answering on a task of its own, it lets
 * a client that asks again at once be seen asking too often, where one answered without a task
 * would starve the test's timers.
 */
const ticketsLater = (retryAfter: string | undefined) => {
	const { calls, fetch } = recording({
		"POST /api/v1/events/tickets": async () => {
			await aTask();

			return retryLater(retryAfter);
		},
	});

	const asked = () =>
		perFeed(
			calls.map(({ url }) => `loopback.ticket.${new URL(url).searchParams.get("feed")}.pass`),
		);

	return { asked, fetch };
};

/** Lets the test clock's moves and a refusal's body, read on the platform's tasks, play out. */
const advanceThrough = (millis: number) =>
	Effect.gen(function* () {
		for (let step = 0; step < millis / 50; step += 1) {
			yield* TestClock.adjust("50 millis");
			yield* Effect.promise(aTask);
		}
	});

/**
 * Follows the feeds of a client whose event tickets are refused with `retryAfter`, from `NOW`, and
 * how many tickets each feed had asked for at each of `checks`, in milliseconds from then.
 */
const reconnecting = (retryAfter: string | undefined, checks: ReadonlyArray<number>) =>
	Effect.gen(function* () {
		yield* TestClock.setTime(NOW);
		const server = ticketsLater(retryAfter);

		const client = make({
			baseUrl: "https://loopback.test",
			token: "t",
			fetch: server.fetch,
			WebSocket: refusing().WebSocket,
		});

		const following = yield* Effect.forkChild(Stream.runDrain(client.events));
		const seen: Array<ReturnType<typeof perFeed>> = [];
		let at = 0;

		for (const check of checks) {
			yield* advanceThrough(check - at);
			at = check;
			seen.push(server.asked());
		}

		yield* Fiber.interrupt(following);

		return seen;
	});

/** A response with `status` and `body` asking for seven seconds' wait. */
const sevenSeconds = (status: number, body: string) =>
	new Response(body, { status, headers: { "Retry-After": "7" } });

/** A client whose every request is answered `sevenSeconds(status, body)`. */
const answering = (status: number, body: string) =>
	make({
		baseUrl: "https://loopback.test",
		token: "t",
		fetch: async () => sevenSeconds(status, body),
	});

describe("a wait Loopback asks for with Retry-After", () => {
	it.effect("is read from delta-seconds, in milliseconds", () =>
		Effect.gen(function* () {
			expect(yield* waitAskedBy(() => retryLater("5"))).toBe(5000);
			expect(yield* waitAskedBy(() => retryLater("05"))).toBe(5000);
			expect(yield* waitAskedBy(() => retryLater("0"))).toBe(0);
		}),
	);

	it.effect("is read from an HTTP-date in any of its three forms, from now", () =>
		Effect.gen(function* () {
			// IMF-fixdate, then the obsolete RFC 850 and asctime forms a recipient still takes.
			expect(yield* waitAskedBy(() => retryLater("Thu, 06 Nov 2031 08:49:37 GMT"))).toBe(30_000);
			expect(yield* waitAskedBy(() => retryLater("Thursday, 06-Nov-31 08:49:37 GMT"))).toBe(30_000);
			expect(yield* waitAskedBy(() => retryLater("Thu Nov  6 08:49:37 2031"))).toBe(30_000);
			expect(yield* waitAskedBy(() => retryLater("Thu Nov 06 08:49:37 2031"))).toBe(30_000);
		}),
	);

	it.effect("is 0 for a date already past, an RFC 850 year more than 50 years on among them", () =>
		Effect.gen(function* () {
			expect(yield* waitAskedBy(() => retryLater("Thu, 06 Nov 2031 08:48:37 GMT"))).toBe(0);
			// 94 is 2094, more than 50 years after 2031, so it is 1994.
			expect(yield* waitAskedBy(() => retryLater("Sunday, 06-Nov-94 08:49:37 GMT"))).toBe(0);
		}),
	);

	it.effect("is a minute at most", () =>
		Effect.gen(function* () {
			expect(yield* waitAskedBy(() => retryLater("61"))).toBe(60_000);
			expect(yield* waitAskedBy(() => retryLater("3600"))).toBe(60_000);
			expect(yield* waitAskedBy(() => retryLater("99999999999999999999999"))).toBe(60_000);
			expect(yield* waitAskedBy(() => retryLater("Thu, 06 Nov 2031 10:49:07 GMT"))).toBe(60_000);
		}),
	);

	it.effect("is absent when the header is, or doesn't parse", () =>
		Effect.gen(function* () {
			const unreadable = [
				undefined,
				"",
				"soon",
				"-5",
				"5.5",
				"5s",
				"5, 10",
				"2031-11-06T08:49:37Z",
				"Thu, 06 Nov 2031 08:49:37 UTC",
				"Thu, 6 Nov 2031 08:49:37 GMT",
				"Mon, 31 Feb 2031 08:49:37 GMT",
				"Thu, 06 Nov 2031 24:49:37 GMT",
				"Thu, 06 Fov 2031 08:49:37 GMT",
			];

			for (const header of unreadable) {
				const error = yield* Effect.flip(
					make({
						baseUrl: "https://loopback.test",
						token: "t",
						fetch: async () => retryLater(header),
					}).whoami,
				);

				expect(error, String(header)).toMatchObject({ status: 503, code: "core.retry_later" });
				expect(error, String(header)).not.toHaveProperty("retryAfter");
			}
		}),
	);

	it.effect("is read from every response the client fails with, and none that never came", () =>
		Effect.gen(function* () {
			// A refusal, a body that isn't the contract, a file's refusal and a sign-in's.
			const answered: ReadonlyArray<Effect.Effect<unknown, ApiError>> = [
				answering(503, "{}").whoami,
				answering(200, "<html>").whoami,
				answering(503, "{}").file("u", shownBy),
				answering(503, "{}").agentSignIn,
			];

			for (const call of answered) {
				expect(yield* Effect.flip(call)).toHaveProperty("retryAfter", 7000);
			}

			const unreached = make({
				baseUrl: "https://loopback.test",
				token: "t",
				fetch: () => Promise.reject(new Error("offline")),
			});

			const unsigned = make({
				baseUrl: "https://loopback.test",
				token: () => Promise.reject(new Error("signed out")),
				fetch: async () => sevenSeconds(503, "{}"),
			});

			const neverCame: ReadonlyArray<Effect.Effect<unknown, ApiError>> = [
				unreached.whoami,
				unreached.agentSignIn,
				unsigned.whoami,
			];

			for (const call of neverCame) {
				const error = yield* Effect.flip(call);
				expect(error.status).toBe(0);
				expect(error).not.toHaveProperty("retryAfter");
			}
		}),
	);

	it.effect("holds a feed's next ticket until it has passed, in delta-seconds", () =>
		Effect.gen(function* () {
			// The backoff alone would have asked four times each by five seconds.
			const seen = yield* reconnecting("5", [4900, 5200]);
			expect(seen).toEqual([
				{ own: 1, workspace: 1 },
				{ own: 2, workspace: 2 },
			]);
		}),
	);

	it.effect("holds a feed's next ticket until an HTTP-date, then backs off as before", () =>
		Effect.gen(function* () {
			// Asked again at 30 s, when the date has passed, then about a second later on the backoff.
			const seen = yield* reconnecting("Thu, 06 Nov 2031 08:49:37 GMT", [29_900, 30_200, 31_500]);
			expect(seen).toEqual([
				{ own: 1, workspace: 1 },
				{ own: 2, workspace: 2 },
				{ own: 3, workspace: 3 },
			]);
		}),
	);

	it.effect(
		"holds a feed's next ticket a minute at most",
		() =>
			Effect.gen(function* () {
				const seen = yield* reconnecting("3600", [59_900, 60_200]);
				expect(seen).toEqual([
					{ own: 1, workspace: 1 },
					{ own: 2, workspace: 2 },
				]);
			}),
		LONG_ON_ITS_CLOCK,
	);

	it.effect("leaves the backoff as it is when the wait is shorter, absent or unreadable", () =>
		Effect.gen(function* () {
			// Retries start at half a second and double, with jitter of at most a fifth either way, so
			// two seconds hold each feed's first attempt and two retries, never a third.
			for (const retryAfter of ["0", undefined, "soon", "-5"]) {
				const seen = yield* reconnecting(retryAfter, [2000]);
				expect(seen, String(retryAfter)).toEqual([{ own: 3, workspace: 3 }]);
			}
		}),
	);
});

describe("a read interrupted while its body is coming", () => {
	it.effect("aborts a file's request when it's interrupted while its body is coming", () =>
		Effect.gen(function* () {
			const aborted = yield* abortedMidBody(200, (client) => client.file("u", shownBy));
			expect(aborted).toEqual([true]);
		}),
	);

	it.effect("aborts a JSON read's request when it's interrupted while its body is coming", () =>
		Effect.gen(function* () {
			const aborted = yield* abortedMidBody(200, (client) => client.ask(shownBy));
			expect(aborted).toEqual([true]);
		}),
	);

	it.effect("aborts a refused request when it's interrupted while its problem is coming", () =>
		Effect.gen(function* () {
			const aborted = yield* abortedMidBody(409, (client) => client.ask(shownBy));
			expect(aborted).toEqual([true]);
		}),
	);
});
