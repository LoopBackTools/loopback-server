// Every call Messages' core serves answers what it came to, never rejecting, as the server's core
// does (packages/server/test/core/answers.test.ts): called over the raw binding, naming revision 2 of
// the answer, against stores that never answer (`UnansweredCore`, ./worker.ts), each call but the raw
// ones answers a `ServiceResult` that failed, `StoreUnreachable`; a Worker that can't run any call
// answers `NotConfigured`, and a core older than its caller `CoreBehind`. A caller that names no
// `rpc` is answered as before, for one release. A row for every call (`Record<…>`), so a call added
// later fails here until it has one.
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { diedUnanswered, MessagesCore } from "../../src/core/core.ts";
import { KEY_UNSET } from "../../src/core/board/keys.ts";
import { messagesCoreOf } from "../../src/edge/index.ts";
import { MESSAGES_CORE_CALLS, MESSAGES_RAW_CALLS } from "../../src/rpc/index.ts";
import type { MessagesCoreCall, MessagesRawCall, Wait } from "../../src/rpc/index.ts";
import type { MessagesCoreRpc, MessagesWireCaller } from "../../src/rpc/wire.ts";
import { callerIn, freshSpace } from "./messages.ts";

/** The core over stores that never answer, over the raw binding (`UNANSWERED_CORE`). */
const unanswered = (): MessagesCoreRpc => messagesCoreOf(env.UNANSWERED_CORE);

/** A caller in `space`, naming revision 2 of the answer, as the core's adapter names it. */
const atTwo = (space: string): MessagesWireCaller => ({ ...callerIn(space), rpc: 2 });

/** A wait that holds a second at most. */
const briefly: Wait = { budgetMs: 1000, keepAliveMs: 500, progress: async () => {} };

/** A row for each of the core's calls but the raw ones: how it is made, through the raw binding. */
type Rows = {
	readonly [Call in Exclude<MessagesCoreCall, MessagesRawCall>]: (
		core: MessagesCoreRpc,
		space: string,
	) => Promise<object>;
};

const ROWS: Rows = {
	claim: (core, space) => core.claim(atTwo(space), { board: "alpha", name: "reviewer" }),
	release: (core, space) => core.release(atTwo(space), { as: "alpha.token" }),
	post: (core, space) => core.post(atTwo(space), { as: "alpha.token", text: "Hello." }),
	read: (core, space) => core.read(atTwo(space), { board: "alpha" }),
	follow: (core, space) => core.follow(atTwo(space), { board: "alpha" }),
	boards: (core, space) => core.boards(atTwo(space)),
	removeEntry: (core, space) => core.removeEntry(atTwo(space), "alpha", 1),
	wait: (core, space) => core.wait(atTwo(space), { board: "alpha", everything: true }, briefly),
	startWait: (core, space) => core.startWait(atTwo(space), { board: "alpha", everything: true }),
	checkWait: (core, space) => core.checkWait(atTwo(space), "alpha.a-task", briefly),
	waitResult: (core, space) => core.waitResult(atTwo(space), "alpha.a-task"),
	cancelWait: (core, space) => core.cancelWait(atTwo(space), "alpha.a-task"),
	erase: (core, space) => core.erase(space, 2),
	removePerson: (core, space) => core.removePerson(space, "ada", 2),
	pause: (core, space) => core.pause(space, [{ person: "ada", pause: null }], 1, 2),
	ready: (core, space) => core.ready(space, 2),
};

/** What a call that failed answers: a value, never a throw, at revision 2, with `code`. */
const failedWith = (code: string, message?: string) => ({
	rpc: 2,
	ok: false,
	error: { code, message: message ?? expect.any(String) },
});

/** The core of a Worker whose `MESSAGES_KEY` is unset, as a deployment that never set it serves one. */
const keyless = () => new MessagesCore(createExecutionContext(), { ...env, MESSAGES_KEY: "" });

describe("every call Messages' core serves", () => {
	it("has a row here for each, but the raw ones", () => {
		expect([...Object.keys(ROWS), ...MESSAGES_RAW_CALLS].toSorted()).toEqual(
			[...MESSAGES_CORE_CALLS].toSorted(),
		);
	});

	it.each(Object.entries(ROWS))(
		"answers %s StoreUnreachable as a value naming revision 2, against stores that never answer",
		async (_call, call) => {
			const settled = await Promise.allSettled([call(unanswered(), freshSpace())]);

			expect(settled).toEqual([{ status: "fulfilled", value: failedWith("StoreUnreachable") }]);
		},
		30_000,
	);

	it("answers every call of a Worker with no key NotConfigured, saying what it must be and never what it is", async () => {
		const core = keyless();
		const space = freshSpace();

		for (const answer of [
			await core.post(atTwo(space), { as: "alpha.token", text: "Hello." }),
			await core.boards(atTwo(space)),
			await core.erase(space, 2),
			await core.ready(space, 2),
		]) {
			expect(answer).toEqual(failedWith("NotConfigured", KEY_UNSET));
		}
	});

	it("answers a caller that reads a later revision of its contract CoreBehind, running nothing", async () => {
		const space = freshSpace();
		const later = { ...atTwo(space), revision: 99 };

		expect(await unanswered().boards(later)).toEqual(failedWith("CoreBehind"));
	});

	it("answers a caller that names no rpc as it did, for one release: bare, or thrown as before", async () => {
		const space = freshSpace();
		const core = keyless();
		const later = { ...callerIn(space), revision: 99 };

		// A person's or an agent's call: the deployment that can't run it, and the core behind its
		// caller, as the bare answers they were.
		expect(await core.boards(callerIn(space))).toEqual({
			status: 500,
			body: { code: "server.not_configured", message: KEY_UNSET },
		});
		expect(await unanswered().boards(later)).toEqual({
			status: 503,
			body: { code: "CoreBehind", message: expect.any(String) },
		});

		// A host's call, and a call whose store never answered, thrown as `StoreUnreachable`.
		for (const call of [
			async () => core.ready(space),
			async () => unanswered().boards(callerIn(space)),
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one call after another
			expect(await Promise.allSettled([call()])).toEqual([
				{
					status: "rejected",
					reason: expect.objectContaining({ name: "StoreUnreachable" }),
				},
			]);
		}
	}, 30_000);

	it("answers a call whose run was interrupted before its boundary answered CallDied, naming an incident one error names", () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const answer = diedUnanswered("read", "space-1");
		const lines = errors.mock.calls.map(([line]: ReadonlyArray<unknown>) => line);
		errors.mockRestore();

		expect(answer).toMatchObject({ rpc: 2, ok: false, error: { code: "CallDied" } });
		const incident = answer.ok ? undefined : answer.error.incident;
		expect(incident).toEqual(expect.any(String));
		expect(lines).toEqual([
			expect.objectContaining({
				"loopback.call": "read",
				"loopback.space.id": "space-1",
				"loopback.incident.id": incident,
			}),
		]);
	});

	it("answers a 0.9.1 edge's cancelCall bare to every caller, whatever it names, touching no store", async () => {
		const space = freshSpace();

		// SAFETY: cancelCall is no call of the RPC, but the entrypoint still serves it, one release.
		// oxlint-disable-next-line anti-slop/no-chained-type-assertions, quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- the wire's type no longer names it, which is the point
		const core = env.UNANSWERED_CORE as unknown as {
			cancelCall: (caller: MessagesWireCaller, call: string) => Promise<object>;
		};

		expect(await core.cancelCall(callerIn(space), "a-call")).toEqual({ status: 200, body: null });
		expect(await core.cancelCall(atTwo(space), "a-call")).toEqual({ status: 200, body: null });
	});
});
