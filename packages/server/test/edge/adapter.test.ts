// The core's adapter (`coreCalls`), the one code that calls a core, over a core of each release it
// meets: this code's, answering the treaty at revision 2, and a 0.10.0 core's, answering bare and
// throwing its refusals, as a stand-in of the shape a 0.10.0 core's binding hands back (its values
// structured-cloned, its errors marked `remote`). What the adapter sends, what it raises, and the
// line it writes, read from the console.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { Effect } from "effect";
import { logUnhandled } from "../../src/edge/run.ts";
import { CODE_TEXT, fromResult } from "../../src/log/service.ts";
import { adapter, coreCalls, failedCallOf, upgradeFailureOf } from "../../src/rpc/calls.ts";
import type { CallingAs } from "../../src/rpc/calls.ts";
import type { CoreRpc } from "../../src/rpc/wire.ts";

/** Who calls, as the edge does: its paging lines' service and event, the workspace and the request. */
const EDGE_AS: CallingAs = {
	service: { name: "loopback-edge" },
	event: "edge.core_failed",
	space: "acme",
	requestId: "request-1",
};

const ADA = {
	space: "acme",
	actor: { id: "ada" },
	role: "owner",
	freshUntil: "unbounded",
} as const;

/** An error as it comes back over RPC: of a name, with its message, marked `remote`. */
const remote = (name: string, message: string) =>
	Object.assign(new Error(message), { name, remote: true });

/** Every call a stand-in core was made with, by its method: its arguments as they came. */
type Made = Array<readonly [string, ReadonlyArray<unknown>]>;

/** A stand-in core whose every call answers what `answer` says for it, noting what it was made with. */
const standIn = (made: Made, answer: (method: string) => Promise<object | undefined>): CoreRpc =>
	// SAFETY: a stand-in answering every name, as a binding's stub does, which the adapter reads as one.
	// oxlint-disable-next-line anti-slop/no-chained-type-assertions, quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- a stub answers any name, which no typed object literal can name one by one
	new Proxy(
		{},
		{
			get:
				(_target, method) =>
				async (...args: ReadonlyArray<unknown>) => {
					made.push([String(method), args]);

					return answer(String(method));
				},
		},
	) as unknown as CoreRpc;

let errors: MockInstance;
let warnings: MockInstance;

beforeEach(() => {
	errors = vi.spyOn(console, "error").mockImplementation(() => {});
	warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
	vi.restoreAllMocks();
});

/** The first argument of each call a console spy caught: the lines written. */
const linesOf = (spy: MockInstance) => spy.mock.calls.map(([line]: ReadonlyArray<unknown>) => line);

/** What this code's core answers each call of a test below: data, a defect, or a store that didn't answer. */
const answerTo = async (method: string): Promise<object> => {
	switch (method) {
		case "Session_whoami":
			return { rpc: 2, ok: true, data: { status: 200, body: { space: "acme" } } };
		case "Asks_read":
			return {
				rpc: 2,
				ok: false,
				error: { code: "CallDied", message: "The call died.", incident: "incident-1" },
			};
		default:
			return { rpc: 2, ok: false, error: { code: "StoreUnreachable", message: "A store didn't." } };
	}
};

describe("the core's adapter, over this code's core", () => {
	it("names rpc in the caller, and as a host's call's last argument at its full arity", async () => {
		const made: Made = [];

		const core = coreCalls(
			standIn(made, async () => ({ rpc: 2, ok: true, data: undefined })),
			EDGE_AS,
		);

		await core.Session_whoami(ADA, {});
		await core.ready("acme");
		await core.keepPicture("acme", { kind: "workspace" }, "AAAAAAAAAAAAAAAAAAAAAA");
		await core.pause("acme", [], 7);

		expect(made).toEqual([
			["Session_whoami", [{ ...ADA, rpc: 2 }, {}]],
			["ready", ["acme", 2]],
			[
				"keepPicture",
				["acme", { kind: "workspace" }, "AAAAAAAAAAAAAAAAAAAAAA", undefined, undefined, 2],
			],
			["pause", ["acme", [], 7, 2]],
		]);
	});

	it("answers its data, and raises a failure in the caller, paging an error for a defect and a warning for a store", async () => {
		const core = coreCalls(standIn([], answerTo), EDGE_AS);

		expect(await core.Session_whoami(ADA, {})).toEqual({ status: 200, body: { space: "acme" } });
		await expect(core.Asks_read(ADA, { id: "x", owner: "ada" })).rejects.toMatchObject({
			call: "Asks_read",
			error: { code: "CallDied", incident: "incident-1" },
		});
		await expect(core.ready("acme")).rejects.toMatchObject({ error: { code: "StoreUnreachable" } });

		expect(linesOf(errors)).toEqual([
			expect.objectContaining({
				event: "edge.core_failed",
				"error.type": "CallDied",
				"loopback.call": "Asks_read",
				"loopback.space.id": "acme",
				"loopback.request.id": "request-1",
				"loopback.incident.id": "incident-1",
				"exception.type": "CallFailed",
			}),
		]);
		expect(linesOf(warnings)).toEqual([
			expect.objectContaining({
				event: "edge.core_failed",
				"error.type": "StoreUnreachable",
				"loopback.call": "ready",
			}),
		]);
	});

	it("reads a tagged answer that doesn't decode as a defect, and pages it", async () => {
		const core = coreCalls(
			standIn([], async () => ({ rpc: 2, ok: false, error: { code: "NoSuchCode" } })),
			EDGE_AS,
		);

		await expect(core.ready("acme")).rejects.toMatchObject({ error: { code: "CallDied" } });
		expect(linesOf(errors)).toHaveLength(1);
	});

	it("rethrows a platform fault as it came, remembering its call for the caller's line", async () => {
		const fault = remote("Error", "Network connection lost.");

		const core = coreCalls(
			standIn([], async () => {
				throw fault;
			}),
			EDGE_AS,
		);

		await expect(core.ready("acme")).rejects.toBe(fault);
		expect(failedCallOf(fault)).toEqual({ "loopback.call": "ready", "loopback.space.id": "acme" });
		expect([...linesOf(errors), ...linesOf(warnings)]).toEqual([]);
	});

	it("pages a socket's upgrade answered 500 with the core's own incident, and keeps the failure by the answer", async () => {
		const answer = Response.json(
			{
				code: "server.defect",
				message: "Something went wrong in Loopback. Incident core-incident-7.",
			},
			{ status: 500 },
		);

		const core = coreCalls(
			standIn([], async () => answer),
			EDGE_AS,
		);

		expect(await core.fetch(new Request("https://core/socket"))).toBe(answer);
		expect(linesOf(errors)).toEqual([
			expect.objectContaining({
				"error.type": "CallDied",
				"loopback.call": "fetch",
				"loopback.incident.id": "core-incident-7",
			}),
		]);
		expect(upgradeFailureOf(answer)).toMatchObject({
			call: "fetch",
			error: { code: "CallDied", incident: "core-incident-7" },
		});
	});

	it("writes no line for the core's own Worker, which isn't alerted", async () => {
		const core = coreCalls(
			standIn([], async () => ({
				rpc: 2,
				ok: false,
				error: { code: "CallDied", message: "", incident: "i" },
			})),
			{ ...EDGE_AS, quiet: true },
		);

		await expect(core.ready("acme")).rejects.toMatchObject({ error: { code: "CallDied" } });
		expect(linesOf(errors)).toEqual([]);
	});
});

describe("the core's adapter, over a 0.10.0 core", () => {
	it("serves an answered call's bare value as its data", async () => {
		const core = coreCalls(
			standIn([], async (method) =>
				method === "ready" ? undefined : { status: 200, body: { space: "acme" } },
			),
			EDGE_AS,
		);

		expect(await core.Session_whoami(ADA, {})).toEqual({ status: 200, body: { space: "acme" } });
		expect(await core.ready("acme")).toBeUndefined();
		expect([...linesOf(errors), ...linesOf(warnings)]).toEqual([]);
	});

	it("reads its thrown StoreUnreachable and CallDied as the same failures, and pages a CallDied", async () => {
		const core = coreCalls(
			standIn([], async (method) => {
				throw method === "ready"
					? remote("StoreUnreachable", "A store didn't answer. The core logged why.")
					: remote("CallDied", "A call to the core died. The core logged why.");
			}),
			EDGE_AS,
		);

		await expect(core.ready("acme")).rejects.toMatchObject({ error: { code: "StoreUnreachable" } });
		await expect(core.Asks_read(ADA, { id: "x", owner: "ada" })).rejects.toMatchObject({
			error: { code: "CallDied", incident: expect.any(String) },
		});

		expect(linesOf(errors)).toEqual([
			expect.objectContaining({ "error.type": "CallDied", "loopback.call": "Asks_read" }),
		]);
		expect(linesOf(warnings)).toEqual([
			expect.objectContaining({ "error.type": "StoreUnreachable", "loopback.call": "ready" }),
		]);
	});

	it("reads a socket's upgrade it threw CallDied for as that failure, and pages it", async () => {
		const core = coreCalls(
			standIn([], async () => {
				throw remote("CallDied", "A call to the core died. The core logged why.");
			}),
			EDGE_AS,
		);

		await expect(core.fetch(new Request("https://core/socket"))).rejects.toMatchObject({
			call: "fetch",
			error: { code: "CallDied", incident: expect.any(String) },
		});
		expect(linesOf(errors)).toEqual([
			expect.objectContaining({ "error.type": "CallDied", "loopback.call": "fetch" }),
		]);
	});

	it("gives each name it reads its own code's text: fixed where the code has it, the rejection's own where its setting says it", async () => {
		const read = adapter({
			calls: ["ready"],
			raw: [],
			codes: ["StoreUnreachable", "CallDied", "CoreBehind", "NotConfigured"],
			wire: (_call, args) => args,
			legacyNames: {
				StoreUnreachable: "StoreUnreachable",
				Behind: "CoreBehind",
				Unset: "NotConfigured",
			},
			pages: false,
		});

		/** What the adapter raises for a call the stand-in rejects with an error of `name`. */
		const thrown = async (name: string, message: string) => {
			const stub = standIn([], async () => {
				throw remote(name, message);
			});

			// SAFETY: the adapter answers each of the spec's calls with the call it makes, as `coreCalls` reads it.
			// oxlint-disable-next-line anti-slop/no-chained-type-assertions, quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- a proxy's type is its target's, which it reads as the view, as coreCalls does
			const view = read(stub, EDGE_AS) as unknown as { readonly ready: () => Promise<void> };

			return view.ready();
		};

		await expect(thrown("StoreUnreachable", "x")).rejects.toMatchObject({
			error: { code: "StoreUnreachable", message: CODE_TEXT.StoreUnreachable },
		});
		await expect(thrown("Behind", "x")).rejects.toMatchObject({
			error: { code: "CoreBehind", message: CODE_TEXT.CoreBehind },
		});
		await expect(thrown("Unset", "MESSAGES_KEY must be set.")).rejects.toMatchObject({
			error: { code: "NotConfigured", message: "MESSAGES_KEY must be set." },
		});
	});

	it("rethrows a refusal it doesn't name, as a picture check's TypeError, as the platform fault it is", async () => {
		const bug = remote(
			"TypeError",
			"A picture's holder is the workspace or a person named by their id.",
		);

		const core = coreCalls(
			standIn([], async () => {
				throw bug;
			}),
			EDGE_AS,
		);

		await expect(core.readPicture("acme", { kind: "workspace" }, "x")).rejects.toBe(bug);
	});
});

/** What a call failing in an Effect raised: the failure itself. */
const raisedBy = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.flip(effect));

describe("the line written where a request a call failed in is answered", () => {
	it("is none for a failure an adapter paged as it read it", async () => {
		const core = coreCalls(standIn([], answerTo), EDGE_AS);
		const failed = await raisedBy(core.effect.Asks_read(ADA, { id: "x", owner: "ada" }));
		vi.clearAllMocks();

		logUnhandled(failed, "request-1");

		expect([...linesOf(errors), ...linesOf(warnings)]).toEqual([]);
	});

	it("is a warning naming the request, the call, the code and the incident for a failure no adapter paged", async () => {
		const quiet = coreCalls(standIn([], answerTo), { ...EDGE_AS, quiet: true });
		const unpaged = await raisedBy(quiet.effect.Asks_read(ADA, { id: "x", owner: "ada" }));

		const raised = await raisedBy(
			fromResult(
				{ rpc: 2, ok: false, error: { code: "CallDied", message: "", incident: "incident-2" } },
				"control.provision",
				"acme",
			),
		);

		logUnhandled(unpaged, "request-1");
		logUnhandled(raised, "request-2");

		expect(linesOf(errors)).toEqual([]);
		expect(linesOf(warnings)).toEqual([
			expect.objectContaining({
				event: "edge.remote_failed",
				"loopback.request.id": "request-1",
				"loopback.call": "Asks_read",
				"loopback.space.id": "acme",
				"error.type": "CallDied",
				"loopback.incident.id": "incident-1",
			}),
			expect.objectContaining({
				event: "edge.remote_failed",
				"loopback.request.id": "request-2",
				"loopback.call": "control.provision",
				"error.type": "CallDied",
				"loopback.incident.id": "incident-2",
			}),
		]);
	});
});
