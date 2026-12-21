import type {
	Ask,
	Audience,
	PermissionInput,
	QuestionInput,
	Reply,
	TerminalAnsweredInput,
} from "@loopbacktools/contract";
import { describe, expect, it } from "@effect/vitest";
import { evictDurableObject, runInDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { Effect, Predicate } from "effect";
import { REVISION } from "@loopbacktools/contract/schema";
import { POLL_INTERVALS } from "../../src/core/domain/polling.ts";
import type { Move } from "../../src/core/space/moves.ts";
import { relayed } from "../../src/core/space/relay.ts";
import { personClient, personName, spaceClient } from "../../src/core/space/rpc.ts";
import { Meter, populate, rowsDuring } from "./meter.ts";
import type { MeterLine } from "./meter.ts";
import { heldAt, holdWorkspace } from "./clock.ts";
import { drain } from "./stores.ts";
import type { MeteredPerson } from "./worker.ts";

const OWNER = { id: "owner" };

const colour: QuestionInput = {
	questions: [
		{
			question: "Which colour should the button be?",
			options: [{ label: "Red" }, { label: "Blue" }],
		},
	],
	project: "budget",
};

/**
 * The owner's store in a workspace of its own, its SQL metered. It has taken a call already, so it
 * knows whose it is: a store records that once, on its first call, and never for an ask.
 */
const metered = async () => {
	const space = crypto.randomUUID();
	const stub = exports.MeteredPerson.getByName(personName(space, OWNER.id));

	const client = personClient(() => stub, {
		revision: REVISION,
		reader: { id: OWNER.id, groups: [] },
		store: { space, person: OWNER.id },
	});

	await Effect.runPromise(client.page("open", null, 1));

	return { stub, space: client };
};

type Fresh = Awaited<ReturnType<typeof metered>>;

/** Runs `effect` and answers the rows it wrote, after checking the statements `ran` matched. */
const written = async (
	{ stub }: Fresh,
	effect: Effect.Effect<unknown, unknown>,
	ran: ReadonlyArray<RegExp>,
) => {
	const { rowsWritten, lines } = await rowsDuring(stub, () => Effect.runPromise(effect));

	for (const statement of ran) {
		expect(
			lines.filter((line) => statement.test(line.sql)),
			`ran ${statement}`,
		).not.toHaveLength(0);
	}

	return rowsWritten;
};

/** A column of the ask's row, read without being metered. */
const column = (stub: Fresh["stub"], askId: string, name: string) =>
	runInDurableObject(
		stub,
		(object: MeteredPerson) =>
			// SAFETY: the columns read are the ask's text columns, each a string or null.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the column is read as this shape: checking it would add a refusal the test doesn't make today
			object.meter.exec(`SELECT ${name} AS value FROM asks WHERE id = ?`, askId).one().value as
				| string
				| null,
	);

/** Sets a column of the ask's row, without being metered. */
const setColumn = (stub: Fresh["stub"], askId: string, name: string, value: string | null) =>
	runInDurableObject(stub, (object: MeteredPerson) => {
		object.meter.exec(`UPDATE asks SET ${name} = ? WHERE id = ?`, value, askId);
	});

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

/** The follow-up question a person asks back, and the agent's turn it ends. */
const askBack = (space: Fresh["space"], askId: string) =>
	space.reply(askId, { outcome: "follow_up", question: "Why?" }, OWNER);

/** Opens a wait socket on the ask as a Worker does, and closes it. */
const waitAndLeave = async (stub: Fresh["stub"], askId: string) => {
	const response = await stub.fetch(`http://space/wait/${askId}/0`, {
		headers: { Upgrade: "websocket" },
	});

	expect(response.status).toBe(101);
	const socket = response.webSocket;

	if (socket === null) {
		throw new Error("no socket");
	}

	socket.accept();
	socket.close(1000, "done");
	await new Promise((resolve) => {
		setTimeout(resolve, 150);
	});
};

describe("what an ask writes", () => {
	it("keeps only the indexes on asks something reads, as each costs a row in every write it holds", async () => {
		const { stub } = await metered();

		const indexes = await runInDurableObject(stub, (object: MeteredPerson) =>
			object.meter
				.exec<{ name: string }>(
					"SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'asks' AND sql IS NOT NULL ORDER BY name",
				)
				.toArray()
				.map((row) => row.name),
		);

		// A search lists by last change; a retry finds its ask by key; the inbox's lists page by
		// position; the hooks job finds hooks' asks; the gone job finds the asks on their agent's move;
		// the rooms job finds the threads whose rooms are owed something, which alone it holds.
		// `asks_following` holds only rows with `followed_until` set, which nothing writes any more, so it
		// costs nothing: code before this reads it after a rollback, and it goes with search's index.
		expect(indexes).toEqual([
			"asks_awaiting_agent",
			"asks_by_changed",
			"asks_by_key",
			"asks_following",
			"asks_inbox",
			"asks_open_hooks",
			"asks_room_owed",
		]);
	});

	it("writes five rows to open an ask", async () => {
		const fresh = await metered();

		const rows = await written(
			fresh,
			fresh.space.open({ actor: OWNER, kind: "question", input: colour }),
			[/INSERT INTO asks/],
		);

		// The row, its id, its key, its place in the inbox, and its place by when it last changed.
		expect(rows).toBe(5);
	});

	it("writes five rows for a reply that closes it", async () => {
		const fresh = await metered();

		const ask = await Effect.runPromise(
			fresh.space.open({ actor: OWNER, kind: "question", input: colour }),
		);

		const rows = await written(
			fresh,
			fresh.space.reply(
				ask.id,
				{ outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
				OWNER,
			),
			[/INSERT INTO entries/, /UPDATE asks/],
		);

		// The entry and its key, the ask, and its place in the inbox and by when it last changed.
		expect(rows).toBe(5);
	});

	it("writes five rows for an ask back", async () => {
		const fresh = await metered();

		const ask = await Effect.runPromise(
			fresh.space.open({ actor: OWNER, kind: "question", input: colour }),
		);

		const rows = await written(fresh, askBack(fresh.space, ask.id), [
			/INSERT INTO entries/,
			/UPDATE asks/,
		]);

		// The entry and its key, the ask, its place by when it last changed, and its place among the
		// asks on their agent's move, which the gone job reads.
		expect(rows).toBe(5);
	});

	it("writes four rows for an agent's answer, its waiting stamped in the same write", async () => {
		const fresh = await metered();

		const ask = await Effect.runPromise(
			fresh.space.open({ actor: OWNER, kind: "question", input: colour }),
		);

		await Effect.runPromise(askBack(fresh.space, ask.id));
		// The agent was handed the question the usual way, so nothing is left to mark.
		const handed = await Effect.runPromise(fresh.space.takeReply(ask.id, 0));
		await Effect.runPromise(fresh.space.markDelivered(ask.id, handed?.seq ?? 0));
		await setColumn(fresh.stub, ask.id, "last_waited_at", minutesAgo(30));
		let answeredAt = "";

		const rows = await written(
			fresh,
			Effect.map(fresh.space.update({ askId: ask.id, message: "Because." }), (answered) => {
				const entry = answered.ask.thread.at(-1);
				answeredAt = entry?.author === "agent" ? entry.at : "";
			}),
			[/INSERT INTO entries/, /UPDATE asks/],
		);

		// The entry and its key, the ask, and its place by when it last changed.
		expect(rows).toBe(4);
		expect(answeredAt).not.toBe("");
		expect(await column(fresh.stub, ask.id, "last_waited_at")).toBe(answeredAt);
	});

	it("stamps an agent's waiting at most every ten minutes", async () => {
		const fresh = await metered();

		const ask = await Effect.runPromise(
			fresh.space.open({ actor: OWNER, kind: "question", input: colour }),
		);

		const nineAgo = minutesAgo(9);
		await setColumn(fresh.stub, ask.id, "last_waited_at", nineAgo);
		await waitAndLeave(fresh.stub, ask.id);
		expect(await column(fresh.stub, ask.id, "last_waited_at")).toBe(nineAgo);
		await setColumn(fresh.stub, ask.id, "last_waited_at", minutesAgo(11));
		await waitAndLeave(fresh.stub, ask.id);
		const stamped = await column(fresh.stub, ask.id, "last_waited_at");
		expect(Date.now() - Date.parse(stamped ?? "")).toBeLessThan(60_000);
	});
});

/** A day, in ms. */
const DAY = 24 * 60 * 60_000;

/** A store as `counted` sets it up, through `runInDurableObject`. */
interface Counted {
	meter?: Meter;
	alarms?: { set: number; deleted: number; at: number | null };
}

/**
 * The owner's store in `namespace`, with the ports or without, its SQL metered and its alarm calls
 * counted, once it has taken a call. Its alarm is kept in the test, never set on the runtime, so it
 * runs only when the test runs it (`runDurableObjectAlarm`, which reads it), whatever any clock says.
 * Its workspace's clock is held at `at` (ms), a day ahead unless given, or is the system's for `null`:
 * a held clock is the workspace's own (`holdWorkspace`), and stays at its moment until the test moves
 * it (`hold`). No other test's body, even one left running past its timeout, can move it or run the
 * store's alarm.
 */
const counted = async (
	namespace: "RecordingPerson" | "MeteredPerson",
	at: number | null = Date.now() + DAY,
) => {
	const space = crypto.randomUUID();

	if (at !== null) {
		holdWorkspace(space, at);
	}

	const stub = exports[namespace].getByName(personName(space, OWNER.id));

	const client = personClient(() => stub, {
		revision: REVISION,
		reader: { id: OWNER.id, groups: [] },
		store: { space, person: OWNER.id },
	});

	const alarms = await runInDurableObject(stub, async (object, state) => {
		// SAFETY: the stub is to a MeteredPerson, given a meter and a count of alarms here if it has
		// none yet.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the store is read as what the test makes of it: telling it apart would take a class check, or one of its own that adds a refusal the test doesn't make today
		const store = object as Counted;
		// Metered from now on, as `MeteredPerson` is from its start: the SQL client reads `exec` off
		// the store's `SqlStorage` at every statement.
		store.meter ??= new Meter(state.storage.sql);

		if (store.alarms === undefined) {
			const kept = { set: 0, deleted: 0, at: await state.storage.getAlarm() };

			if (kept.at !== null) {
				await state.storage.deleteAlarm();
			}

			Object.assign(state.storage, {
				getAlarm: async () => kept.at,
				setAlarm: async (when: number | Date) => {
					kept.set += 1;
					kept.at = Predicate.isNumber(when) ? when : when.getTime();
				},
				deleteAlarm: async () => {
					kept.deleted += 1;
					kept.at = null;
				},
			});
			store.alarms = kept;
		}

		return store.alarms;
	});

	await Effect.runPromise(client.page("open", null, 1));

	return {
		// SAFETY: either store the test names is a person's store given a meter above, which is all a
		// metered person's stub is read for.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the stub is read as a metered person's: telling which store it is would add a refusal the test doesn't make today
		stub: stub as Fresh["stub"],
		space: client,
		/** The moment the store's clock is held at (ms). */
		now: () => heldAt(space),
		/** Holds the store's clock at `at` (ms) from now on. */
		hold: (moment: number) => {
			holdWorkspace(space, moment);
		},
		/** When the store's alarm is set for, if it is. */
		alarm: () => alarms.at,
		/** The `setAlarm` calls the store made during `act`. */
		setAlarms: async <A>(act: () => Promise<A>) => {
			const before = alarms.set;
			await act();

			return alarms.set - before;
		},
		/** Every call on the store's alarm during `act`, `setAlarm` and `deleteAlarm` alike. */
		alarmCalls: async <A>(act: () => Promise<A>) => {
			const before = alarms.set + alarms.deleted;
			await act();

			return alarms.set + alarms.deleted - before;
		},
	};
};

/** Opens a wait socket on the ask as the core's held check does, and answers it with the frames it hears. */
const openWait = async (stub: Fresh["stub"], askId: string) => {
	const response = await stub.fetch(`http://space/wait/${askId}/0`, {
		headers: { Upgrade: "websocket" },
	});

	const socket = response.webSocket;

	if (socket === null) {
		throw new Error(`no socket: ${response.status}`);
	}

	const frames: Array<string> = [];
	socket.addEventListener("message", (event) => {
		frames.push(String(event.data));
	});
	socket.accept();

	return { socket, frames };
};

/** Lets the store take a socket's close, which it hears on its own turn. */
const settle = () =>
	new Promise((resolve) => {
		setTimeout(resolve, 30);
	});

/** The rows each statement that stamped an ask's `left_at` wrote. */
const stamps = (lines: ReadonlyArray<MeterLine>) =>
	lines.flatMap((line) => (/SET left_at/.test(line.sql) ? [line.rowsWritten] : []));

/** One of a task's checks as the core holds it: its look at the task, then its wait socket. */
const heldCheck = async (fresh: Fresh, askId: string) => {
	const state = await Effect.runPromise(fresh.space.followTask(askId, 0, POLL_INTERVALS, true));

	if (state.status !== "working") {
		throw new Error(state.status);
	}

	return openWait(fresh.stub, askId);
};

/** A window of a thread's life that wrote, as its line says it: each statement and its rows. */
const wrote = (window: string, lines: ReadonlyArray<MeterLine>): Array<string> => {
	const writes = lines.filter((line) => line.rowsWritten > 0);

	return writes.length === 0
		? []
		: [
				`${window}: ${writes.map((line) => `+${line.rowsWritten} ${line.sql.replaceAll(/\s+/g, " ").trim()}`).join("; ")}`,
			];
};

/**
 * A thread's life as the store design measured it: opened by a task, waited on for `seconds`,
 * answered, and taken. Each check is held 30 s and the next one comes a second after it, opening
 * its socket before the last one's closes, as the core keeps a quiet check's socket open past its
 * answer. Hosted, the outbox's rows and the alarm calls that hand each change over count too. With
 * the counts come the windows that wrote, each statement and its rows, for a count that's off to
 * say which write it was.
 */
const waitedLife = async (namespace: "MeteredPerson" | "RecordingPerson", seconds: number) => {
	const fresh = await counted(namespace);
	const start = fresh.now();
	let rows = 0;
	let calls = 0;
	let checks = 0;
	let askId = "";
	const windows: Array<string> = [];

	/** Counts the rows `act` writes, and its calls on the store's alarm, as the window `named`. */
	const part = async (named: string, act: () => Promise<void>) => {
		calls += await fresh.alarmCalls(async () => {
			const during = await rowsDuring(fresh.stub, act);
			rows += during.rowsWritten;
			windows.push(...wrote(named, during.lines));
		});
	};

	/**
	 * Hosted, the outbox and the attention hints handed over, as the store's alarm does once a change
	 * is kept: their rows count, and its alarm calls are the test's own running of it, as the design's measurement had.
	 */
	const handOver = async () => {
		if (namespace === "RecordingPerson") {
			const during = await rowsDuring(fresh.stub, () => drain(fresh.stub, "outbox"));
			rows += during.rowsWritten;
			windows.push(...wrote("hand over", during.lines));
		}
	};

	await part("open", async () => {
		({ id: askId } = await Effect.runPromise(
			fresh.space.open({ actor: OWNER, kind: "question", input: colour, asTask: true }),
		));
	});
	await handOver();

	let last: Awaited<ReturnType<typeof openWait>> | undefined;

	for (let at = 0; at < seconds; at += 31) {
		fresh.hold(start + at * 1000);
		const held = last;

		// oxlint-disable-next-line no-await-in-loop -- one check after another, each once the one before it has been answered, as a client's are
		await part(`check ${checks}`, async () => {
			last = await heldCheck(fresh, askId);
			held?.socket.close(1000, "held");
			await settle();
		});
		checks += 1;
	}

	fresh.hold(start + seconds * 1000);
	await part("reply", async () => {
		await Effect.runPromise(
			fresh.space.reply(
				askId,
				{ version: 1, outcome: "answered", answers: [{ question: "1", selected: ["Blue"] }] },
				OWNER,
			),
		);
	});
	await settle();
	expect(last?.frames).toContain("reply");

	// The held check heard the news and ends; a fresh check takes the reply.
	await part("take", async () => {
		last?.socket.close(1000, "news");
		await settle();
		const taken = await Effect.runPromise(fresh.space.followTask(askId, 0, POLL_INTERVALS, true));
		expect(taken.status).toBe("completed");
	});
	await handOver();

	return { life: { rows, calls, checks }, windows };
};

describe("what waiting writes", () => {
	/**
	 * Measured on this code, the store design's lives (results.md): 5 minutes, 30 and 8 hours. Waiting
	 * writes the row its first check writes down its agent in (`left_at` cleared), then only the stamp
	 * a retry's window needs, every ten minutes, and sets no alarm: today's following wrote 54 rows
	 * and 26 alarms over 30 minutes. Each fails with one more row or call, and names the windows that
	 * wrote, each statement and its rows.
	 */
	it.each([
		["MeteredPerson", 300, { rows: 12, calls: 0, checks: 10 }],
		["MeteredPerson", 1800, { rows: 14, calls: 0, checks: 59 }],
		["MeteredPerson", 28_800, { rows: 58, calls: 0, checks: 930 }],
		["RecordingPerson", 300, { rows: 22, calls: 2, checks: 10 }],
		["RecordingPerson", 1800, { rows: 24, calls: 2, checks: 59 }],
		["RecordingPerson", 28_800, { rows: 68, calls: 2, checks: 930 }],
	] as const)(
		"writes what %s's thread waited on for %i s writes, and no more",
		async (namespace, seconds, measured) => {
			const { life, windows } = await waitedLife(namespace, seconds);

			expect(life, windows.join("\n")).toEqual(measured);
		},
		120_000,
	);

	it("writes one row when a thread's last wait ends with no reply, and none when a check takes the reply", async () => {
		const fresh = await counted("MeteredPerson");

		const left = await Effect.runPromise(
			fresh.space.open({ actor: OWNER, kind: "question", input: colour, asTask: true }),
		);

		const leaving = await heldCheck(fresh, left.id);

		const abandoned = await rowsDuring(fresh.stub, async () => {
			leaving.socket.close(1000, "The agent stopped waiting.");
			await settle();
		});

		const answered = await Effect.runPromise(
			fresh.space.open({ actor: OWNER, kind: "question", input: colour, asTask: true }),
		);

		const holding = await heldCheck(fresh, answered.id);
		await Effect.runPromise(
			fresh.space.reply(
				answered.id,
				{ version: 1, outcome: "answered", answers: [{ question: "1", selected: ["Blue"] }] },
				OWNER,
			),
		);

		const taken = await rowsDuring(fresh.stub, async () => {
			holding.socket.close(1000, "news");
			await settle();
			await Effect.runPromise(fresh.space.followTask(answered.id, 0, POLL_INTERVALS, true));
		});

		expect(stamps(abandoned.lines)).toEqual([1]);
		expect(abandoned.rowsWritten).toBe(1);
		expect(stamps(taken.lines)).toEqual([]);
	});
});

describe("what an ask on its agent's move costs the alarm", () => {
	it("reads only the asks on their agent's move when the gone job runs", async () => {
		const fresh = await metered();
		await populate(fresh.stub, { open: 1000, closed: 0 });

		const ids = await runInDurableObject(fresh.stub, (object: MeteredPerson) =>
			object.meter
				.exec<{ id: string }>("SELECT id FROM asks LIMIT 2")
				.toArray()
				.map((row) => row.id),
		);

		// Two of them on their agent's move, the person having replied a moment before: not due yet.
		for (const id of ids) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await setColumn(fresh.stub, id, "status", "awaiting_agent");
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await setColumn(fresh.stub, id, "updated_at", minutesAgo(1));
		}

		// Its alarm runs as the store restarts, which runs every job.
		await runInDurableObject(fresh.stub, (_object, state) =>
			state.storage.setAlarm(Date.now() + 60_000),
		);
		await evictDurableObject(fresh.stub);

		const { lines } = await rowsDuring(fresh.stub, () => runDurableObjectAlarm(fresh.stub));
		const gone = lines.filter((line) => /status = 'awaiting_agent'/.test(line.sql));
		// Read once, as the job looks for what is due and answers when the next is from what it read:
		// the two asks' rows, and nothing of the thousand others.
		expect(gone).toHaveLength(1);
		expect(gone.reduce((rows, line) => rows + line.rowsRead, 0)).toBeLessThanOrEqual(2);
	});
});

describe("an ask's life", () => {
	it("writes at most fifteen rows for an ask's life as the measurements define it", async () => {
		const fresh = await metered();
		const mine = { actor: OWNER, kind: "question", input: colour, client: "test 1.0" } as const;

		const { rowsWritten, lines } = await rowsDuring(fresh.stub, async () => {
			const ask = await Effect.runPromise(fresh.space.open(mine));
			// An agent that waited long ago waits again: the one stamp.
			await setColumn(fresh.stub, ask.id, "last_waited_at", minutesAgo(11));
			await Effect.runPromise(fresh.space.open(mine));
			await Effect.runPromise(fresh.space.open(mine));
			await Effect.runPromise(
				fresh.space.reply(
					ask.id,
					{ outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
					OWNER,
				),
			);
			const handed = await Effect.runPromise(fresh.space.takeReply(ask.id, 0));
			await Effect.runPromise(fresh.space.markDelivered(ask.id, handed?.seq ?? 0, "a".repeat(64)));
		});

		for (const statement of [
			/INSERT INTO asks/,
			/UPDATE asks SET last_waited_at/,
			/INSERT INTO entries/,
			/UPDATE entries SET delivered_at/,
		]) {
			expect(lines.filter((line) => statement.test(line.sql))).not.toHaveLength(0);
		}

		// Eleven, the ask's row of the search index, written as it opens and as it closes, and its place
		// by when it last changed, moved as it opens and as it closes.
		expect(rowsWritten).toBeLessThanOrEqual(15);
	});
});

describe("what the relay costs a change", () => {
	it("reads nothing of the relay for a change to an ask shared with no one", async () => {
		const fresh = await metered();

		// Once a wake, the store's alarm reads each job's time as the first job tells it its own,
		// the relay's `next` among them: an ask followed first warms it.
		const warm = await Effect.runPromise(
			fresh.space.open({ actor: OWNER, kind: "question", input: { ...colour, project: "warm" } }),
		);

		await Effect.runPromise(fresh.space.followTask(warm.id, 0, POLL_INTERVALS));

		const ask = await Effect.runPromise(
			fresh.space.open({ actor: OWNER, kind: "question", input: colour }),
		);

		const { lines } = await rowsDuring(fresh.stub, async () => {
			// An agent follows it, the person asks back, and the agent answers.
			await Effect.runPromise(fresh.space.followTask(ask.id, 0, POLL_INTERVALS));
			await Effect.runPromise(askBack(fresh.space, ask.id));
			await Effect.runPromise(fresh.space.update({ askId: ask.id, message: "Red." }));
			await Effect.runPromise(fresh.space.close(ask.id, "Not needed."));
		});

		// Each change ran: an ask back, a move and a close. The follow writes nothing.
		expect(lines.filter((line) => /UPDATE asks/.test(line.sql)).length).toBeGreaterThanOrEqual(3);
		expect(lines.filter((line) => /\brelay\b/.test(line.sql)).map((line) => line.sql)).toEqual([]);
	});
});

/** The rows the statements written to `table` wrote, of those `lines` ran. */
const writtenTo = (table: string, lines: ReadonlyArray<MeterLine>) =>
	lines
		.filter((line) => new RegExp(`\\b${table}\\b`).test(line.sql))
		.reduce((rows, line) => rows + line.rowsWritten, 0);

/** The owner's store with the ask-events port, its SQL metered and its alarm calls counted. */
const recording = () => counted("RecordingPerson");

/**
 * What sharing and the ask-events port cost each change, as measurements.md section C has them (C0,
 * C5 and C8): the relay's rows and the outbox's in the owner's store, the workspace store's row for
 * each pointer that moves, and the alarm calls with the port. Each test holds the clock of its own
 * workspace's stores a day ahead and keeps its store's alarm off the runtime: a job made due runs only
 * when the test runs the store's alarm (RV-17), and no other test's body, even one left running past
 * its timeout, can move that clock or run that alarm.
 */
describe("what sharing and the port cost a change", () => {
	const everyone: Audience = { workspace: true, groups: [], canDecide: false };

	const answered: Reply = {
		outcome: "answered",
		version: 1,
		answers: [{ question: "1", selected: ["Red"] }],
	};

	it("writes two rows of the relay for each change to a shared ask: its row, and the job's delete", async () => {
		const fresh = await counted("MeteredPerson");

		const ask = await Effect.runPromise(
			fresh.space.open({ actor: OWNER, kind: "question", input: colour }),
		);

		const changes: ReadonlyArray<readonly [string, () => Promise<Ask | Move>]> = [
			["shared", () => Effect.runPromise(fresh.space.setAudience(ask.id, everyone, OWNER, true))],
			["asked back", () => Effect.runPromise(askBack(fresh.space, ask.id))],
			["answered", () => Effect.runPromise(fresh.space.update({ askId: ask.id, message: "Red." }))],
			["closed", () => Effect.runPromise(fresh.space.reply(ask.id, answered, OWNER))],
		];

		for (const [change, act] of changes) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const made = await rowsDuring(fresh.stub, act);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const sent = await rowsDuring(fresh.stub, () => drain(fresh.stub, "relay"));
			expect(writtenTo("relay", made.lines), change).toBe(1);
			expect(writtenTo("relay", sent.lines), change).toBe(1);
		}
	});

	it("writes two rows of the outbox for each change: its row, and the job's delete", async () => {
		const fresh = await recording();

		// The brief's life with the port: the opening, then the reply that closes it, two changes.
		const ask = await Effect.runPromise(
			fresh.space.open({ actor: OWNER, kind: "question", input: colour, client: "test 1.0" }),
		);

		const opened = await rowsDuring(fresh.stub, () => drain(fresh.stub, "outbox"));

		const closing = await rowsDuring(fresh.stub, () =>
			Effect.runPromise(fresh.space.reply(ask.id, answered, OWNER)),
		);

		const closed = await rowsDuring(fresh.stub, () => drain(fresh.stub, "outbox"));
		// Its changes: replied and closed, two rows written with the reply, and two deleted after.
		expect(writtenTo("outbox", closing.lines)).toBe(2);
		expect(writtenTo("outbox", [...opened.lines, ...closed.lines])).toBe(3);
	});

	it("sets the alarm once for each change with the port, shared or not", async () => {
		const fresh = await recording();

		const ask = await fresh.setAlarms(() =>
			Effect.runPromise(fresh.space.open({ actor: OWNER, kind: "question", input: colour })),
		);

		expect(ask).toBe(1);
		const opened = (await Effect.runPromise(fresh.space.page("open", null, 1))).items[0];

		if (opened === undefined) {
			throw new Error("No ask.");
		}

		await drain(fresh.stub, "outbox");

		// Each change to a shared ask records a change and queues its relay: one alarm for both. The
		// jobs it made due, run on the alarm, set none, but for an ask back's: it leaves the ask on its
		// agent's move, so once they have run, the alarm is set for the gone job, an hour on.
		const changes: ReadonlyArray<readonly [string, () => Promise<Ask | Move>, number]> = [
			[
				"shared",
				() => Effect.runPromise(fresh.space.setAudience(opened.id, everyone, OWNER, true)),
				0,
			],
			["asked back", () => Effect.runPromise(askBack(fresh.space, opened.id)), 1],
			[
				"answered",
				() => Effect.runPromise(fresh.space.update({ askId: opened.id, message: "Red." })),
				0,
			],
			["closed", () => Effect.runPromise(fresh.space.reply(opened.id, answered, OWNER)), 0],
		];

		for (const [change, act, after] of changes) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await fresh.setAlarms(act), change).toBe(1);
			expect(
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				await fresh.setAlarms(async () => {
					await drain(fresh.stub, "relay");
					await drain(fresh.stub, "outbox");
				}),
				change,
			).toBe(after);
		}
	});

	it("sets the alarm once for a hook's ask, self-hosted or with the port", async () => {
		for (const namespace of ["MeteredPerson", "RecordingPerson"] as const) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const fresh = await counted(namespace);

			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const prompt = await fresh.setAlarms(() =>
				Effect.runPromise(
					fresh.space.permission({
						actor: OWNER,
						input: {
							tool: "Bash",
							input: JSON.stringify({ command: "pnpm test", description: "Run the tests" }),
							session: "session-1",
							cwd: "/Users/owner/projects/budget",
						},
					}),
				),
			);

			expect(prompt, namespace).toBe(1);
		}
	});

	/**
	 * A permission prompt, as the plugin's hook passes it on from the main agent, whose `${agent_id}`
	 * fills as "", and the end of that agent's turn, as its Stop hook sends it.
	 */
	const PROMPT: PermissionInput = {
		tool: "Bash",
		input: JSON.stringify({ command: "pnpm test", description: "Run the tests" }),
		session: "session-1",
		agent: "",
		cwd: "/Users/owner/projects/budget",
	};

	const STOP: TerminalAnsweredInput = { event: "turn", session: PROMPT.session };

	/**
	 * A hook's ask's life in the owner's store, with the port or without, from its opening a day on to
	 * the store's alarm an hour and a minute later, which closes it as expired if nothing closed it
	 * first; the terminal closes it ten minutes in, when `terminal`. Every alarm the store set in
	 * between is run, as the runtime would. Answers the rows written and the alarm calls made by the
	 * whole life, and the rows the close wrote: the terminal's, or the expiry's, leaving out what the
	 * outbox job hands over in the alarm that expired it, which hands the close over too.
	 */
	const life = async (namespace: "RecordingPerson" | "MeteredPerson", terminal: boolean) => {
		const opened = Date.now() + DAY;
		const fresh = await counted(namespace, opened);
		let rows = 0;
		let calls = 0;

		/**
		 * Runs a part of the life, counting it in, and answers the rows it wrote, but for the outbox
		 * job's and the attention job's deletes of what they handed over.
		 */
		const part = async <A>(act: () => Promise<A>) => {
			let lines: ReadonlyArray<MeterLine> = [];
			calls += await fresh.alarmCalls(async () => {
				({ lines } = await rowsDuring(fresh.stub, act));
			});
			rows += lines.reduce((sum, line) => sum + line.rowsWritten, 0);

			return lines
				.filter((line) => !/DELETE FROM (?:outbox|attention)/.test(line.sql))
				.reduce((sum, line) => sum + line.rowsWritten, 0);
		};

		/** The store's alarm, run while one is set and due, as the runtime runs it. */
		const alarms = async () => {
			for (let run = 0; run < 10; run += 1) {
				const due = fresh.alarm();

				if (due === null || due > fresh.now()) {
					return;
				}

				// oxlint-disable-next-line no-await-in-loop -- each run starts once the one before it has finished, as a store's alarm and the jobs it runs do
				await runDurableObjectAlarm(fresh.stub);
			}

			throw new Error("The store's alarm kept coming due.");
		};

		await part(() => Effect.runPromise(fresh.space.permission({ actor: OWNER, input: PROMPT })));
		await part(alarms);
		let close = 0;

		if (terminal) {
			fresh.hold(opened + 10 * 60_000);
			close = await part(() =>
				Effect.runPromise(fresh.space.terminal({ actor: OWNER, input: STOP })),
			);
			await part(alarms);
		}

		fresh.hold(opened + 61 * 60_000);
		const hour = await part(alarms);

		if (!terminal) {
			close = hour;
		}

		const left = await runInDurableObject(fresh.stub, (_, state) => ({
			status: state.storage.sql
				.exec<{ status: string }>("SELECT status FROM asks WHERE hook IS NOT NULL")
				.one().status,
			alarm: state.storage.getAlarm(),
		}));

		expect(left.status).toBe("closed");
		expect(await left.alarm).toBeNull();

		return { rows, calls, close };
	};

	/**
	 * A hook's ask's life, as `life` counts it: closed as expired, and closed by the terminal, self-hosted
	 * and with the port. Each fails with one more row or alarm call.
	 */
	it.each([
		["MeteredPerson", { rows: 11, close: 5, calls: 2 }, { rows: 11, close: 5, calls: 2 }],
		["RecordingPerson", { rows: 19, close: 7, calls: 6 }, { rows: 19, close: 7, calls: 5 }],
	] as const)(
		"costs a hook's ask's life no more rows or alarm calls when the terminal closes it than when it expires (%s)",
		async (namespace, whenExpired, whenAnswered) => {
			const expired = await life(namespace, false);
			const answeredLife = await life(namespace, true);
			expect(expired, "expired").toEqual(whenExpired);
			expect(answeredLife, "closed by the terminal").toEqual(whenAnswered);
			// The terminal's close is the expiry's move under another reason, and writes what it writes.
			expect(answeredLife.close).toBe(expired.close);
			expect(answeredLife.rows).toBe(expired.rows);
			// It sets the hooks job's time to none, so the store's alarm never wakes at the hour for the
			// ask: with the port, that wake's clearing of the alarm is one call fewer.
			expect(answeredLife.calls).toBeLessThanOrEqual(expired.calls);
		},
	);

	/**
	 * Every input the plugin's hooks send that finds nothing to close, with a hook's ask open that
	 * none of them matches (`PROMPT`'s, the main agent's in session 1): another session's turn, a
	 * subagent's turn naming no agent, as an internal agent's might, or another agent, and a plan no
	 * review shows.
	 */
	const NOTHING_TO_CLOSE: ReadonlyArray<TerminalAnsweredInput> = [
		{ event: "turn", session: "session-2" },
		{ event: "subagent_turn", session: "session-1", agent: "" },
		{ event: "subagent_turn", session: "session-1" },
		{ event: "subagent_turn", session: "session-1", agent: "a9" },
		{ event: "plan", session: "session-1", agent: "", plan: "# Plan: no review shows this" },
	];

	it.each(["MeteredPerson", "RecordingPerson"] as const)(
		"writes nothing and calls no alarm for a hook's input with nothing to close (%s)",
		async (namespace) => {
			const fresh = await counted(namespace);
			await Effect.runPromise(fresh.space.permission({ actor: OWNER, input: PROMPT }));
			// Nothing is left due: the outbox handed over, and the store's alarm is the hooks job's
			// alone, an hour on. The alarm is the test's to run, so none runs while a call is measured.
			await drain(fresh.stub, "outbox");
			expect(fresh.alarm() ?? 0).toBeGreaterThan(fresh.now() + 59 * 60_000);

			for (const input of NOTHING_TO_CLOSE) {
				let measured: Awaited<ReturnType<typeof rowsDuring>> | undefined;

				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				const calls = await fresh.alarmCalls(async () => {
					measured = await rowsDuring(fresh.stub, () =>
						Effect.runPromise(fresh.space.terminal({ actor: OWNER, input })),
					);
				});

				const said = `${JSON.stringify(input)} ran ${JSON.stringify(measured?.lines.map((line) => [line.sql.trim().slice(0, 60), line.rowsWritten]))}`;
				expect(measured?.rowsWritten, said).toBe(0);
				expect(calls, said).toBe(0);
			}
		},
	);

	it.each(["MeteredPerson", "RecordingPerson"] as const)(
		"writes a row for each reply a turn's end voids, and calls no alarm (%s)",
		async (namespace) => {
			const fresh = await counted(namespace);

			const prompt = await Effect.runPromise(
				fresh.space.permission({ actor: OWNER, input: PROMPT }),
			);

			// Claude Code's own prompt answered it, then the person allows it in the inbox: it closes,
			// with the Allow no call has taken.
			await Effect.runPromise(
				fresh.space.reply(
					prompt.id,
					{ outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Allow"] }] },
					OWNER,
				),
			);
			await drain(fresh.stub, "outbox");
			let measured: Awaited<ReturnType<typeof rowsDuring>> | undefined;

			const calls = await fresh.alarmCalls(async () => {
				measured = await rowsDuring(fresh.stub, () =>
					Effect.runPromise(fresh.space.terminal({ actor: OWNER, input: STOP })),
				);
			});

			const said = JSON.stringify(
				measured?.lines.map((line) => [line.sql.trim().slice(0, 60), line.rowsWritten]),
			);

			// The voided reply's entry alone: nothing indexes when it was voided, and no change is
			// recorded, as nothing anyone sees changed.
			expect(measured?.rowsWritten, said).toBe(1);
			expect(calls, said).toBe(0);
		},
	);

	it("reads the open hooks' asks, and the turn's own closed prompts by their keys, for a turn with nothing to close, however many asks the store keeps", async () => {
		const fresh = await counted("MeteredPerson", null);
		await populate(fresh.stub, { open: 100, closed: 100 });

		// Five of this session's asks its turns closed before, and two open of another session.
		for (let time = 0; time < 5; time += 1) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await Effect.runPromise(fresh.space.permission({ actor: OWNER, input: PROMPT }));
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await Effect.runPromise(fresh.space.terminal({ actor: OWNER, input: STOP }));
		}

		for (const command of ["pnpm build", "pnpm lint"]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await Effect.runPromise(
				fresh.space.permission({
					actor: OWNER,
					input: { ...PROMPT, session: "session-2", input: JSON.stringify({ command }) },
				}),
			);
		}

		const { rowsRead, rowsWritten, lines } = await rowsDuring(fresh.stub, () =>
			Effect.runPromise(fresh.space.terminal({ actor: OWNER, input: STOP })),
		);

		const said = JSON.stringify(
			lines.map((line) => [line.sql.trim().slice(0, 60), line.rowsRead, line.rowsWritten]),
		);

		// Four statements: the open hooks' asks, through their partial index, a row each (2); and the
		// turn's own prompts, by their keys, each closed one a call waited on within the hour with its
		// one turn, the close, looked through for a reply no call took, or one a call took within the
		// take-back window (22, for its five); and the replies handed to a prompt the plugin named, through
		// their partial index, of which there are none (2, however many asks the store keeps); and the
		// turn's own prompts again, by their keys, for those a plugin's prompt opened, to write down that
		// their turn ended, of which there are none (6, for its five). The store's other asks, open or
		// closed, and the other session's, are never read.
		expect(lines, said).toHaveLength(4);
		expect(rowsRead, said).toBe(32);
		expect(rowsWritten, said).toBe(0);
	});

	it("writes one row in the workspace's store for each pointer set, moved or dropped, and none for one that stays", async () => {
		const space = crypto.randomUUID();
		const stub = exports.MeteredSpace.getByName(space);

		const as = (reader: string) =>
			spaceClient(() => stub, {
				revision: REVISION,
				reader: { id: reader, groups: [] },
				store: { space },
			});

		const group = await Effect.runPromise(as(OWNER.id).createGroup("Backend"));

		const ask = await Effect.runPromise(
			personClient(() => exports.Person.getByName(personName(space, OWNER.id)), {
				revision: REVISION,
				reader: { id: OWNER.id, groups: [] },
				store: { space, person: OWNER.id },
			}).open({ actor: OWNER, kind: "question", input: colour }),
		);

		// Each relay from a read after the one before, as the owner's store numbers them.
		let reads = 0;

		const relay = (audience: Audience, closed: boolean, dropped: ReadonlyArray<string> = []) =>
			rowsDuring(stub, () =>
				Effect.runPromise(
					as(OWNER.id).applyShares(OWNER.id, [
						relayed(
							closed
								? { ...ask, audience, status: "closed" as const, closedAt: ask.createdAt }
								: { ...ask, audience },
							{ ...ask, hook: null, hookRequest: null, audienceEpochs: {} },
							dropped,
							(reads += 1),
						),
					]),
				),
			);

		const both: Audience = { workspace: true, groups: [group.id], canDecide: false };
		// Shared with two principals: two pointers set.
		expect(writtenTo("shared", (await relay(both, false)).lines)).toBe(2);
		// A change that moves no pointer: none written.
		expect(writtenTo("shared", (await relay(both, false)).lines)).toBe(0);
		// Closed: both pointers moved.
		expect(writtenTo("shared", (await relay(both, true)).lines)).toBe(2);
		// Narrowed to the workspace: the group's pointer dropped.
		expect(writtenTo("shared", (await relay(everyone, true, [`g:${group.id}`])).lines)).toBe(1);
	});
});
