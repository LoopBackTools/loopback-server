import type { QuestionInput } from "@loopbacktools/contract";
import { describe, expect, it, vi } from "@effect/vitest";
import { runInDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { Effect } from "effect";
import { REVISION } from "@loopbacktools/contract/schema";
import { POLL_INTERVALS } from "../../src/core/domain/polling.ts";
import { personClient, personName } from "../../src/core/space/rpc.ts";
import { populate, rowsDuring } from "./meter.ts";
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
	ran: readonly RegExp[],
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
	if (socket === null) throw new Error("no socket");
	socket.accept();
	socket.close(1000, "done");
	await new Promise((resolve) => setTimeout(resolve, 150));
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
		// A search without words lists by last change; a retry finds its ask by key; the follow alarm
		// finds the asks followed; the inbox's lists page by position; the hooks job finds hooks' asks.
		expect(indexes).toEqual([
			"asks_by_changed",
			"asks_by_key",
			"asks_following",
			"asks_inbox",
			"asks_open_hooks",
		]);
	});

	it("writes six rows to open an ask", async () => {
		const fresh = await metered();
		const rows = await written(
			fresh,
			fresh.space.open({ actor: OWNER, kind: "question", input: colour }),
			[/INSERT INTO asks/],
		);
		// The row, its id, its key, its place in the inbox, its place by when it last changed, and its
		// row of the search index.
		expect(rows).toBe(6);
	});

	it("writes six rows for a reply that closes it", async () => {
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
		// The entry and its key, the ask, its place in the inbox and by when it last changed, and its
		// row of the search index, written anew as it closes.
		expect(rows).toBe(6);
	});

	it("writes four rows for an ask back", async () => {
		const fresh = await metered();
		const ask = await Effect.runPromise(
			fresh.space.open({ actor: OWNER, kind: "question", input: colour }),
		);
		const rows = await written(fresh, askBack(fresh.space, ask.id), [
			/INSERT INTO entries/,
			/UPDATE asks/,
		]);
		// The entry and its key, the ask, and its place by when it last changed.
		expect(rows).toBe(4);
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

describe("what following writes", () => {
	/** Runs `act` with the clock at `when`, in the test and in the store; timers run as ever. */
	const atTime = async <A>(when: number, act: () => Promise<A>): Promise<A> => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(when);
		try {
			return await act();
		} finally {
			vi.useRealTimers();
		}
	};

	it("writes a task's following at most once a minute, however often it polls", async () => {
		const fresh = await metered();
		const ask = await Effect.runPromise(
			fresh.space.open({ actor: OWNER, kind: "question", input: colour }),
		);
		const start = Date.now();
		let working = 0;
		// Metered once over every poll, so each poll is the one call into the store it makes: three
		// each, metering each apart, ran past five seconds on a loaded machine.
		const { lines } = await rowsDuring(fresh.stub, () =>
			atTime(start, async () => {
				for (let poll = 0; poll < 35; poll += 1) {
					vi.setSystemTime(start + poll * 2_000);
					const state = await Effect.runPromise(fresh.space.followTask(ask.id, 0, POLL_INTERVALS));
					if (state.status === "working") working += 1;
				}
			}),
		);
		const writes = lines.filter((line) => /UPDATE asks SET followed_until/.test(line.sql)).length;
		// The polls ran, and were seen to follow the ask.
		expect(working).toBe(35);
		expect(writes).toBeGreaterThan(0);
		expect(writes).toBeLessThanOrEqual(2);
	});

	it("reads only the asks being followed when the follow alarm runs", async () => {
		const fresh = await metered();
		await populate(fresh.stub, { open: 1_000, closed: 0 });
		const ids = await runInDurableObject(fresh.stub, (object: MeteredPerson) =>
			object.meter
				.exec<{ id: string }>("SELECT id FROM asks LIMIT 2")
				.toArray()
				.map((row) => row.id),
		);
		await setColumn(fresh.stub, ids[0] ?? "", "followed_until", minutesAgo(-5));
		await setColumn(fresh.stub, ids[1] ?? "", "followed_until", minutesAgo(-30));
		// A store that held these asks as followed has its alarm set for them.
		await runInDurableObject(fresh.stub, (_object, state) =>
			state.storage.setAlarm(Date.now() + 60_000),
		);
		const { rowsRead, lines } = await rowsDuring(fresh.stub, () =>
			runDurableObjectAlarm(fresh.stub),
		);
		expect(lines.filter((line) => /followed_until/.test(line.sql))).not.toHaveLength(0);
		expect(rowsRead).toBeLessThanOrEqual(6);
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
		// Each change ran: a follow, an ask back, a move and a close.
		expect(lines.filter((line) => /UPDATE asks/.test(line.sql)).length).toBeGreaterThan(3);
		expect(lines.filter((line) => /\brelay\b/.test(line.sql)).map((line) => line.sql)).toEqual([]);
	});
});
