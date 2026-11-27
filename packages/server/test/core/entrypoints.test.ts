// What a binding reaches on each entrypoint the core exports, as the runtime serves it (`served`,
// SC-RPC-1): an edge's binding reaches `Core`, which serves `CoreRpc` and nothing more; and the core's
// own code reaches its two stores, `Space` and each `Person`, each by `call`, its single entry point,
// and `erase`. A helper added as a method, TypeScript-private or protected or not, fails here; the
// hooks a store's kind overrides are named by symbols, which no binding can name (SC-RPC-4).
import { describe, expect, it } from "vitest";
import { AskEvents, Core, Person, Space, withAskEvents } from "../../src/core/index.ts";
import type { StoreRpc } from "../../src/core/space/rpc.ts";
import type { CoreRpc } from "../../src/rpc.ts";
import { Effect, Layer } from "effect";
import { callsOf, served } from "./served.ts";

/** An ask-events port that takes every batch, for a deployment's person's store. */
const events = Layer.succeed(AskEvents, AskEvents.of({ publish: () => Effect.void }));

describe("the core's entrypoints", () => {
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
				Groups_list: true,
				Groups_remove: true,
				Groups_rename: true,
				Groups_setMembers: true,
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
				pause: true,
				pausedNow: true,
				permissionDenied: true,
				readAsk: true,
				ready: true,
				removePerson: true,
				requestAction: true,
				requestReview: true,
				reviewPlan: true,
				revision: true,
				searchAsks: true,
				sendUpdate: true,
				sessionProject: true,
				terminalAnswered: true,
				updateAsk: true,
			}),
		);
	});

	it("serve the core each store's two calls, and none of the hooks its kind overrides (SC-RPC-4)", () => {
		const calls = callsOf<StoreRpc>({ call: true, erase: true });

		expect(served(Space)).toEqual(calls);
		expect(served(Person)).toEqual(calls);
		expect(served(withAskEvents(() => events))).toEqual(calls);
	});
});
