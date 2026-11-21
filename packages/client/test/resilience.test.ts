import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import { ApiError, make } from "../src/index.ts";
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
