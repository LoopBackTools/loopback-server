import { describe, expect, it } from "@effect/vitest";
import type { PermissionInput, Reply } from "@loopbacktools/contract";
import { runInDurableObject } from "cloudflare:test";
import { exports, waitUntil } from "cloudflare:workers";
import { Duration, Effect, Fiber, Predicate } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import { askPermission, askQuestion } from "../../src/core/agent.ts";
import type { ExitJson } from "../../src/core/space/rpc.ts";
import { CORE } from "../../src/log/server.ts";
import { Spaces } from "../../src/core/spaces.ts";
import type { StoreNamespaces } from "../../src/core/spaces.ts";
import { loggerLayer } from "../../src/log/index.ts";
import type { AskOutcome, Caller, Wait } from "../../src/rpc/index.ts";
import { ok } from "./answered.ts";
import { core } from "./binding.ts";
import { caller, callerFor } from "./caller.ts";
import { personStub } from "./stores.ts";

/**
 * An agent's wait whose store goes away under it, on the test's clock: how long it goes on trying,
 * what its caller hears meanwhile, and what it answers in the end.
 */

const bound = {
	space: () => exports.Space,
	person: () => exports.Person,
} satisfies StoreNamespaces;

/** Lets what the stores were asked for come back: they answer in the system's time, not the test's. */
const settling = Effect.promise(
	() =>
		new Promise<void>((resolve) => {
			setTimeout(resolve, 10);
		}),
);

const lost = () =>
	Promise.reject(Object.assign(new Error("Network connection lost."), { retryable: true }));

/**
 * The core's own stores, a person's reached through stubs a test takes away: while it has, every wait
 * is rejected, and every call `calls` holds, as the platform rejects one whose connection is lost. Or it
 * loses only what the store answers those calls, each run there by then. Or it has every wait hang,
 * neither opening nor failing, until it lets them all reach the store after all.
 */
const leavingStores = (calls: (operation: string) => boolean = () => true) => {
	let away = false;
	let losing = false;
	let lostAnswers = 0;
	let waits = 0;
	let hanging: PromiseWithResolvers<void> | undefined;

	const person = new Proxy(bound.person(), {
		get: (target, key) => {
			if (key !== "getByName") {
				// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as an RPC stub answers any; no typed access names them all
				const value: unknown = Reflect.get(target, key);

				const forwarded: unknown = Predicate.isFunction(value) ? value.bind(target) : value;

				return forwarded;
			}

			return (name: string, options?: DurableObjectNamespaceGetDurableObjectOptions) => {
				// SAFETY: a store's stub serves the store's call and fetch, each taking what the client
				// hands it.
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the stub is read for the calls the wrapper forwards, with whatever the client called them with: typing it by the store's own signatures would fix what each forwards
				const stub = target.getByName(name, options) as {
					call: (operation: string, ...args: Array<unknown>) => Promise<ExitJson>;
					fetch: (request: Request) => Promise<Response>;
				};

				return {
					call: async (operation: string, ...args: Array<unknown>) => {
						if (away && calls(operation)) {
							return lost();
						}

						const answered = await stub.call(operation, ...args);

						if (losing && calls(operation)) {
							lostAnswers += 1;

							return lost();
						}

						return answered;
					},
					fetch: async (request: Request) => {
						waits += 1;
						await hanging?.promise;

						return away && calls("wait") ? lost() : stub.fetch(request);
					},
				};
			};
		},
	});

	return {
		layer: Spaces.layer({ ...bound, person: () => person }, caller, undefined, waitUntil),
		leave: () => {
			away = true;
		},
		loseAnswers: () => {
			losing = true;
		},
		comeBack: () => {
			away = false;
			losing = false;
		},
		hang: () => {
			hanging = Promise.withResolvers();
		},
		letThrough: () => {
			hanging?.resolve();
			hanging = undefined;
		},
		waits: () => waits,
		lostAnswers: () => lostAnswers,
	};
};

const QUESTION = { questions: [{ question: "Still there?" }], project: "waits-test" };

/** A wait as a blocking edge passes it, which notes at which second of the test's its caller heard. */
const hearing = (budgetMs = Infinity) => {
	const heard: Array<number> = [];
	let second = 0;
	let gone = false;

	const wait: Wait = {
		budgetMs,
		keepAliveMs: 25_000,
		progress: async () => {
			if (gone) {
				throw new Error("The caller has gone.");
			}

			heard.push(second);
		},
	};

	return {
		wait,
		heard,
		now: () => second,
		tick: () => {
			second += 1;
		},
		go: () => {
			gone = true;
		},
	};
};

type Hearing = ReturnType<typeof hearing>;

/** Lets `seconds` go by on the test's clock, one at a time, or as many of them as `done` needs. */
const pass = (hearer: Hearing, seconds: number, done: () => boolean = () => false) =>
	Effect.gen(function* () {
		for (let gone = 0; gone < seconds && !done(); gone += 1) {
			hearer.tick();
			yield* TestClock.adjust(Duration.seconds(1));
			yield* settling;
		}
	});

/** The one ask the caller has open, once its wait is open too. */
const openedBy = (ada: Caller, hearer: Hearing) =>
	Effect.gen(function* () {
		for (let tries = 0; tries < 200; tries += 1) {
			yield* settling;

			if (hearer.heard.length > 0) {
				const { body } = ok(yield* Effect.promise(() => core().Snapshots_read(ada, {})));
				const [ask] = body.open;

				if (ask !== undefined) {
					return ask.id;
				}
			}
		}

		return yield* Effect.die(new Error("No wait opened."));
	});

/** Closes the ask's wait sockets, as a store that goes away drops them. */
const dropWaits = (ada: Caller, askId: string) =>
	Effect.promise(() =>
		runInDurableObject(personStub(ada.space, ada.actor.id), (_object, state) => {
			for (const socket of state.getWebSockets(`wait:${askId}`)) {
				socket.close(1012, "Loopback was updated.");
			}
		}),
	);

/** How many of the ask's wait sockets are open in its store, each an agent waiting to it. */
const openWaits = (ada: Caller, askId: string) =>
	Effect.promise(() =>
		runInDurableObject(
			personStub(ada.space, ada.actor.id),
			(_object, state) =>
				state
					.getWebSockets(`wait:${askId}`)
					.filter((socket) => socket.readyState === WebSocket.READY_STATE_OPEN).length,
		),
	);

const I_AM: Reply = {
	outcome: "answered",
	version: 1,
	answers: [{ question: "1", selected: [], text: "I am" }],
};

const answer = (ada: Caller, askId: string, reply = I_AM) =>
	Effect.promise(async () => {
		const replied = await core().Asks_reply(ada, { id: askId, owner: ada.actor.id, reply });

		expect(replied.status).toBe(200);
	});

/** The longest the caller heard nothing, in the test's seconds, from when it first did until `end`. */
const longestSilence = (heard: ReadonlyArray<number>, end: number) =>
	Math.max(...[...heard, end].map((at, index) => at - (heard[index - 1] ?? at)));

/** How the person's replies on an ask stand in its store: handed to the agent or not, and as which prompt's. */
const handedOver = (ada: Caller, askId: string) =>
	Effect.promise(() =>
		runInDurableObject(personStub(ada.space, ada.actor.id), (_object, state) =>
			state.storage.sql
				.exec(
					`SELECT delivered_at IS NOT NULL AS delivered, prompt_id AS prompt
					FROM entries WHERE ask_id = ? AND author = 'human' ORDER BY seq`,
					askId,
				)
				.toArray(),
		),
	);

const question = (ada: Caller, wait: Wait) => askQuestion(ada, QUESTION, undefined, wait);

/** What an agent asks over `stores` and waits on, a question unless `ask` says other, and the ask it opened. */
const asking = (
	stores: ReturnType<typeof leavingStores>,
	hearer: Hearing,
	ask: (ada: Caller, wait: Wait) => Effect.Effect<AskOutcome, never, Spaces> = question,
) =>
	Effect.gen(function* () {
		const ada = callerFor("ada", crypto.randomUUID());
		let isDone = false;

		const asked = yield* ask(ada, hearer.wait).pipe(
			Effect.provide([stores.layer, loggerLayer(CORE)]),
			Effect.ensuring(
				Effect.sync(() => {
					isDone = true;
				}),
			),
			Effect.forkChild,
		);

		return { ada, asked, askId: yield* openedBy(ada, hearer), done: () => isDone };
	});

/** Minutes of the test's clock, played a second at a time, take their while on a busy machine. */
const LIMIT = { timeout: 30_000 };

describe("a wait whose store goes away", LIMIT, () => {
	it.effect(
		"brings the reply after a minute and a half, and tells its caller all the while that it is alive",
		() =>
			Effect.gen(function* () {
				const stores = leavingStores();
				const hearer = hearing();
				const { ada, asked, askId, done } = yield* asking(stores, hearer);

				stores.leave();
				yield* dropWaits(ada, askId);
				yield* pass(hearer, 90, done);
				expect(done()).toBe(false);
				// A caller gives up after 60 s of silence.
				expect(longestSilence(hearer.heard, hearer.now())).toBeLessThanOrEqual(25);

				yield* answer(ada, askId);
				stores.comeBack();
				yield* pass(hearer, 10, done);

				expect(yield* Fiber.join(asked)).toMatchObject({
					outcome: "replied",
					askId,
					reply: { answers: [{ question: "1", selected: [], text: "I am" }] },
				});
			}),
	);

	it.effect(
		"ends in words when the store never comes back, noted in one warning, and the same call rejoins the ask",
		() =>
			Effect.gen(function* () {
				const stores = leavingStores();
				const hearer = hearing();
				const { ada, asked, askId, done } = yield* asking(stores, hearer);

				stores.leave();
				yield* dropWaits(ada, askId);
				const left = hearer.now();
				yield* pass(hearer, 300, done);
				const lines = yield* TestConsole.warnLines;

				expect(yield* Fiber.join(asked)).toMatchObject({
					outcome: "waiting",
					askId,
					message: expect.stringContaining("ask_question again with the same arguments"),
				});
				expect(hearer.now() - left).toBeGreaterThan(100);
				expect(hearer.now() - left).toBeLessThan(180);
				expect(longestSilence(hearer.heard, hearer.now())).toBeLessThanOrEqual(25);
				expect(lines).toEqual([
					expect.objectContaining({ event: "core.store_unreachable", "loopback.ask.id": askId }),
				]);
				expect(JSON.stringify(lines)).not.toContain("Network connection lost.");

				stores.comeBack();
				yield* answer(ada, askId);
				expect(
					yield* askQuestion(ada, QUESTION, undefined, hearer.wait).pipe(
						Effect.provide(stores.layer),
					),
				).toMatchObject({ outcome: "replied", askId });
			}),
	);

	it.effect("counts a second time away from its own start, once its store has been back", () =>
		Effect.gen(function* () {
			const stores = leavingStores();
			const hearer = hearing();
			const { ada, asked, askId, done } = yield* asking(stores, hearer);

			for (const _time of ["first", "second"]) {
				stores.leave();
				yield* dropWaits(ada, askId);
				yield* pass(hearer, 90, done);
				stores.comeBack();
				// The longest pause there is, and a lap with the socket alive.
				yield* pass(hearer, 40, done);
			}

			expect(done()).toBe(false);
			yield* answer(ada, askId);
			yield* pass(hearer, 10, done);

			expect(yield* Fiber.join(asked)).toMatchObject({ outcome: "replied", askId });
		}),
	);

	it.effect("stops trying once its caller has gone", () =>
		Effect.gen(function* () {
			const stores = leavingStores();
			const hearer = hearing();
			const { ada, asked, askId, done } = yield* asking(stores, hearer);

			stores.leave();
			yield* dropWaits(ada, askId);
			yield* pass(hearer, 20, done);
			hearer.go();
			const tried = stores.waits();
			// The longest pause there is.
			yield* pass(hearer, 8, done);

			expect(yield* Fiber.join(asked)).toMatchObject({ outcome: "waiting", askId });
			expect(stores.waits()).toBe(tried);
		}),
	);

	it.effect("stops trying once its budget has run out", () =>
		Effect.gen(function* () {
			const stores = leavingStores();
			// In the system's time, as a wait counts its budget.
			const hearer = hearing(2000);
			const { ada, asked, askId, done } = yield* asking(stores, hearer);

			stores.leave();
			yield* dropWaits(ada, askId);
			yield* pass(hearer, 5, done);
			expect(done()).toBe(false);

			yield* Effect.promise(
				() =>
					new Promise<void>((resolve) => {
						setTimeout(resolve, 2000);
					}),
			);

			const tried = stores.waits();
			yield* pass(hearer, 8, done);

			expect(yield* Fiber.join(asked)).toMatchObject({ outcome: "waiting", askId });
			expect(stores.waits()).toBe(tried);
		}),
	);

	it.effect(
		"gives up a try that neither opens nor fails, and closes the socket that comes of it late",
		() =>
			Effect.gen(function* () {
				const stores = leavingStores();
				const hearer = hearing();
				const { ada, asked, askId, done } = yield* asking(stores, hearer);

				stores.hang();
				yield* dropWaits(ada, askId);
				const tried = stores.waits();
				yield* pass(hearer, 60, done);
				expect(done()).toBe(false);
				// Each try takes ten seconds, and a pause of at most 7.5 comes before it.
				expect(stores.waits() - tried).toBeGreaterThanOrEqual(3);
				expect(longestSilence(hearer.heard, hearer.now())).toBeLessThanOrEqual(25);

				// The store takes every one of them after all, the last still waited for.
				stores.letThrough();
				yield* pass(hearer, 20, done);
				expect(yield* openWaits(ada, askId)).toBe(1);

				yield* answer(ada, askId);
				yield* pass(hearer, 10, done);
				expect(yield* Fiber.join(asked)).toMatchObject({ outcome: "replied", askId });
			}),
	);

	it.effect("gives such a try no longer than its budget leaves", () =>
		Effect.gen(function* () {
			const stores = leavingStores();
			// In the system's time, as a wait counts its budget.
			const hearer = hearing(2000);
			const { ada, askId, done } = yield* asking(stores, hearer);

			stores.hang();
			yield* dropWaits(ada, askId);
			const tried = stores.waits();
			// Two tries at most of two seconds each, and the short pauses before them, not one of ten.
			yield* pass(hearer, 6, done);
			expect(stores.waits() - tried).toBeGreaterThanOrEqual(2);
			stores.letThrough();
		}),
	);

	it.effect("brings the reply where the store goes away as the reply is taken", () =>
		Effect.gen(function* () {
			const stores = leavingStores((operation) => operation === "takeReply");
			const hearer = hearing();
			const { ada, asked, askId, done } = yield* asking(stores, hearer);

			stores.leave();
			yield* answer(ada, askId);
			// Longer than the calls a store never answers are tried for.
			yield* pass(hearer, 30, done);
			expect(done()).toBe(false);
			stores.comeBack();
			yield* pass(hearer, 10, done);

			expect(yield* Fiber.join(asked)).toMatchObject({ outcome: "replied", askId });
		}),
	);

	// The store has it down as handed over by then, so the reply is lost for good unless the wait, opened
	// again, is told that it is there, finds it though it was handed over, and may hand it over once more.
	it.effect(
		"brings the reply where only the store's word is lost that it was noted as handed over",
		() =>
			Effect.gen(function* () {
				const stores = leavingStores((operation) => operation === "markDelivered");
				const hearer = hearing();
				const { ada, asked, askId, done } = yield* asking(stores, hearer);

				stores.loseAnswers();
				yield* answer(ada, askId);
				yield* pass(hearer, 30, done);
				expect(done()).toBe(false);
				expect(yield* handedOver(ada, askId)).toEqual([{ delivered: 1, prompt: null }]);
				// More than one call is tried for: the wait has opened again and taken the reply again.
				expect(stores.lostAnswers()).toBeGreaterThan(7);

				stores.comeBack();
				yield* pass(hearer, 10, done);
				expect(yield* Fiber.join(asked)).toMatchObject({
					outcome: "replied",
					askId,
					reply: { answers: [{ question: "1", selected: [], text: "I am" }] },
				});
			}),
	);

	it.effect("brings a named prompt its Allow where that same word is lost", () =>
		Effect.gen(function* () {
			const stores = leavingStores((operation) => operation === "markDelivered");
			const hearer = hearing();

			const prompt: PermissionInput = {
				tool: "Bash",
				input: JSON.stringify({ command: "pnpm test", description: "Run the tests" }),
				session: "session-1",
				cwd: "/Users/ada/projects/waits-test",
				agent: "",
				promptId: crypto.randomUUID(),
			};

			const { ada, asked, askId, done } = yield* asking(stores, hearer, (asker, wait) =>
				askPermission(asker, prompt, "claude-code 2.1.327", wait),
			);

			stores.loseAnswers();
			yield* answer(ada, askId, {
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: ["Allow"] }],
			});
			yield* pass(hearer, 30, done);
			expect(done()).toBe(false);
			expect(yield* handedOver(ada, askId)).toEqual([{ delivered: 1, prompt: prompt.promptId }]);
			expect(stores.lostAnswers()).toBeGreaterThan(7);

			stores.comeBack();
			yield* pass(hearer, 10, done);
			expect(yield* Fiber.join(asked)).toMatchObject({
				outcome: "replied",
				askId,
				message: expect.stringContaining('"behavior":"allow"'),
			});
		}),
	);
});

/**
 * Drops the ask's wait sockets and has its store take nothing more for `ms`, as one busy with something
 * long does, so the wait's next try hangs. Answers how many sockets the store has taken since.
 */
const holdUp = (ada: Caller, askId: string, ms: number) =>
	Effect.promise(() =>
		runInDurableObject(personStub(ada.space, ada.actor.id), (_object, state) => {
			let taken = 0;
			const accept = state.acceptWebSocket.bind(state);

			Object.assign(state, {
				acceptWebSocket: (...args: Parameters<typeof accept>) => {
					taken += 1;
					accept(...args);
				},
			});

			for (const socket of state.getWebSockets(`wait:${askId}`)) {
				socket.close(1012, "Loopback was updated.");
			}

			void state.blockConcurrencyWhile(
				() =>
					new Promise<void>((resolve) => {
						setTimeout(resolve, ms);
					}),
			);

			return () => taken;
		}),
	);

describe("a wait whose store takes its socket only once its call has answered", LIMIT, () => {
	// Through the core's own entry point, in the system's time: a test's own call never ends, and it is the
	// call's end that has the platform drop what it left to do.
	it.live("leaves no agent counted as waiting", () =>
		Effect.gen(function* () {
			const ada = callerFor("ada", crypto.randomUUID());
			const hearer = hearing(5000);
			const asked = core().askQuestion(ada, QUESTION, undefined, hearer.wait, undefined);
			const askId = yield* openedBy(ada, hearer);
			const taken = yield* holdUp(ada, askId, 8000);

			expect(yield* Effect.promise(() => asked)).toMatchObject({ outcome: "waiting", askId });
			expect(taken()).toBe(0);

			// The store answers this only once it takes calls again, the wait's before it.
			let open = yield* openWaits(ada, askId);

			for (let tries = 0; tries < 50 && (taken() === 0 || open > 0); tries += 1) {
				yield* Effect.sleep(100);
				open = yield* openWaits(ada, askId);
			}

			expect(taken()).toBe(1);
			expect(open).toBe(0);
		}),
	);
});
