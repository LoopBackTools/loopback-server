import { describe, expect, it } from "@effect/vitest";
import { runInDurableObject } from "cloudflare:test";
import { exports, waitUntil } from "cloudflare:workers";
import { Effect, Exit, Option, Predicate } from "effect";
import type { Space } from "../../src/core/space/object.ts";
import { personName, personRef, RESTART_REASON } from "../../src/core/space/rpc.ts";
import { SpaceUnreachable } from "../../src/core/space/services.ts";
import { Spaces } from "../../src/core/spaces.ts";
import { caller } from "./caller.ts";
import { personClientFor, personStub, spaceClientFor, workspaceStub } from "./stores.ts";

/** The core's own namespaces, as a core Worker binds them. */
const bound = {
	space: () => exports.Space,
	person: () => exports.Person,
};

const ADA = { id: "ada", groups: [] };

/** What a stub is made with for a call we try again ourselves: the platform then tries it no more. */
const OURS_ALONE = { retry: { maxRetries: 0 } };

/**
 * The core's `Space` namespace, whose first stubs are each broken by one of `refusals`, as a stub
 * is once the space it reaches has reset: every call on it is rejected with that refusal. An
 * `undefined` refusal leaves its stub whole. The stubs made after those reach the space. `made`
 * counts the stubs, as they are made.
 */
const restarting = (...refusals: Array<unknown>) => {
	let made = 0;

	const stubOf = (real: DurableObjectStub<Space>) => {
		made += 1;
		const broken = refusals.shift();

		if (broken === undefined) {
			return real;
		}

		const refuse = () => Promise.reject(broken);

		return { call: refuse, fetch: refuse, erase: refuse };
	};

	// SAFETY: the core reaches a space through get, getByName, idFromName and idFromString, which
	// this has.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in with only what the test calls: a whole one would answer, with what the test made up, a call the code under test makes by mistake, which throws today
	const namespace = {
		get: (id: DurableObjectId) => stubOf(exports.Space.get(id)),
		getByName: (name: string) => stubOf(exports.Space.getByName(name)),
		idFromName: (name: string) => exports.Space.idFromName(name),
		idFromString: (id: string) => exports.Space.idFromString(id),
	} as DurableObjectNamespace<Space>;

	return {
		layer: Spaces.layer(
			{ space: () => namespace, person: bound.person },
			caller,
			undefined,
			waitUntil,
		),
		made: () => made,
	};
};

/**
 * A namespace that records the options each store is reached with, by its name or its id, and reaches
 * the real one: `seen` holds them in order.
 */
const recording = <T extends Rpc.DurableObjectBranded>(real: DurableObjectNamespace<T>) => {
	const seen: Array<DurableObjectNamespaceGetDurableObjectOptions | undefined> = [];

	const namespace = new Proxy(real, {
		get: (target, key) => {
			if (key === "getByName") {
				return (name: string, options?: DurableObjectNamespaceGetDurableObjectOptions) => {
					seen.push(options);

					return target.getByName(name, options);
				};
			}

			if (key === "get") {
				return (id: DurableObjectId, options?: DurableObjectNamespaceGetDurableObjectOptions) => {
					seen.push(options);

					return target.get(id, options);
				};
			}

			// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as an RPC stub answers any; no typed access names them all
			const value: unknown = Reflect.get(target, key);

			const forwarded: unknown = Predicate.isFunction(value) ? value.bind(target) : value;

			return forwarded;
		},
	});

	return { namespace: () => namespace, seen };
};

/** What the stubs were made with that `call` reached its stores by, `watched` in turn. */
const madeFor = <A, E, R>(
	call: Effect.Effect<A, E, R>,
	watched: ReadonlyArray<ReturnType<typeof recording>["seen"]>,
) =>
	Effect.gen(function* () {
		for (const seen of watched) {
			seen.length = 0;
		}

		yield* Effect.exit(call);

		return watched.flat();
	});

describe("the core's spaces", () => {
	// A core created seconds ago can run before its `Space` class is bound: `exports.Space` was
	// undefined on Cloudflare, then bound (measured on hosted Loopback's rehearsal, 2026-11-11). A
	// runtime built then must reach the class once it is, not keep what it saw first.
	it.effect(
		"reaches the store classes once they are bound, though they weren't when they were built",
		() => {
			let ready = false;

			const lazy = {
				space: () => (ready ? bound.space() : undefined),
				person: () => (ready ? bound.person() : undefined),
			};

			return Effect.gen(function* () {
				const spaces = yield* Spaces;
				// Until then, no store of theirs can be reached, as for a call one never answered.
				expect(() => spaces.refOf("lazy")).toThrow(SpaceUnreachable);
				expect(() => spaces.refOf("lazy", "ada")).toThrow(SpaceUnreachable);
				ready = true;
				expect(spaces.refOf("lazy")).toBe(exports.Space.idFromName("lazy").toString());
				expect(spaces.refOf("lazy", "ada")).toBe(
					personRef(exports.Person.idFromName(personName("lazy", "ada")).toString()),
				);
			}).pipe(Effect.provide(Spaces.layer(lazy, caller, undefined, waitUntil)));
		},
	);

	it.live("hands an inbox's socket to the space again when its restart refused the first", () => {
		const { layer, made } = restarting(new Error(RESTART_REASON));

		return Effect.gen(function* () {
			const spaces = yield* Spaces;
			const space = crypto.randomUUID();
			const { secret } = yield* spaceClientFor(space).issueTicket("anyone");

			const response = yield* spaces.connect(
				spaces.refOf(space),
				secret,
				new Request("https://core/events", { headers: { Upgrade: "websocket" } }),
			);

			expect(response.status).toBe(101);
			expect(made()).toBe(2);
			response.webSocket?.accept();
			response.webSocket?.close(1000, "Done.");
		}).pipe(Effect.provide(layer));
	});

	it.live("erases a space again when a reset refused the first", () => {
		// The first stub lists the workspace's people; the second erases it, and is refused.
		const { layer, made } = restarting(
			undefined,
			Object.assign(new Error("Durable Object reset."), { durableObjectReset: true }),
		);

		return Effect.gen(function* () {
			const spaces = yield* Spaces;
			const name = crypto.randomUUID();
			yield* spaceClientFor(name).createGroup("Kept?");
			yield* spaces.erase(name, () => Effect.void);
			expect(made()).toBe(3);
			expect(yield* spaceClientFor(name).listGroups()).toEqual([]);
		}).pipe(Effect.provide(layer));
	});

	it.live("tells a workspace's store an edge's build again when a reset refused the first", () => {
		const { layer, made } = restarting(
			Object.assign(new Error("Durable Object reset."), { durableObjectReset: true }),
		);

		return Effect.gen(function* () {
			const spaces = yield* Spaces;
			yield* spaces.workspace(crypto.randomUUID(), ADA).edgeBuild("2026-11-26T23:00:00.000Z");
			expect(made()).toBe(2);
		}).pipe(Effect.provide(layer));
	});

	it.live("never erases again a space that refused as overloaded", () => {
		const { layer, made } = restarting(
			Object.assign(new Error(RESTART_REASON), { durableObjectReset: true, overloaded: true }),
		);

		return Effect.gen(function* () {
			const spaces = yield* Spaces;
			const exit = yield* Effect.exit(spaces.erase(crypto.randomUUID(), () => Effect.void));
			expect(Exit.hasDies(exit)).toBe(true);
			expect(made()).toBe(1);
		}).pipe(Effect.provide(layer));
	});

	it.effect("reaches every store with the deployment's location hint", () => {
		const space = recording(bound.space());
		const person = recording(bound.person());

		return Effect.gen(function* () {
			const spaces = yield* Spaces;
			const name = crypto.randomUUID();
			yield* spaces.workspace(name, ADA).page("open", null, 1);
			yield* spaces.person(name, "ada", ADA).page("open", null, 1);
			expect(space.seen).toEqual([{ ...OURS_ALONE, locationHint: "weur" }]);
			expect(person.seen).toEqual([{ ...OURS_ALONE, locationHint: "weur" }]);
		}).pipe(
			Effect.provide(
				Spaces.layer(
					{ space: space.namespace, person: person.namespace },
					caller,
					"weur",
					waitUntil,
				),
			),
		);
	});

	it.effect("names no hint when the deployment sets none", () => {
		const space = recording(bound.space());
		const person = recording(bound.person());

		return Effect.gen(function* () {
			const spaces = yield* Spaces;
			const name = crypto.randomUUID();
			yield* spaces.workspace(name, ADA).page("open", null, 1);
			yield* spaces.person(name, "ada", ADA).page("open", null, 1);
			expect(space.seen).toHaveLength(1);
			expect(person.seen).toHaveLength(1);

			for (const options of [...space.seen, ...person.seen]) {
				expect(options?.locationHint).toBeUndefined();
			}
		}).pipe(
			Effect.provide(
				Spaces.layer(
					{ space: space.namespace, person: person.namespace },
					caller,
					undefined,
					waitUntil,
				),
			),
		);
	});

	it.live(
		"leaves a call to the platform's own tries only where we never try it again ourselves",
		() => {
			const space = recording(bound.space());
			const person = recording(bound.person());

			return Effect.gen(function* () {
				const spaces = yield* Spaces;
				const name = crypto.randomUUID();

				const ada = spaces.person(name, "ada", ADA);
				const upgrade = { headers: { Upgrade: "websocket" } };

				const ours: ReadonlyArray<readonly [string, Effect.Effect<unknown, unknown>]> = [
					["a workspace's read", spaces.workspace(name, ADA).page("open", null, 1)],
					["a person's read", ada.page("open", null, 1)],
					[
						"a read by the workspace's ref",
						Effect.suspend(() => {
							const found = Option.getOrThrow(spaces.byRef(spaces.refOf(name)));

							return found.kind === "space" ? found.client.people() : Effect.void;
						}),
					],
					[
						"a read by a person's ref",
						Effect.suspend(() => {
							const found = Option.getOrThrow(spaces.byRef(spaces.refOf(name, "ada")));

							return found.kind === "person" ? found.client.findUpload("none") : Effect.void;
						}),
					],
					["whether it serves", spaces.ready(name)],
					[
						"an inbox's socket",
						spaces.connect(
							spaces.refOf(name),
							"no ticket",
							new Request("https://core/events", upgrade),
						),
					],
					["an agent's wait", Effect.scoped(spaces.wait(name, "ada", "none", 0))],
				];

				for (const [what, call] of ours) {
					expect(yield* madeFor(call, [space.seen, person.seen]), what).toEqual([OURS_ALONE]);
				}

				const once: ReadonlyArray<readonly [string, Effect.Effect<unknown, unknown>]> = [
					["a reply", ada.reply("none", { outcome: "dismissed" }, { id: "ada" })],
					["a ticket", spaces.workspace(name, ADA).issueTicket("ada")],
				];

				for (const [what, call] of once) {
					expect(yield* madeFor(call, [space.seen, person.seen]), what).toEqual([undefined]);
				}

				// The removal's number, the mark that bo is leaving, bo's rooms, then their store, and its end.
				yield* spaces.person(name, "bo", { id: "bo", groups: [] }).page("open", null, 1);

				const removed = yield* madeFor(
					spaces.removePerson(name, "bo", undefined, () => Effect.void),
					[space.seen, person.seen],
				);

				expect(removed).toEqual(Array.from({ length: 5 }, () => OURS_ALONE));

				// Someone the workspace lists, so that erasing it reaches both kinds of store.
				yield* ada.open({
					actor: { id: "ada" },
					kind: "question",
					input: { questions: [{ question: "Erased?" }], project: "spaces" },
				});

				const erased = yield* madeFor(
					spaces.erase(name, () => Effect.void),
					[space.seen, person.seen],
				);

				// The workspace's list and its erasure, then the person's rooms and their erasure.
				expect(erased).toEqual([OURS_ALONE, OURS_ALONE, OURS_ALONE, OURS_ALONE]);
			}).pipe(
				Effect.provide(
					Spaces.layer(
						{ space: space.namespace, person: person.namespace },
						caller,
						undefined,
						waitUntil,
					),
				),
			);
		},
	);

	it.live("does so where one store reaches another, too", () => {
		const space = recording(bound.space());
		const person = recording(bound.person());

		return Effect.gen(function* () {
			const spaces = yield* Spaces;
			const name = crypto.randomUUID();

			// Each store reaches the other's kind through a namespace that notes how.
			yield* Effect.promise(() =>
				runInDurableObject(personStub(name, "ada"), (_object, state) => {
					Object.defineProperty(state, "exports", {
						value: Object.create(state.exports, { Space: { value: space.namespace() } }),
					});
				}),
			);

			yield* Effect.promise(() =>
				runInDurableObject(workspaceStub(name), (_object, state) => {
					Object.defineProperty(state, "exports", {
						value: Object.create(state.exports, { Person: { value: person.namespace() } }),
					});
				}),
			);

			// A person's store registers with its workspace's at its first call.
			yield* spaces.person(name, "ada", ADA).page("open", null, 1);
			expect(space.seen).toEqual([OURS_ALONE]);

			// The workspace's store reads, and answers, another's ask in its owner's store.
			const bo = spaces.workspace(name, { id: "bo", groups: [] });
			yield* Effect.exit(bo.readTheirs("ada", "none"));
			expect(person.seen).toEqual([OURS_ALONE]);
			person.seen.length = 0;
			yield* Effect.exit(bo.replyTheirs("ada", "none", { outcome: "dismissed" }, { id: "bo" }));
			// It may read the ask first: the reply itself is the last.
			expect(person.seen.at(-1)).toBeUndefined();
			expect(person.seen.length).toBeGreaterThan(0);
		}).pipe(Effect.provide(Spaces.layer(bound, caller, undefined, waitUntil)));
	});

	it.effect("reaches a store by the ref its upload addresses and tickets carry", () =>
		Effect.gen(function* () {
			const spaces = yield* Spaces;
			const name = crypto.randomUUID();

			const asked = yield* personClientFor(name, "ada").open({
				actor: { id: "ada" },
				kind: "question",
				input: { questions: [{ question: "By ref?" }], project: "spaces" },
			});

			const ref = spaces.refOf(name, "ada");
			expect(ref).toMatch(/^p[0-9a-f]{64}$/);
			const found = spaces.byRef(ref);
			expect(Option.isSome(found) && found.value.kind).toBe("person");
			expect(Option.isSome(spaces.byRef(spaces.refOf(name)))).toBe(true);
			expect(spaces.byRef(`p${"f".repeat(64)}`)._tag).toBe("None");
			expect(spaces.byRef("f".repeat(64))._tag).toBe("None");
			expect(spaces.byRef("nonsense")._tag).toBe("None");
			expect(asked.owner).toBe("ada");
		}).pipe(Effect.provide(Spaces.layer(bound, caller, undefined, waitUntil))),
	);
});
