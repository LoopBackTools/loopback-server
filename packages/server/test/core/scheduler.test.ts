import { describe, expect, it, vi } from "@effect/vitest";
import { Effect } from "effect";
import { Alarm } from "../../src/core/space/alarm.ts";
import type { AlarmJob, AlarmStorage } from "../../src/core/space/alarm.ts";
import { loggerLayer } from "../../src/log/index.ts";
import { CORE } from "../../src/log/server.ts";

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
	const job = (name: string, runs: Array<string>, next: number | null): AlarmJob<never> => ({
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
		const runs: Array<string> = [];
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

	it("logs a job that dies, once, as an error naming it, and runs it again in ten seconds", async () => {
		const storage = memory();
		const failing: AlarmJob<never> = { name: "relay", run: Effect.die(new Error("boom")) };

		const alarm = new Alarm(
			storage,
			() => [failing],
			// As the store runs its jobs: with the core's logger.
			(effect) => Effect.runPromiseExit(effect.pipe(Effect.provide(loggerLayer(CORE)))),
			() => 2_000,
		);

		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const plain = vi.spyOn(console, "log").mockImplementation(() => undefined);

		try {
			await alarm.fire();
			expect(errors.mock.calls).toEqual([
				[
					expect.objectContaining({
						message: "An alarm job died",
						event: "core.alarm_job_died",
						"service.name": "loopback-core",
						"exception.type": "Error",
						"loopback.job": "relay",
					}),
				],
			]);
			// What the job died of is a foreign error's message, which no line holds.
			expect(JSON.stringify(errors.mock.calls)).not.toContain("boom");
			expect(plain).not.toHaveBeenCalled();
		} finally {
			errors.mockRestore();
			plain.mockRestore();
		}

		expect(storage.at).toBe(12_000);
	});

	it("sets an alarm that failed past its jobs for ten seconds on, whatever it was set for", async () => {
		const storage = memory();
		storage.at = 4_000;
		const runs: Array<string> = [];
		let now = 2_000;

		const alarm = new Alarm(
			storage,
			() => [job("a", runs, 30_000)],
			Effect.runPromiseExit,
			() => now,
		);

		await alarm.retry();
		expect(storage.at).toBe(12_000);
		// It runs then every job that hasn't told it a time, and sets the alarm for the next.
		now = 12_000;
		await alarm.fire();
		expect(runs).toEqual(["a"]);
		expect(storage.at).toBe(30_000);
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

	it("asks a job that can say its time for it, and so drops an alarm no job needs", async () => {
		const storage = memory();
		storage.at = 4_000;
		const runs: Array<string> = [];
		const asked: Array<string> = [];

		const knowing: AlarmJob<never> = {
			...job("hooks", runs, 7_000),
			next: Effect.sync(() => {
				asked.push("hooks");

				return null;
			}),
		};

		const alarm = new Alarm(
			storage,
			() => [job("follows", [], null), knowing],
			Effect.runPromiseExit,
			() => 1_000,
		);

		await alarm.due("follows", null);
		expect(storage.at).toBeNull();
		await alarm.due("follows", 6_000);
		expect(storage.at).toBe(6_000);
		// Asked once, and never run.
		expect(asked).toEqual(["hooks"]);
		expect(runs).toEqual([]);
	});
});
