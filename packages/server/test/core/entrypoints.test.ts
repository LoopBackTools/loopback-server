// What a binding reaches on each entrypoint the core exports, as the runtime serves it (`served`,
// SC-RPC-1): an edge's binding reaches `Core`, which serves `CoreRpc` and nothing more, its readiness
// hook a symbol no binding can name; and the core's
// own code reaches its two stores, `Space` and each `Person`, each by `call`, its single entry point,
// and `erase`. A helper added as a method, TypeScript-private or protected or not, fails here; the
// hooks a store's kind overrides are named by symbols, which no binding can name (SC-RPC-4).
import { describe, expect, it } from "vitest";
import {
	admitHook,
	AskEvents,
	Attention,
	clockHook,
	Core,
	corePauseHook,
	coreReadyHook,
	coreRemovalHook,
	forgetHook,
	groupsOfHook,
	jobsHook,
	Person,
	readingHook,
	readyHook,
	refusesInboxHook,
	runInStore,
	Space,
	withPorts,
} from "../../src/core/index.ts";
import type { HostPorts } from "../../src/core/index.ts";
import { Store } from "../../src/core/space/object.ts";
import type { StoreRpc } from "../../src/core/space/rpc.ts";
import type { CoreRpc } from "../../src/rpc/wire.ts";
import { Context, Effect, Layer } from "effect";
import { callsOf, served } from "./served.ts";

/** The store hooks the core exports, each a symbol. */
const HOOKS = [
	admitHook,
	clockHook,
	forgetHook,
	groupsOfHook,
	jobsHook,
	readingHook,
	readyHook,
	refusesInboxHook,
	runInStore,
];

/** A service that is no port, beside one that is. */
class Beside extends Context.Service<Beside, { readonly beside: boolean }>()("test/Beside") {}

/** An ask-events port and an attention port that take every batch, for a deployment's stores. */
const ports = Layer.merge(
	Layer.succeed(AskEvents, AskEvents.of({ publish: () => Effect.void })),
	Layer.succeed(Attention, Attention.of({ publish: () => Effect.succeed({ untaken: [] }) })),
);

describe("the core's entrypoints", () => {
	it("are these alone, each pinned below, beside the core's other exports: a new export fails here until it is", async () => {
		const exported = await import("../../src/core/index.ts");

		expect(Object.keys(exported).toSorted((a, b) => a.localeCompare(b))).toEqual([
			"admitHook",
			"AskEvents",
			"AskEventsUnavailable",
			"Attention",
			"AttentionUnavailable",
			"clockHook",
			"Core",
			"corePauseHook",
			"coreReadyHook",
			"coreRemovalHook",
			"forgetHook",
			"groupsOfHook",
			"isPictureId",
			"isStoreLocation",
			"jobsHook",
			"Person",
			"pictureKey",
			"picturesOf",
			"readingHook",
			"readyHook",
			"refusesInboxHook",
			"Room",
			"runInStore",
			"Space",
			"STORE_LOCATIONS",
			"withPorts",
		]);
	});

	it("name each store hook by a symbol a deployment can override it by, which no binding can name (SC-RPC-4)", () => {
		for (const hook of HOOKS) {
			expect(Object.getOwnPropertySymbols(Store.prototype), String(hook)).toContain(hook);
			expect(hook in Space.prototype, String(hook)).toBe(true);
			expect(hook in Person.prototype, String(hook)).toBe(true);
		}
	});

	it("name the core's readiness, pause and removal hooks by symbols a deployment can override them by, which no binding can name", () => {
		for (const hook of [coreReadyHook, corePauseHook, coreRemovalHook]) {
			expect(hook).toBeTypeOf("symbol");
			expect(Object.getOwnPropertySymbols(Core.prototype)).toContain(hook);
			expect(Object.getOwnPropertyNames(Core.prototype)).not.toContain(String(hook));
		}
	});

	it("serve an edge the core's calls, and nothing more", () => {
		// `fetch` is a request, an inbox's socket, never a call.
		expect(served(Core)).toEqual(
			callsOf<Omit<CoreRpc, "fetch">>({
				Asks_archive: true,
				Asks_list: true,
				Asks_read: true,
				Asks_reply: true,
				Asks_setAudience: true,
				Asks_snooze: true,
				Asks_unarchive: true,
				Asks_wake: true,
				EventTickets_issue: true,
				Files_read: true,
				Groups_create: true,
				Settings_read: true,
				Settings_update: true,
				Groups_list: true,
				Groups_remove: true,
				Groups_rename: true,
				Groups_setMembers: true,
				RoomTickets_issue: true,
				Session_whoami: true,
				Snapshots_read: true,
				Uploads_store: true,
				askPermission: true,
				askQuestion: true,
				cancelCall: true,
				cancelTask: true,
				closeAsk: true,
				createUpload: true,
				edgeBuild: true,
				erase: true,
				followTask: true,
				keepPicture: true,
				pause: true,
				pausedNow: true,
				permissionDenied: true,
				readAsk: true,
				readPicture: true,
				ready: true,
				removePerson: true,
				attention: true,
				removePicture: true,
				requestAction: true,
				requestReview: true,
				reviewPlan: true,
				revision: true,
				searchAsks: true,
				sendUpdate: true,
				sessionProject: true,
				setPicture: true,
				terminalAnswered: true,
				elicitationAnswered: true,
				groupsOf: true,
				updateAsk: true,
			}),
		);
	});

	it("serve the core each store's two calls, and none of the hooks its kind overrides (SC-RPC-4)", () => {
		const calls = callsOf<StoreRpc>({ call: true, erase: true });

		expect(served(Space)).toEqual(calls);
		expect(served(Person)).toEqual(calls);
		const given = withPorts(() => ports);

		// @ts-expect-error A layer serving neither port, as one serving a store's own services, is none.
		const none: HostPorts = Layer.empty;
		expect(none).toBe(Layer.empty);

		// And so is a layer serving a port and anything else beside it.
		const beside = Layer.merge(
			Layer.succeed(AskEvents, AskEvents.of({ publish: () => Effect.void })),
			Layer.succeed(Beside, Beside.of({ beside: true })),
		);

		// @ts-expect-error A layer serving more than the ports is none of a store's ports.
		expect(withPorts(() => beside).Person).toBeDefined();

		expect(served(given.Person)).toEqual(calls);
		expect(served(given.Space)).toEqual(calls);
	});
});
