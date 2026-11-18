import type { QuestionInput } from "@loopbacktools/contract";
import { describe, expect, it, vi } from "@effect/vitest";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { Effect } from "effect";
import { POLL_INTERVALS } from "../../src/core/domain/polling.ts";
import { spaceClient } from "../../src/core/space/rpc.ts";
import { caller } from "./caller.ts";

const OWNER = { id: "owner" };

const colour: QuestionInput = {
	question: "Which colour should the button be?",
	options: [{ label: "Red" }, { label: "Blue" }],
	project: "alarm",
};

const fresh = () => {
	const stub = exports.Space.get(exports.Space.idFromName(crypto.randomUUID()));
	return { stub, space: spaceClient(() => stub, caller) };
};

const alarmOf = (stub: DurableObjectStub) =>
	runInDurableObject(stub, (_object, state) => state.storage.getAlarm());

const followedUntil = (stub: DurableObjectStub, askId: string) =>
	runInDurableObject(
		stub,
		(_object, state) =>
			state.storage.sql
				.exec<{ followed_until: string | null }>(
					"SELECT followed_until FROM asks WHERE id = ?",
					askId,
				)
				.one().followed_until,
	);

describe("a store's alarm", () => {
	it("drops the alarm when the only follow is cancelled", async () => {
		const { stub, space } = fresh();
		const ask = await Effect.runPromise(
			space.open({ actor: OWNER, kind: "question", input: colour }),
		);
		await Effect.runPromise(space.followTask(ask.id, 0, POLL_INTERVALS));
		expect(await alarmOf(stub)).not.toBeNull();
		await Effect.runPromise(space.cancelTask(ask.id, 0));
		expect(await alarmOf(stub)).toBeNull();
	});

	it("runs every job once the object has restarted", async () => {
		const { stub, space } = fresh();
		const ask = await Effect.runPromise(
			space.open({ actor: OWNER, kind: "question", input: colour }),
		);
		await Effect.runPromise(space.followTask(ask.id, 0, POLL_INTERVALS));
		await runInDurableObject(stub, (_object, state) => {
			state.storage.sql.exec(
				"UPDATE asks SET followed_until = ? WHERE id = ?",
				new Date(Date.now() - 1_000).toISOString(),
				ask.id,
			);
		});
		await evictDurableObject(stub);
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await followedUntil(stub, ask.id)).toBeNull();
		expect(await alarmOf(stub)).toBeNull();
	});

	it("moves the alarm later when a poll pushes the stored end back", async () => {
		const { stub, space } = fresh();
		const ask = await Effect.runPromise(
			space.open({ actor: OWNER, kind: "question", input: colour }),
		);
		const start = Date.now();
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(start);
			await Effect.runPromise(space.followTask(ask.id, 0, POLL_INTERVALS));
			const first = await alarmOf(stub);
			vi.setSystemTime(start + 70_000);
			await Effect.runPromise(space.followTask(ask.id, 0, POLL_INTERVALS));
			const second = await alarmOf(stub);
			expect(first).not.toBeNull();
			expect(second).toBeGreaterThan(first ?? 0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("ends a follow within a minute of the last poll", async () => {
		const { stub, space } = fresh();
		const ask = await Effect.runPromise(
			space.open({ actor: OWNER, kind: "question", input: colour }),
		);
		const start = Date.now();
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(start);
			await Effect.runPromise(space.followTask(ask.id, 0, POLL_INTERVALS));
			expect((await Effect.runPromise(space.get(ask.id))).waiting).toBe(true);
			// The poll's own lease is 12 s; the stored end, which a restarted store would go by,
			// runs ahead of it by at most a minute, and the alarm is set for it.
			const lease = POLL_INTERVALS[0] + 10_000;
			const alarm = await alarmOf(stub);
			expect(alarm).not.toBeNull();
			expect((alarm ?? 0) - start).toBeLessThanOrEqual(lease + 60_000);
			// Between the two, the store itself knows the agent has gone.
			vi.setSystemTime(start + lease + 1_000);
			expect((await Effect.runPromise(space.get(ask.id))).waiting).toBe(false);
			vi.setSystemTime(alarm ?? 0);
			expect(await runDurableObjectAlarm(stub)).toBe(true);
			expect(await followedUntil(stub, ask.id)).toBeNull();
			expect((await Effect.runPromise(space.get(ask.id))).waiting).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});
});
