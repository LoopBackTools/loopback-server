import { describe, expect, it, vi } from "@effect/vitest";
import { Effect } from "effect";
import { Alarm } from "../../src/core/space/alarm.ts";
import type { AlarmJob, AlarmStorage } from "../../src/core/space/alarm.ts";
import { loggerLayer } from "../../src/log/index.ts";
import { CORE } from "../../src/log/server.ts";

/** An alarm's storage held in memory. */
const memory = (): AlarmStorage & { at: number | null; sets: number } => {
	const storage: AlarmStorage & { at: number | null; sets: number } = {
		at: null,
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

/** How the alarm runs jobs that need nothing: as they are, in the fiber running it. */
const asTheyAre = <A>(effect: Effect.Effect<A>) => effect;

const job = (name: string, runs: Array<string>, next: number | null): AlarmJob<never> => ({
	name,
	run: Effect.sync(() => {
		runs.push(name);

		return next;
	}),
});

describe("the alarm scheduler", () => {
	it("sets the alarm for the earliest job, later as well as earlier, and deletes it at none", async () => {
		const storage = memory();

		const alarm = new Alarm(
			storage,
			() => [job("a", [], null), job("b", [], null)],
			asTheyAre,
			() => 1000,
		);

		await Effect.runPromise(alarm.due("a", 5000));
		await Effect.runPromise(alarm.due("b", 3000));
		expect(storage.at).toBe(3000);
		await Effect.runPromise(alarm.due("b", 9000));
		expect(storage.at).toBe(5000);
		await Effect.runPromise(alarm.due("a", null));
		expect(storage.at).toBe(9000);
		await Effect.runPromise(alarm.due("b", null));
		expect(storage.at).toBeNull();
	});

	it("runs every job when it holds no times, then only those whose time has come", async () => {
		const runs: Array<string> = [];
		const storage = memory();
		let now = 1000;

		const alarm = new Alarm(
			storage,
			() => [job("a", runs, 5000), job("b", runs, null), job("c", runs, 9000)],
			asTheyAre,
			() => now,
		);

		alarm.fired();
		await Effect.runPromise(alarm.fire());
		expect(runs.toSorted()).toEqual(["a", "b", "c"]);
		expect(storage.at).toBe(5000);
		runs.length = 0;
		now = 5000;
		alarm.fired();
		await Effect.runPromise(alarm.fire());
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
			(effect) => effect.pipe(Effect.provide(loggerLayer(CORE))),
			() => 2000,
		);

		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const plain = vi.spyOn(console, "log").mockImplementation(() => undefined);

		try {
			alarm.fired();
			await Effect.runPromise(alarm.fire());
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
		storage.at = 4000;
		const runs: Array<string> = [];
		let now = 2000;

		const alarm = new Alarm(
			storage,
			() => [job("a", runs, 30_000)],
			asTheyAre,
			() => now,
		);

		alarm.fired();
		await Effect.runPromise(alarm.retry());
		expect(storage.at).toBe(12_000);
		// It runs then every job that hasn't told it a time, and sets the alarm for the next.
		now = 12_000;
		alarm.fired();
		await Effect.runPromise(alarm.fire());
		expect(runs).toEqual(["a"]);
		expect(storage.at).toBe(30_000);
	});

	it("sets an alarm that failed again though it was last set for the moment it fired", async () => {
		const storage = memory();

		const alarm = new Alarm(
			storage,
			() => [job("a", [], null)],
			asTheyAre,
			() => 4000,
		);

		await Effect.runPromise(alarm.arm("a", 4000));
		expect(storage.at).toBe(4000);
		// It fires, which takes it from storage, and fails before any job runs.
		storage.at = null;
		alarm.fired();
		await Effect.runPromise(alarm.retry());
		expect(storage.at).toBe(14_000);
	});

	it("keeps an alarm set since it fired, when it is due before the retry, and moves a later one to it", async () => {
		const storage = memory();

		const alarm = new Alarm(
			storage,
			() => [job("a", [], null)],
			asTheyAre,
			() => 2000,
		);

		// While the alarm that fired fails, a change makes its job due at 3000.
		alarm.fired();
		await Effect.runPromise(alarm.arm("a", 3000));
		await Effect.runPromise(alarm.retry());
		expect(storage.at).toBe(3000);
		// And one due after the retry is moved to it.
		alarm.fired();
		await Effect.runPromise(alarm.due("a", 30_000));
		expect(storage.at).toBe(30_000);
		await Effect.runPromise(alarm.retry());
		expect(storage.at).toBe(12_000);
	});

	it("keeps an alarm already set while a job has not yet reported a time", async () => {
		const storage = memory();
		storage.at = 4000;

		const alarm = new Alarm(
			storage,
			() => [job("a", [], null), job("b", [], null)],
			asTheyAre,
			() => 1000,
		);

		await Effect.runPromise(alarm.due("a", null));
		expect(storage.at).toBe(4000);
		await Effect.runPromise(alarm.due("a", 8000));
		expect(storage.at).toBe(4000);
	});

	it("asks a job that can say its time for it, and so drops an alarm no job needs", async () => {
		const storage = memory();
		storage.at = 4000;
		const runs: Array<string> = [];
		const asked: Array<string> = [];

		const knowing: AlarmJob<never> = {
			...job("hooks", runs, 7000),
			next: Effect.sync(() => {
				asked.push("hooks");

				return null;
			}),
		};

		const alarm = new Alarm(
			storage,
			() => [job("follows", [], null), knowing],
			asTheyAre,
			() => 1000,
		);

		await Effect.runPromise(alarm.due("follows", null));
		expect(storage.at).toBeNull();
		await Effect.runPromise(alarm.due("follows", 6000));
		expect(storage.at).toBe(6000);
		// Asked once, and never run.
		expect(asked).toEqual(["hooks"]);
		expect(runs).toEqual([]);
	});
});
