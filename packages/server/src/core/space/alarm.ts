import { Effect, Exit } from "effect";
import { EVENTS } from "../../log/events.ts";

/** One thing a store's alarm does when its time comes. */
export interface AlarmJob<R> {
	readonly name: string;
	/**
	 * Does what is due and says when it next must run (ms since the epoch), or null: not until
	 * asked.
	 */
	readonly run: Effect.Effect<number | null, never, R>;
	/**
	 * When it next must run, read from what the store keeps without doing anything, for a job whose
	 * time can be: the alarm asks it once, when it would otherwise not know the job's time, so the job
	 * never keeps an alarm set that no job needs.
	 */
	readonly next?: Effect.Effect<number | null, never, R>;
}

/** The alarm a store's storage keeps: one, whatever the jobs. */
export interface AlarmStorage {
	getAlarm(): Promise<number | null>;
	setAlarm(at: number): Promise<void>;
	deleteAlarm(): Promise<void>;
}

/** How long a job that died, or an alarm that failed, waits before it runs again. */
export const RETRY_AFTER_MS = 10_000;

/**
 * A store's one alarm, shared by its jobs. It keeps each job's next time in memory and sets the
 * storage alarm for the earliest of them, later as well as earlier, and deletes it when no job has
 * a time. When it fires it runs every job whose time has come, and every job that has not told it a
 * time since the object started, which is how a restarted object finds what it was woken for. A job
 * that can say its time without running (`next`) is asked for it as soon as another tells its own.
 */
export class Alarm<R> {
	readonly #storage: AlarmStorage;
	readonly #jobs: () => ReadonlyArray<AlarmJob<R>>;
	readonly #run: <A>(effect: Effect.Effect<A, never, R>) => Promise<Exit.Exit<A, never>>;
	readonly #now: () => number;
	/** Each job's next time; a job that has not reported one since the object started is absent. */
	readonly #times = new Map<string, number | null>();
	/** The storage alarm as last set, read from storage once. */
	#set: number | null | undefined;

	constructor(
		storage: AlarmStorage,
		jobs: () => ReadonlyArray<AlarmJob<R>>,
		run: <A>(effect: Effect.Effect<A, never, R>) => Promise<Exit.Exit<A, never>>,
		now: () => number = () => Date.now(),
	) {
		this.#storage = storage;
		this.#jobs = jobs;
		this.#run = run;
		this.#now = now;
	}

	/** The job `job` next must run at `at` (ms since the epoch), or null: not until asked. */
	async due(job: string, at: number | null): Promise<void> {
		this.#times.set(job, at);
		await this.#learn();
		await this.#schedule();
	}

	/**
	 * Inside a change's storage transaction, as its last write: the job `job` must run by `at`. The
	 * storage alarm is moved to `at` when it is set later or not at all, and that write joins the
	 * transaction, so the alarm commits with the rows it is for or neither does: a store reset as the
	 * change commits finds both, and no crash leaves the rows waiting for an alarm. It only ever moves
	 * the alarm earlier, which keeps every other job's time, as a job the alarm doesn't know the time
	 * of runs whenever it fires; and it asks no job its `next`, which would wait on the store the
	 * transaction holds. Arming a job already due by then sets nothing.
	 */
	async arm(job: string, at: number): Promise<void> {
		this.#times.set(job, at);

		if (this.#set === undefined) {
			this.#set = await this.#storage.getAlarm();
		}

		if (this.#set !== null && this.#set <= at) {
			return;
		}

		await this.#storage.setAlarm(at);
		this.#set = at;
	}

	/**
	 * The alarm failed past its jobs, as its storage did, or the store as it got ready: it fires again
	 * in `RETRY_AFTER_MS`, as a job that died runs again, and runs every job that is due then, or that
	 * hasn't told it a time. The alarm that fired is gone, so it's set whatever it was set for.
	 */
	async retry(): Promise<void> {
		const at = this.#now() + RETRY_AFTER_MS;
		await this.#storage.setAlarm(at);
		this.#set = at;
	}

	/**
	 * A storage transaction failed: an alarm `arm` set in it rolled back with its rows, as workerd
	 * keeps a SQLite store's alarm in its database, so the alarm as last set is known no more. The
	 * next `arm` or schedule reads it from storage again.
	 */
	rolledBack(): void {
		this.#set = undefined;
	}

	/**
	 * Learns the time of every job that can say it (`next`) and has not said one since the object
	 * started. A job that dies saying it stays unknown.
	 */
	async #learn(): Promise<void> {
		for (const job of this.#jobs()) {
			if (this.#times.has(job.name) || job.next === undefined) {
				continue;
			}

			// oxlint-disable-next-line no-await-in-loop -- one job at a time: they share the store, and run in the order they are named
			const exit = await this.#run(job.next.pipe(Effect.exit));

			if (Exit.isSuccess(exit) && Exit.isSuccess(exit.value)) {
				this.#times.set(job.name, exit.value.value);
			}
		}
	}

	/** Runs every job that is due, records the times they answer, and sets the alarm for the next. */
	async fire(): Promise<void> {
		const now = this.#now();
		// Fired, the storage alarm is gone.
		this.#set = null;

		for (const job of this.#jobs()) {
			const time = this.#times.get(job.name);

			if (time !== undefined && (time === null || time > now)) {
				continue;
			}

			// oxlint-disable-next-line no-await-in-loop -- one job at a time: they share the store, and run in the order they are named
			const exit = await this.#run(
				job.run.pipe(
					Effect.exit,
					Effect.tap((done) =>
						Exit.isFailure(done)
							? Effect.logError("An alarm job died", done.cause).pipe(
									Effect.annotateLogs({ event: EVENTS.alarmJobDied, "loopback.job": job.name }),
								)
							: Effect.void,
					),
				),
			);

			const next =
				Exit.isSuccess(exit) && Exit.isSuccess(exit.value) ? exit.value.value : undefined;

			this.#times.set(job.name, next === undefined ? now + RETRY_AFTER_MS : next);
		}

		await this.#schedule();
	}

	/**
	 * Sets the storage alarm for the earliest time any job holds. While a job has not yet said when
	 * it is next due, an alarm already set is never moved later or deleted: it may be that job's.
	 */
	async #schedule(): Promise<void> {
		const times = [...this.#times.values()].filter((time) => time !== null);
		const earliest = times.length === 0 ? null : Math.min(...times);
		const unknown = this.#jobs().some((job) => !this.#times.has(job.name));

		if (this.#set === undefined) {
			this.#set = await this.#storage.getAlarm();
		}

		let target = earliest;

		if (unknown && this.#set !== null) {
			target = earliest === null ? this.#set : Math.min(earliest, this.#set);
		}

		if (target === this.#set) {
			return;
		}

		if (target === null) {
			await this.#storage.deleteAlarm();
		} else {
			await this.#storage.setAlarm(target);
		}

		this.#set = target;
	}
}
