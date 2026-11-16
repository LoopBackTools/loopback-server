import { describe, expect, it } from "@effect/vitest";
import { exports } from "cloudflare:workers";
import { Effect, Exit } from "effect";
import type { Space } from "../../src/core/space/object.ts";
import { RESTART_REASON } from "../../src/core/space/rpc.ts";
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
	 * The core's `Space` namespace, with stubs whose next `fetch` or `erase` is rejected with what is
	 * queued for it, as one that reaches a space as it restarts is; and how many stubs each was made on.
	 */
	const restarting = (refusals: { fetch?: unknown[]; erase?: unknown[] }) => {
		const made = { fetch: 0, erase: 0 };
		const meeting = <A>(method: "fetch" | "erase", go: () => Promise<A>) => {
			made[method] += 1;
			const refusal = refusals[method]?.shift();
			return refusal === undefined ? go() : Promise.reject(refusal);
		};
		const stubOf = (real: DurableObjectStub<Space>) => ({
			call: (...args: Parameters<typeof real.call>) => real.call(...args),
			fetch: (request: Request) => meeting("fetch", () => real.fetch(request)),
			erase: () => meeting("erase", () => real.erase()),
		});
		const namespace = {
			get: (id: DurableObjectId) => stubOf(exports.Space.get(id)),
			getByName: (name: string) => stubOf(exports.Space.getByName(name)),
			idFromName: (name: string) => exports.Space.idFromName(name),
			idFromString: (id: string) => exports.Space.idFromString(id),
		} as unknown as DurableObjectNamespace<Space>;
		return { layer: Spaces.layer(() => namespace, caller), made };
	};

	it.live("hands an inbox's socket to the space again when its restart refused the first", () => {
		const { layer, made } = restarting({ fetch: [new Error(RESTART_REASON)] });
		return Effect.gen(function* () {
			const spaces = yield* Spaces;
			const response = yield* spaces.connect(
				spaces.idOf(crypto.randomUUID()),
				new Request("https://space/events", { headers: { Upgrade: "websocket" } }),
			);
			expect(response.status).toBe(101);
			expect(made.fetch).toBe(2);
			response.webSocket?.accept();
			response.webSocket?.close(1000, "Done.");
		}).pipe(Effect.provide(layer));
	});

	it.live("erases a space again when a reset refused the first", () => {
		const { layer, made } = restarting({
			erase: [Object.assign(new Error("Durable Object reset."), { durableObjectReset: true })],
		});
		return Effect.gen(function* () {
			const spaces = yield* Spaces;
			const name = crypto.randomUUID();
			yield* spaces.of(name).open({
				actor: { id: "owner" },
				kind: "question",
				input: {
					question: "Erased?",
					options: [{ label: "Yes" }, { label: "No" }],
					project: "spaces",
				},
			});
			yield* spaces.erase(name);
			expect(made.erase).toBe(2);
			expect((yield* spaces.of(name).snapshot()).open).toEqual([]);
		}).pipe(Effect.provide(layer));
	});

	it.live("never erases again a space that refused as overloaded", () => {
		const { layer, made } = restarting({
			erase: [
				Object.assign(new Error(RESTART_REASON), { durableObjectReset: true, overloaded: true }),
			],
		});
		return Effect.gen(function* () {
			const spaces = yield* Spaces;
			const exit = yield* Effect.exit(spaces.erase(crypto.randomUUID()));
			expect(Exit.hasDies(exit)).toBe(true);
			expect(made.erase).toBe(1);
		}).pipe(Effect.provide(layer));
	});
});
