// Every call the core serves answers what it came to, never rejecting: called over the raw binding,
// naming revision 2 of the answer, against a core none of whose stores answers, nor R2
// (`UnansweringCore`, ./worker.ts), each call but the raw ones answers a `ServiceResult` that failed,
// with a code of the core's list, and the call that names no `rpc` is answered as before, for one
// release. A row for every call (`Record<CoreCall, …>`), so a call added later fails here until it
// has one.
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { personRef } from "../../src/core/space/rpc.ts";
import { rpcOf } from "../../src/edge/index.ts";
import type { CoreError } from "../../src/log/service.ts";
import { CORE_CALLS, RAW_CALLS } from "../../src/rpc/index.ts";
import type { CoreCall, PictureHolder, RawCall } from "../../src/rpc/index.ts";
import type { CoreRpc, WireCaller } from "../../src/rpc/wire.ts";
import { callerFor } from "./caller.ts";

/** The core none of whose stores answers, nor R2, over the raw binding (`UNANSWERING_CORE`). */
const unanswering = (): CoreRpc => rpcOf(env.UNANSWERING_CORE);

/**
 * Ada, in `space`, naming revision `rpc` of the answer: 2, as the core's adapter names it, or none,
 * as a 0.10.0 caller names none.
 */
const adaIn = (space: string, rpc: number | undefined): WireCaller =>
	rpc === undefined ? callerFor("ada", space) : { ...callerFor("ada", space), rpc };

/** A picture's id, as a host picks one. */
const PICTURE = "AAAAAAAAAAAAAAAAAAAAAA";

const ADA: PictureHolder = { kind: "person", person: "ada" };

/** A body of the bytes given. */
const bytes = (...values: Array<number>): ReadableStream<Uint8Array> =>
	new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array(values));
			controller.close();
		},
	});

/**
 * A call made through the raw binding, naming revision 2, in a workspace of its own, and what it
 * answers: the code it fails with, or that it answered, for a call that reaches no store.
 */
type Row = {
	readonly code: CoreError["code"] | "answered";
	readonly call: (core: CoreRpc, space: string, rpc: number | undefined) => Promise<object>;
};

/** A row for each of the core's calls but the raw ones: how it is made, and the code it fails with. */
type Rows = { readonly [Call in Exclude<CoreCall, RawCall>]: Row };

const ROWS: Rows = {
	// Who the caller is, from the caller alone: it reaches no store, and answers.
	Session_whoami: {
		code: "answered",
		call: (core, space, rpc) => core.Session_whoami(adaIn(space, rpc), {}),
	},
	EventTickets_issue: {
		code: "StoreUnreachable",
		call: (core, space, rpc) => core.EventTickets_issue(adaIn(space, rpc), { feed: "own" }),
	},
	RoomTickets_issue: {
		code: "StoreUnreachable",
		call: (core, space, rpc) =>
			core.RoomTickets_issue(adaIn(space, rpc), { id: "an-ask", owner: "ada", hz: 30 }),
	},
	Snapshots_read: {
		code: "StoreUnreachable",
		call: (core, space, rpc) => core.Snapshots_read(adaIn(space, rpc), {}),
	},
	Asks_list: {
		code: "StoreUnreachable",
		call: (core, space, rpc) => core.Asks_list(adaIn(space, rpc), {}),
	},
	Asks_read: {
		code: "StoreUnreachable",
		call: (core, space, rpc) => core.Asks_read(adaIn(space, rpc), { id: "an-ask", owner: "ada" }),
	},
	Asks_reply: {
		code: "StoreUnreachable",
		call: (core, space, rpc) =>
			core.Asks_reply(adaIn(space, rpc), {
				id: "an-ask",
				owner: "ada",
				reply: { outcome: "dismissed" },
			}),
	},
	Asks_snooze: {
		code: "StoreUnreachable",
		call: (core, space, rpc) =>
			core.Asks_snooze(adaIn(space, rpc), {
				id: "an-ask",
				owner: "ada",
				until: new Date(Date.now() + 60_000).toISOString(),
			}),
	},
	Asks_wake: {
		code: "StoreUnreachable",
		call: (core, space, rpc) => core.Asks_wake(adaIn(space, rpc), { id: "an-ask", owner: "ada" }),
	},
	Asks_archive: {
		code: "StoreUnreachable",
		call: (core, space, rpc) =>
			core.Asks_archive(adaIn(space, rpc), { id: "an-ask", owner: "ada" }),
	},
	Asks_unarchive: {
		code: "StoreUnreachable",
		call: (core, space, rpc) =>
			core.Asks_unarchive(adaIn(space, rpc), { id: "an-ask", owner: "ada" }),
	},
	Asks_setAudience: {
		code: "StoreUnreachable",
		call: (core, space, rpc) =>
			core.Asks_setAudience(adaIn(space, rpc), {
				id: "an-ask",
				owner: "ada",
				workspace: true,
				groups: [],
				canDecide: false,
			}),
	},
	Files_read: {
		code: "StoreUnreachable",
		call: (core, space, rpc) =>
			core.Files_read(adaIn(space, rpc), { uploadId: "an-upload", owner: "ada" }),
	},
	Settings_read: {
		code: "StoreUnreachable",
		call: (core, space, rpc) => core.Settings_read(adaIn(space, rpc), {}),
	},
	Settings_update: {
		code: "StoreUnreachable",
		call: (core, space, rpc) => core.Settings_update(adaIn(space, rpc), {}),
	},
	Groups_list: {
		code: "StoreUnreachable",
		call: (core, space, rpc) => core.Groups_list(adaIn(space, rpc), {}),
	},
	Groups_create: {
		code: "StoreUnreachable",
		call: (core, space, rpc) => core.Groups_create(adaIn(space, rpc), { name: "Design" }),
	},
	Groups_rename: {
		code: "StoreUnreachable",
		call: (core, space, rpc) =>
			core.Groups_rename(adaIn(space, rpc), { id: "a-group", name: "Design" }),
	},
	Groups_remove: {
		code: "StoreUnreachable",
		call: (core, space, rpc) => core.Groups_remove(adaIn(space, rpc), { id: "a-group" }),
	},
	Groups_setMembers: {
		code: "StoreUnreachable",
		call: (core, space, rpc) =>
			core.Groups_setMembers(adaIn(space, rpc), { id: "a-group", members: ["ada"] }),
	},
	Uploads_store: {
		code: "StoreUnreachable",
		call: (core, space, rpc) =>
			core.Uploads_store(adaIn(space, rpc), {
				storeRef: personRef(exports.Person.idFromName(`${space}:ada`).toString()),
				token: "a-token",
				"Content-Type": "image/png",
				length: 3,
				body: bytes(1, 2, 3),
			}),
	},
	askQuestion: {
		code: "StoreUnreachable",
		call: (core, space, rpc) =>
			core.askQuestion(
				adaIn(space, rpc),
				{ questions: [{ question: "Here?" }], project: "answers" },
				undefined,
				undefined,
				undefined,
			),
	},
	requestReview: {
		code: "StoreUnreachable",
		call: (core, space, rpc) =>
			core.requestReview(
				adaIn(space, rpc),
				{ title: "Tagline", content: [{ type: "markdown", text: "Ask." }], project: "answers" },
				undefined,
				undefined,
				undefined,
			),
	},
	requestAction: {
		code: "StoreUnreachable",
		call: (core, space, rpc) =>
			core.requestAction(
				adaIn(space, rpc),
				{ title: "Grant me access", project: "answers" },
				undefined,
				undefined,
				undefined,
			),
	},
	sendUpdate: {
		code: "StoreUnreachable",
		call: (core, space, rpc) =>
			core.sendUpdate(
				adaIn(space, rpc),
				{ title: "Done", body: "It shipped.", project: "answers" },
				undefined,
				undefined,
				undefined,
			),
	},
	reviewPlan: {
		code: "StoreUnreachable",
		call: (core, space, rpc) =>
			core.reviewPlan(
				adaIn(space, rpc),
				{ plan: "# Plan", planFile: "/plans/plan.md", session: "s1", cwd: "/answers" },
				undefined,
				{ budgetMs: 0, keepAliveMs: 1000, progress: async () => {} },
				undefined,
			),
	},
	askPermission: {
		code: "StoreUnreachable",
		call: (core, space, rpc) =>
			core.askPermission(
				adaIn(space, rpc),
				{ tool: "Bash", input: "{}", session: "s1", cwd: "/answers" },
				undefined,
				{ budgetMs: 0, keepAliveMs: 1000, progress: async () => {} },
				undefined,
			),
	},
	permissionDenied: {
		code: "StoreUnreachable",
		call: (core, space, rpc) =>
			core.permissionDenied(
				adaIn(space, rpc),
				{ tool: "Bash", input: "{}", reason: "[No]", session: "s1", cwd: "/answers" },
				undefined,
				undefined,
			),
	},
	terminalAnswered: {
		code: "StoreUnreachable",
		call: (core, space, rpc) =>
			core.terminalAnswered(adaIn(space, rpc), { event: "turn", session: "s1" }),
	},
	elicitationAnswered: {
		code: "StoreUnreachable",
		call: (core, space, rpc) => core.elicitationAnswered(adaIn(space, rpc), "a-box", "allow"),
	},
	sessionProject: {
		code: "StoreUnreachable",
		call: (core, space, rpc) =>
			core.sessionProject(adaIn(space, rpc), { v: 1, session: "s1", project: "answers" }),
	},
	updateAsk: {
		code: "StoreUnreachable",
		call: (core, space, rpc) =>
			core.updateAsk(adaIn(space, rpc), { askId: "an-ask", message: "Why?" }),
	},
	closeAsk: {
		code: "StoreUnreachable",
		call: (core, space, rpc) =>
			core.closeAsk(adaIn(space, rpc), { askId: "an-ask", reason: "Done." }),
	},
	searchAsks: {
		code: "StoreUnreachable",
		call: (core, space, rpc) => core.searchAsks(adaIn(space, rpc), {}),
	},
	readAsk: {
		code: "StoreUnreachable",
		call: (core, space, rpc) => core.readAsk(adaIn(space, rpc), { askId: "an-ask" }),
	},
	followTask: {
		code: "StoreUnreachable",
		call: (core, space, rpc) => core.followTask(adaIn(space, rpc), "an-ask:1"),
	},
	cancelTask: {
		code: "StoreUnreachable",
		call: (core, space, rpc) => core.cancelTask(adaIn(space, rpc), "an-ask:1"),
	},
	cancelCall: {
		code: "StoreUnreachable",
		call: (core, space, rpc) => core.cancelCall(adaIn(space, rpc), "a-call"),
	},
	createUpload: {
		code: "StoreUnreachable",
		call: (core, space, rpc) => core.createUpload(adaIn(space, rpc), "image/png"),
	},
	pausedNow: {
		code: "StoreUnreachable",
		call: (core, space, rpc) => core.pausedNow(adaIn(space, rpc)),
	},
	erase: { code: "StoreUnreachable", call: (core, space, rpc) => core.erase(space, rpc) },
	removePerson: {
		code: "StoreUnreachable",
		call: (core, space, rpc) => core.removePerson(space, "ada", rpc),
	},
	pause: { code: "StoreUnreachable", call: (core, space, rpc) => core.pause(space, [], 1, rpc) },
	attention: {
		code: "StoreUnreachable",
		call: (core, space, rpc) => core.attention(space, "ada", rpc),
	},
	ready: { code: "StoreUnreachable", call: (core, space, rpc) => core.ready(space, rpc) },
	edgeBuild: {
		code: "StoreUnreachable",
		call: (core, space, rpc) => core.edgeBuild(space, new Date().toISOString(), rpc),
	},
	// A picture's calls reach R2 alone, and R2 that never answers is a defect.
	setPicture: {
		code: "CallDied",
		call: (core, space, rpc) => core.setPicture(space, ADA, PICTURE, bytes(1, 2, 3), 3, rpc),
	},
	keepPicture: {
		code: "CallDied",
		call: (core, space, rpc) => core.keepPicture(space, ADA, PICTURE, undefined, undefined, rpc),
	},
	readPicture: {
		code: "CallDied",
		call: (core, space, rpc) => core.readPicture(space, ADA, PICTURE, rpc),
	},
	removePicture: {
		code: "CallDied",
		call: (core, space, rpc) => core.removePicture(space, ADA, rpc),
	},
};

/** What a call answers: a value, never a throw, at revision 2, failed with the row's code, or answered. */
const answeredAs = (code: Row["code"]) =>
	code === "answered"
		? { rpc: 2, ok: true, data: expect.anything() }
		: { rpc: 2, ok: false, error: expect.objectContaining({ code, message: expect.any(String) }) };

/** What a call answers a caller naming no `rpc`: its value bare, or the class the core threw. */
const legacyAs = (code: Row["code"]) =>
	code === "answered"
		? { status: "fulfilled", value: expect.objectContaining({ status: 200 }) }
		: {
				status: "rejected",
				reason: expect.objectContaining({
					name: code,
					message:
						code === "StoreUnreachable"
							? "A store didn't answer. The core logged why."
							: "A call to the core died. The core logged why.",
					remote: true,
				}),
			};

describe("every call the core serves, against stores and R2 that never answer", () => {
	it("has a row here for each, but the raw ones", () => {
		expect([...Object.keys(ROWS), ...RAW_CALLS].toSorted()).toEqual([...CORE_CALLS].toSorted());
	});

	it.each(Object.entries(ROWS))(
		"answers %s as a value naming revision 2, never rejecting",
		async (_call, { code, call }) => {
			const settled = await Promise.allSettled([call(unanswering(), crypto.randomUUID(), 2)]);

			expect(settled).toEqual([{ status: "fulfilled", value: answeredAs(code) }]);
		},
	);

	// The form a 0.10.0 caller, naming no `rpc`, is answered in, for one release: the value bare, or
	// the class the core threw. Deleted with log/legacy.ts.
	it.each(Object.entries(ROWS))(
		"answers %s as it did to a caller naming no rpc, bare or thrown, for one release",
		async (_call, { code, call }) => {
			const settled = await Promise.allSettled([
				call(unanswering(), crypto.randomUUID(), undefined),
			]);

			expect(settled).toEqual([legacyAs(code)]);
		},
	);
});
