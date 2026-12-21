import { Effect, Exit } from "effect";
import { EVENTS } from "../../log/events.ts";
import { alarmTime } from "../../restart.ts";
import { storedCall } from "./storage.ts";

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
 * How long a job gives another store, or a port of its host's, to answer what it sends, in ms: past
 * it, the job goes on as from one that never answered, which says nothing of what was sent, so it
 * is sent again later. The alarm runs its jobs one at a time, so one that never answers holds the
 * others up for this long and no longer. It is as long as the runtime lets a store hold everything
 * else up as it gets ready.
 */
export const ANSWER_MS = 30_000;

/**
 * A store's one alarm, shared by its jobs. It keeps each job's next time in memory and sets the
 * storage alarm for the earliest of them, held to the last moment the platform takes (`alarmTime`),
 * later as well as earlier, and deletes it when no job has a time. When it fires it runs every job
 * whose time has come, and every job that has not told it a time since the object started, which is
 * how a restarted object finds what it was woken for. A job that can say its time without running
 * (`next`) is asked for it as soon as another tells its own, or the store is first entered on a wake
 * (`wake`), whichever comes first. All of it runs in the fiber that asks it, so a job's time set
 * inside a change's transaction asks the other jobs theirs through that transaction: a statement on
 * another fiber would wait for the transaction to end, which waits on it.
 */
export class Alarm<R> {
	readonly #storage: AlarmStorage;
	readonly #jobs: () => ReadonlyArray<AlarmJob<R>>;
	/**
	 * Runs a job's effect as the store's own person, with the store's services, in the fiber running
	 * it.
	 */
	readonly #own: <A>(effect: Effect.Effect<A, never, R>) => Effect.Effect<A>;
	readonly #now: () => number;
	/** Each job's next time; a job that has not reported one since the object started is absent. */
	readonly #times = new Map<string, number | null>();
	/** The storage alarm as last set, read from storage once. */
	#set: number | null | undefined;
	/** Whether the store has been entered since the object started, and the alarm set for its jobs. */
	#woken = false;

	constructor(
		storage: AlarmStorage,
		jobs: () => ReadonlyArray<AlarmJob<R>>,
		own: <A>(effect: Effect.Effect<A, never, R>) => Effect.Effect<A>,
		now: () => number = () => Date.now(),
	) {
		this.#storage = storage;
		this.#jobs = jobs;
		this.#own = own;
		this.#now = now;
	}

	/** The job `job` next must run at `at` (ms since the epoch), or null: not until asked. */
	readonly due = Effect.fnUntraced(
		{ self: this },
		function* (job: string, at: number | null): Effect.fn.Return<void> {
			this.#times.set(job, at);
			yield* this.#learn();
			yield* this.#schedule();
		},
	);

	/**
	 * Inside a change's storage transaction, as its last write: the job `job` must run by `at`. The
	 * storage alarm is moved to `at` when it is set later or not at all, and that write joins the
	 * transaction, so the alarm commits with the rows it is for or neither does: a store reset as the
	 * change commits finds both, and no crash leaves the rows waiting for an alarm. It only ever moves
	 * the alarm earlier, which keeps every other job's time, as a job the alarm doesn't know the time
	 * of runs whenever it fires; so it asks no job its `next`, and the change's last write is the
	 * alarm's alone. Arming a job already due by then sets nothing, and keeps the sooner time it holds
	 * for the job: one armed twice in a row, as a relay for now and again a moment later, is never
	 * put off by the second.
	 */
	readonly arm = Effect.fnUntraced(
		{ self: this },
		function* (job: string, at: number): Effect.fn.Return<void> {
			const held = this.#times.get(job);

			if (held === undefined || held === null || at < held) {
				this.#times.set(job, at);
			}

			if (this.#set === undefined) {
				this.#set = yield* storedCall(() => this.#storage.getAlarm());
			}

			const due = alarmTime(at);

			if (this.#set !== null && this.#set <= due) {
				return;
			}

			yield* storedCall(() => this.#storage.setAlarm(due));
			this.#set = due;
		},
	);

	/**
	 * The store was entered by a call, a socket's opening or its close: the first time since the
	 * object started, it learns every job's time that can say it (`next`) and sets the storage alarm
	 * for the earliest, as a job telling its own time would. So a store woken by anything sets the
	 * alarm its jobs need, as for what it holds that no change made due since it started, nor any
	 * code before it: asks kept before a job was, which nothing makes due until a change to them.
	 * Every time after, it does nothing, and a store with no jobs, as the workspace's, never has
	 * anything to set. One that fails, its storage failing, tries again on the next entry.
	 */
	readonly wake = Effect.fnUntraced({ self: this }, function* (): Effect.fn.Return<void> {
		if (this.#woken || this.#jobs().length === 0) {
			return;
		}

		yield* this.#learn();
		yield* this.#schedule();
		this.#woken = true;
	});

	/**
	 * The storage alarm fired, and is gone: set no more, until a job's time sets it again. Told first
	 * thing as the alarm runs, before anything that may fail, so neither `fire` nor `retry` takes the
	 * alarm that fired for one still set.
	 */
	fired(): void {
		this.#set = null;
	}

	/**
	 * The alarm failed past its jobs, as its storage did, or the store as it got ready: it fires again
	 * in `RETRY_AFTER_MS`, as a job that died runs again, and runs every job that is due then, or that
	 * hasn't told it a time. An alarm set since it fired (`fired`), as by a change that landed while
	 * it failed, is left where it is when it is due before then, so the retry never puts it off. One
	 * set later, or not known, as after a transaction that set it rolled back, is set for the retry:
	 * what it is set for isn't read from storage, which may be what failed.
	 */
	readonly retry = Effect.fnUntraced({ self: this }, function* (): Effect.fn.Return<void> {
		const at = alarmTime(this.#now() + RETRY_AFTER_MS);

		if (this.#set !== undefined && this.#set !== null && this.#set <= at) {
			return;
		}

		yield* storedCall(() => this.#storage.setAlarm(at));
		this.#set = at;
	});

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
	 * started, one at a time, in the order they are named. A job that dies saying it stays unknown.
	 */
	readonly #learn = Effect.fnUntraced({ self: this }, function* (): Effect.fn.Return<void> {
		for (const job of this.#jobs()) {
			if (this.#times.has(job.name) || job.next === undefined) {
				continue;
			}

			const told = yield* Effect.exit(this.#own(job.next));

			if (Exit.isSuccess(told)) {
				this.#times.set(job.name, told.value);
			}
		}
	});

	/**
	 * Once the storage alarm has fired (`fired`): runs every job that is due, one at a time, in the
	 * order they are named, records the times they answer, and sets the alarm for the next.
	 */
	readonly fire = Effect.fnUntraced({ self: this }, function* (): Effect.fn.Return<void> {
		const now = this.#now();

		for (const job of this.#jobs()) {
			const time = this.#times.get(job.name);

			if (time !== undefined && (time === null || time > now)) {
				continue;
			}

			const ran = yield* Effect.exit(
				this.#own(
					job.run.pipe(
						Effect.tapCause((cause) =>
							Effect.logError("An alarm job died", cause).pipe(
								Effect.annotateLogs({ event: EVENTS.alarmJobDied, "loopback.job": job.name }),
							),
						),
					),
				),
			);

			this.#times.set(job.name, Exit.isSuccess(ran) ? ran.value : now + RETRY_AFTER_MS);
		}

		yield* this.#schedule();
	});

	/**
	 * Sets the storage alarm for the earliest time any job holds. While a job has not yet said when
	 * it is next due, an alarm already set is never moved later or deleted: it may be that job's.
	 */
	readonly #schedule = Effect.fnUntraced({ self: this }, function* (): Effect.fn.Return<void> {
		const times = [...this.#times.values()].filter((time) => time !== null);
		// Held before it's compared with the alarm as set, which is held too, so it's set once.
		const earliest = times.length === 0 ? null : alarmTime(Math.min(...times));
		const unknown = this.#jobs().some((job) => !this.#times.has(job.name));

		if (this.#set === undefined) {
			this.#set = yield* storedCall(() => this.#storage.getAlarm());
		}

		let target = earliest;

		if (unknown && this.#set !== null) {
			target = earliest === null ? this.#set : Math.min(earliest, this.#set);
		}

		if (target === this.#set) {
			return;
		}

		if (target === null) {
			yield* storedCall(() => this.#storage.deleteAlarm());
		} else {
			yield* storedCall(() => this.#storage.setAlarm(target));
		}

		this.#set = target;
	});
}
