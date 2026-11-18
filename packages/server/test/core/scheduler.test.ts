import { describe, expect, it, vi } from "@effect/vitest";
import { Effect } from "effect";
import { Alarm, type AlarmJob, type AlarmStorage } from "../../src/core/space/alarm.ts";

/** An alarm's storage held in memory. */
const memory = (): AlarmStorage & { at: number | null; sets: number } => {
	const storage = {
		at: null as number | null,
		sets: 0,
		getAlarm: async () => storage.at,
		setAlarm: async (at: number) => {
			storage.at = at;
			storage.sets += 1;
		},
		deleteAlarm: async () => {
			storage.at = null;
		},
	};
	return storage;
};

describe("the alarm scheduler", () => {
	const job = (name: string, runs: string[], next: number | null): AlarmJob<never> => ({
		name,
		run: Effect.sync(() => {
			runs.push(name);
			return next;
		}),
	});

	it("sets the alarm for the earliest job, later as well as earlier, and deletes it at none", async () => {
		const storage = memory();
		const alarm = new Alarm(
			storage,
			() => [job("a", [], null), job("b", [], null)],
			Effect.runPromiseExit,
			() => 1_000,
		);
		await alarm.due("a", 5_000);
		await alarm.due("b", 3_000);
		expect(storage.at).toBe(3_000);
		await alarm.due("b", 9_000);
		expect(storage.at).toBe(5_000);
		await alarm.due("a", null);
		expect(storage.at).toBe(9_000);
		await alarm.due("b", null);
		expect(storage.at).toBeNull();
	});

	it("runs every job when it holds no times, then only those whose time has come", async () => {
		const runs: string[] = [];
		const storage = memory();
		let now = 1_000;
		const alarm = new Alarm(
			storage,
			() => [job("a", runs, 5_000), job("b", runs, null), job("c", runs, 9_000)],
			Effect.runPromiseExit,
			() => now,
		);
		await alarm.fire();
		expect(runs.toSorted()).toEqual(["a", "b", "c"]);
		expect(storage.at).toBe(5_000);
		runs.length = 0;
		now = 5_000;
		await alarm.fire();
		// "b" answered no time, and "c"'s has not come.
		expect(runs).toEqual(["a"]);
	});

	it("logs a job that dies and runs it again in ten seconds", async () => {
		const storage = memory();
		const failing: AlarmJob<never> = { name: "relay", run: Effect.die(new Error("boom")) };
		const alarm = new Alarm(
			storage,
			() => [failing],
			Effect.runPromiseExit,
			() => 2_000,
		);
		const logs = [
			vi.spyOn(console, "error").mockImplementation(() => undefined),
			vi.spyOn(console, "log").mockImplementation(() => undefined),
		];
		try {
			await alarm.fire();
			expect(logs.some((log) => log.mock.calls.length > 0)).toBe(true);
		} finally {
			for (const log of logs) log.mockRestore();
		}
		expect(storage.at).toBe(12_000);
	});

	it("keeps an alarm already set while a job has not yet reported a time", async () => {
		const storage = memory();
		storage.at = 4_000;
		const alarm = new Alarm(
			storage,
			() => [job("a", [], null), job("b", [], null)],
			Effect.runPromiseExit,
			() => 1_000,
		);
		await alarm.due("a", null);
		expect(storage.at).toBe(4_000);
		await alarm.due("a", 8_000);
		expect(storage.at).toBe(4_000);
	});
});
