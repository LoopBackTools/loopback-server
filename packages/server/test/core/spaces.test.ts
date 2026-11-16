import { describe, expect, it } from "@effect/vitest";
import { exports } from "cloudflare:workers";
import { Effect, Exit } from "effect";
import type { Space } from "../../src/core/space/object.ts";
import { RESTART_REASON, spaceClient } from "../../src/core/space/rpc.ts";
import { Spaces } from "../../src/core/spaces.ts";
import { caller } from "./caller.ts";

describe("the core's spaces", () => {
	// A core created seconds ago can run before its `Space` class is bound: `exports.Space` was
	// undefined on Cloudflare, then bound (measured on hosted Loopback's rehearsal, 2026-11-11). A
	// runtime built then must reach the class once it is, not keep what it saw first.
	it.effect(
		"reaches the Space class once it is bound, though it wasn't when they were built",
		() => {
			let bound = false;
			const namespace = () =>
				(bound ? exports.Space : undefined) as unknown as DurableObjectNamespace<Space>;
			return Effect.gen(function* () {
				const spaces = yield* Spaces;
				expect(() => spaces.idOf("lazy")).toThrow(TypeError);
				bound = true;
				expect(spaces.idOf("lazy")).toBe(exports.Space.idFromName("lazy").toString());
			}).pipe(Effect.provide(Spaces.layer(namespace, caller)));
		},
	);

	/**
	 * The core's `Space` namespace, whose first stubs are each broken by one of `refusals`, as a stub
	 * is once the space it reaches has reset: every call on it is rejected with that refusal. The
	 * stubs made after those reach the space. `made` counts the stubs, as they are made.
	 */
	const restarting = (...refusals: unknown[]) => {
		let made = 0;
		const stubOf = (real: DurableObjectStub<Space>) => {
			made += 1;
			const broken = refusals.shift();
			if (broken === undefined) return real;
			const refuse = () => Promise.reject(broken);
			return { call: refuse, fetch: refuse, erase: refuse };
		};
		const namespace = {
			get: (id: DurableObjectId) => stubOf(exports.Space.get(id)),
			getByName: (name: string) => stubOf(exports.Space.getByName(name)),
			idFromName: (name: string) => exports.Space.idFromName(name),
			idFromString: (id: string) => exports.Space.idFromString(id),
		} as unknown as DurableObjectNamespace<Space>;
		return { layer: Spaces.layer(() => namespace, caller), made: () => made };
	};

	/** A space reached without the namespace above, to set up and check what the core's spaces did. */
	const direct = (name: string) => spaceClient(() => exports.Space.getByName(name), caller);

	it.live("hands an inbox's socket to the space again when its restart refused the first", () => {
		const { layer, made } = restarting(new Error(RESTART_REASON));
		return Effect.gen(function* () {
			const spaces = yield* Spaces;
			const response = yield* spaces.connect(
				spaces.idOf(crypto.randomUUID()),
				new Request("https://space/events", { headers: { Upgrade: "websocket" } }),
			);
			expect(response.status).toBe(101);
			expect(made()).toBe(2);
			response.webSocket?.accept();
			response.webSocket?.close(1000, "Done.");
		}).pipe(Effect.provide(layer));
	});

	it.live("erases a space again when a reset refused the first", () => {
		const { layer, made } = restarting(
			Object.assign(new Error("Durable Object reset."), { durableObjectReset: true }),
		);
		return Effect.gen(function* () {
			const spaces = yield* Spaces;
			const name = crypto.randomUUID();
			yield* direct(name).open({
				actor: { id: "owner" },
				kind: "question",
				input: {
					question: "Erased?",
					options: [{ label: "Yes" }, { label: "No" }],
					project: "spaces",
				},
			});
			yield* spaces.erase(name);
			expect(made()).toBe(2);
			expect((yield* direct(name).snapshot()).open).toEqual([]);
		}).pipe(Effect.provide(layer));
	});

	it.live("never erases again a space that refused as overloaded", () => {
		const { layer, made } = restarting(
			Object.assign(new Error(RESTART_REASON), { durableObjectReset: true, overloaded: true }),
		);
		return Effect.gen(function* () {
			const spaces = yield* Spaces;
			const exit = yield* Effect.exit(spaces.erase(crypto.randomUUID()));
			expect(Exit.hasDies(exit)).toBe(true);
			expect(made()).toBe(1);
		}).pipe(Effect.provide(layer));
	});
});
