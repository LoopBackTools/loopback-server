import { describe, expect, it } from "@effect/vitest";
import { exports } from "cloudflare:workers";
import { Cause, Duration, Effect, Exit, Fiber, Predicate } from "effect";
import { TestClock } from "effect/testing";
import { SpaceUnreachable } from "../../src/core/space/services.ts";
import { Spaces } from "../../src/core/spaces.ts";
import type { StoreNamespaces } from "../../src/core/spaces.ts";
import { OURS_ALONE, storeCalls } from "../../src/restart.ts";
import type { StubOptions } from "../../src/restart.ts";
import { caller } from "./caller.ts";

/**
 * How a socket to a store is opened, by the one rule every product's stores keep (`storeCalls`): how long
 * one try may take, on the test's clock, and what becomes of a socket that opens after that.
 */

const { open } = storeCalls("restarting", (cause) => new Error("Never answered.", { cause }));

const never = () => new Promise<Response>(() => {});

/** What is handed on to run once the call has answered, noted as it comes. */
const keeping = () => {
	const kept: Array<Promise<unknown>> = [];

	return { kept, keep: (after: Promise<unknown>) => void kept.push(after) };
};

/** Lets what was sent come back: it answers in the system's time, not the test's. */
const settling = Effect.promise(
	() =>
		new Promise<void>((resolve) => {
			setTimeout(resolve, 10);
		}),
);

const seconds = (count: number) => TestClock.adjust(Duration.seconds(count));

describe("opening a socket to a store", () => {
	it.effect("gives a try up after ten seconds, and makes no other", () =>
		Effect.gen(function* () {
			const sent: Array<StubOptions | undefined> = [];

			const opening = yield* Effect.forkChild(
				open(
					(options) => {
						sent.push(options);

						return never();
					},
					true,
					keeping().keep,
				),
			);

			yield* seconds(9);
			expect(opening.pollUnsafe()).toBeUndefined();
			yield* seconds(1);

			const exit = yield* Fiber.await(opening);
			expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toEqual(
				new Error("Never answered."),
			);
			yield* seconds(60);
			expect(sent).toEqual([OURS_ALONE]);
		}),
	);

	/** What each try was sent with, where the platform refuses them all as it can't reach the store. */
	const triedWith = Effect.fnUntraced(function* (safeTwice: boolean) {
		const lost = Object.assign(new Error("Network connection lost."), { retryable: true });
		const sent: Array<StubOptions | undefined> = [];

		const opening = yield* Effect.forkChild(
			open(
				(options) => {
					sent.push(options);

					return Promise.reject(lost);
				},
				safeTwice,
				keeping().keep,
			),
		);

		yield* seconds(9);
		yield* Fiber.await(opening);

		return sent;
	});

	it.effect("is tried again by us alone, where a second try does no harm", () =>
		Effect.gen(function* () {
			expect(yield* triedWith(true)).toEqual(Array.from({ length: 6 }, () => OURS_ALONE));
		}),
	);

	it.effect("is tried once by us, and left to the platform, where it may do harm", () =>
		Effect.gen(function* () {
			expect(yield* triedWith(false)).toEqual([undefined]);
		}),
	);

	it.effect("closes a socket that opens after it was given up", () =>
		Effect.gen(function* () {
			const late = Promise.withResolvers<Response>();
			const [client, server] = Object.values(new WebSocketPair());
			const closed: Array<number> = [];
			server?.accept();
			server?.addEventListener("close", ({ code }) => closed.push(code));

			const { kept, keep } = keeping();
			const opening = yield* Effect.forkChild(open(() => late.promise, true, keep));
			yield* seconds(10);
			yield* Fiber.await(opening);
			expect(closed).toEqual([]);
			// The call answers now, so the platform has to be asked to see the closing through.
			expect(kept).toHaveLength(1);

			late.resolve(new Response(null, { status: 101, webSocket: client ?? null }));
			yield* settling;
			expect(closed).toEqual([1000]);
		}),
	);

	it.effect("leaves a socket alone that opened in time", () =>
		Effect.gen(function* () {
			const [client, server] = Object.values(new WebSocketPair());
			const closed: Array<number> = [];
			server?.accept();
			server?.addEventListener("close", ({ code }) => closed.push(code));

			const { kept, keep } = keeping();

			const answer = yield* open(
				async () => new Response(null, { status: 101, webSocket: client ?? null }),
				true,
				keep,
			);

			answer.webSocket?.accept();
			yield* seconds(60);
			yield* settling;
			expect(closed).toEqual([]);
			expect(kept).toEqual([]);
			answer.webSocket?.close(1000, "Done.");
		}),
	);

	it.effect("is how an inbox's socket is opened", () =>
		Effect.gen(function* () {
			const person = new Proxy(exports.Person, {
				get: (target, key) => {
					if (key === "get") {
						return () => ({ fetch: never });
					}

					// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers; no typed access names them all
					const value: unknown = Reflect.get(target, key);

					const forwarded: unknown = Predicate.isFunction(value) ? value.bind(target) : value;

					return forwarded;
				},
			});

			const stores = {
				space: () => exports.Space,
				person: () => person,
			} satisfies StoreNamespaces;

			const { kept, keep } = keeping();

			const opening = yield* Effect.gen(function* () {
				const spaces = yield* Spaces;

				return yield* spaces.connect(
					spaces.refOf(crypto.randomUUID(), "ada"),
					"a-ticket",
					new Request("http://inbox/events", { headers: { Upgrade: "websocket" } }),
				);
			}).pipe(Effect.provide(Spaces.layer(stores, caller, undefined, keep)), Effect.forkChild);

			yield* settling;
			yield* seconds(10);
			const exit = yield* Fiber.await(opening);
			expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(SpaceUnreachable);
			expect(kept).toHaveLength(1);
		}),
	);
});
