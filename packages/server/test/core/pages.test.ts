import { askKey, askPosition, UNSHARED } from "@loopbacktools/contract";
import type { Me, QuestionInput } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { describe, expect, it } from "@effect/vitest";
import { runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { Effect, Predicate } from "effect";
import { mergeNewest } from "../../src/core/domain/pages.ts";
import { personClient, personName, spaceClient } from "../../src/core/space/rpc.ts";
import { BACKFILL_INBOX_ORDER } from "../../src/core/space/migrations.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { populate, rowsDuring } from "./meter.ts";
import { personClientFor, personStub, pointTo, workspaceStub } from "./stores.ts";
import type { MeteredPerson, MeteredSpace } from "./worker.ts";
import { ok } from "./answered.ts";

const OWNER = { id: "owner" };

/** A question the owner opens. */
interface OwnersQuestion {
	actor: typeof OWNER;
	kind: "question";
	input: QuestionInput;
}

const question = (text: string): OwnersQuestion => ({
	actor: OWNER,
	kind: "question",
	input: {
		questions: [{ question: text, options: [{ label: "Yes" }, { label: "No" }] }],
		project: "pages",
	},
});

/** The owner's store in a workspace of its own, where their agents' asks are kept. */
const freshSpace = () => {
	const name = crypto.randomUUID();

	return { stub: personStub(name, OWNER.id), space: personClientFor(name, OWNER.id) };
};

/**
 * The owner's store, its SQL metered: the store a list pages their asks from, each a row as
 * `populate` writes it. Called once first, so it knows whose it is.
 */
const freshMetered = async () => {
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

const at = (id: string, ms: number) => ({ id, ms });

describe("merging pages", () => {
	it("merges sources newest first, ties broken by id, each ask once", () => {
		const merged = mergeNewest(
			[
				{ items: [at("b", 5), at("a", 5)], more: true },
				{ items: [at("c", 5), at("b", 5)], more: false },
			],
			(x) => ({ at: x.ms, id: x.id }),
			(x) => x.id,
			2,
		);

		expect(merged.items.map((x) => x.id)).toEqual(["c", "b"]);
		expect(merged.next).toEqual({ at: 5, id: "b" });
	});

	it("ends where nothing is left in any source", () => {
		const merged = mergeNewest(
			[
				{ items: [{ id: "b", ms: 2 }], more: false },
				{ items: [{ id: "a", ms: 1 }], more: false },
			],
			(x) => ({ at: x.ms, id: x.id }),
			(x) => x.id,
			2,
		);

		expect(merged.items.map((x) => x.id)).toEqual(["b", "a"]);
		expect(merged.next).toBeNull();
	});

	it("leaves out what is older than where a source that has more stopped", () => {
		// "a" has more past its last item at 9: anything of "b" older than 9 might come after those.
		const merged = mergeNewest(
			[
				{
					items: [
						{ id: "x", ms: 10 },
						{ id: "y", ms: 9 },
					],
					more: true,
				},
				{ items: [{ id: "z", ms: 3 }], more: false },
			],
			(x) => ({ at: x.ms, id: x.id }),
			(x) => x.id,
			5,
		);

		expect(merged.items.map((x) => x.id)).toEqual(["x", "y"]);
		expect(merged.next).toEqual({ at: 9, id: "y" });
	});
	it("ends a page where a source stopped short of its page, past asks it left out", () => {
		// "a" examined all it may down to 6 and found only 9 to show: the page ends at 6, not at 9.
		const merged = mergeNewest(
			[
				{ items: [{ id: "x", ms: 9 }], more: true, stoppedAt: { at: 6, id: "w" } },
				{
					items: [
						{ id: "y", ms: 8 },
						{ id: "z", ms: 3 },
					],
					more: false,
				},
			],
			(x) => ({ at: x.ms, id: x.id }),
			(x) => x.id,
			5,
		);

		expect(merged.items.map((x) => x.id)).toEqual(["x", "y"]);
		expect(merged.next).toEqual({ at: 6, id: "w" });

		const empty = mergeNewest(
			[{ items: [], more: true, stoppedAt: { at: 6, id: "w" } }],
			(x: { id: string; ms: number }) => ({ at: x.ms, id: x.id }),
			(x) => x.id,
			5,
		);

		expect(empty).toEqual({ items: [], next: { at: 6, id: "w" } });
	});
});

describe("the inbox's order", () => {
	it.live("orders an old row by when it closed", () =>
		Effect.gen(function* () {
			const stub = workspaceStub(crypto.randomUUID());

			const row = yield* Effect.promise(() =>
				runInDurableObject(stub, (_, state) => {
					const sql = state.storage.sql;
					sql.exec(
						`INSERT INTO asks (id, kind, key, status, prompt, created_at, updated_at, closed_at)
						 VALUES ('old', 'question', 'k', 'closed', '{}', '2026-01-01T00:00:00.000Z',
							'2026-01-02T03:04:05.678Z', '2026-01-02T03:04:05.678Z')`,
					);
					sql.exec("UPDATE asks SET state = 0, sort_at = 0");
					sql.exec(BACKFILL_INBOX_ORDER);

					return sql.exec("SELECT state, sort_at FROM asks WHERE id = 'old'").one();
				}),
			);

			expect(row).toEqual({ state: 1, sort_at: Date.parse("2026-01-02T03:04:05.678Z") });
		}),
	);

	it.live("pages closed asks tied on one millisecond without skipping one", () =>
		Effect.gen(function* () {
			const { stub, space } = freshSpace();
			const ids: Array<string> = [];

			for (const text of ["One?", "Two?", "Three?"]) {
				const ask = yield* space.open(question(text));
				yield* space.reply(ask.id, { outcome: "dismissed" }, OWNER);
				ids.push(ask.id);
			}

			const tied = "2026-03-04T05:06:07.008Z";
			yield* Effect.promise(() =>
				runInDurableObject(stub, (_, state) =>
					state.storage.sql.exec(
						"UPDATE asks SET closed_at = ?, sort_at = ?",
						tied,
						Date.parse(tied),
					),
				),
			);
			const first = yield* space.page("recent", null, 2);
			expect(first.more).toBe(true);
			const second = yield* space.page("recent", askPosition(first.items[1]!, "recent"), 2);
			expect(second.more).toBe(false);
			expect([...first.items, ...second.items].map((ask) => ask.id).toSorted()).toEqual(
				ids.toSorted(),
			);
		}),
	);

	it.live("pages open asks newest created first, apart from the closed", () =>
		Effect.gen(function* () {
			const { space } = freshSpace();
			const open: Array<string> = [];

			for (const text of ["One?", "Two?", "Three?"]) {
				open.unshift((yield* space.open(question(text))).id);
				yield* Effect.sleep("5 millis");
			}

			const closing = yield* space.open(question("Closing?"));
			yield* space.reply(closing.id, { outcome: "dismissed" }, OWNER);
			const first = yield* space.page("open", null, 2);
			expect(first.items.map((ask) => ask.id)).toEqual(open.slice(0, 2));
			expect(first.more).toBe(true);
			const second = yield* space.page("open", askPosition(first.items[1]!, "open"), 2);
			expect(second.items.map((ask) => ask.id)).toEqual(open.slice(2));
			expect(second.more).toBe(false);
		}),
	);
});

describe("the inbox's first page", () => {
	it("starts an inbox from fifty open and fifty closed asks, and says where each carries on", async () => {
		const callerIn = callerFor("pages", crypto.randomUUID());
		const stub = personStub(callerIn.space, callerIn.actor.id);
		// Sixty of each, then read as an inbox does.
		await runInDurableObject(stub, (_, state) => {
			state.storage.transactionSync(() => {
				for (let index = 0; index < 120; index += 1) {
					const closed = index < 60;
					const openedAt = new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString();
					state.storage.sql.exec(
						`INSERT INTO asks (id, kind, key, status, prompt, raised_by, audience, created_at,
							updated_at, closed_at, revision, state, sort_at)
						 VALUES (?, 'question', ?, ?, ?, ?, ?, ?, ?, ?, 4, ?, ?)`,
						`ask-${String(index).padStart(3, "0")}`,
						`key-${index}`,
						closed ? "closed" : "awaiting_human",
						JSON.stringify({
							questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }],
						}),
						JSON.stringify(callerIn.actor),
						JSON.stringify(UNSHARED),
						openedAt,
						openedAt,
						closed ? openedAt : null,
						closed ? 1 : 0,
						Date.parse(openedAt),
					);
				}
			});
		});
		const snapshot = ok(await core().Snapshots_read(callerIn, {}));
		expect(snapshot.body.open).toHaveLength(50);
		expect(snapshot.body.recent).toHaveLength(50);
		expect(snapshot.body.nextOpen).toBeDefined();
		expect(snapshot.body.nextRecent).toBeDefined();

		const rest = await core().Asks_list(callerIn, {
			open: true,
			before: snapshot.body.nextOpen ?? "",
		});

		expect(rest.status).toBe(200);

		if (rest.status !== 200) {
			return;
		}

		expect(rest.body.items).toHaveLength(10);
		expect(rest.body.nextBefore).toBeUndefined();

		const closed = await core().Asks_list(callerIn, {
			before: snapshot.body.nextRecent ?? "",
		});

		expect(closed.status === 200 && closed.body.items).toHaveLength(10);
	});

	it("refuses a cursor it didn't write", async () => {
		const refused = await core().Asks_list(callerFor("pages"), { before: "yesterday" });
		expect(refused).toEqual({
			status: 422,
			body: { code: "asks.cursor_invalid", message: expect.any(String) },
		});
	});
});

describe("what a page reads", () => {
	it("reads one row past the page whatever the store holds", async () => {
		const { stub, space } = await freshMetered();
		await populate(stub, { open: 0, closed: 1000 });

		const { lines } = await rowsDuring(stub, () =>
			Effect.runPromise(space.page("recent", null, 50)),
		);

		const scan = lines.filter((line) => /FROM asks/.test(line.sql));
		expect(scan.length).toBeGreaterThan(0);
		expect(scan.reduce((n, line) => n + line.rowsRead, 0)).toBeLessThanOrEqual(51);
	});

	it("reads the same of a store ten times the size", async () => {
		const { stub, space } = await freshMetered();
		await populate(stub, { open: 1000, closed: 5000 });
		const open = await rowsDuring(stub, () => Effect.runPromise(space.page("open", null, 50)));

		const more = await rowsDuring(stub, () =>
			Effect.runPromise(space.page("recent", { at: Date.now(), id: "" }, 50)),
		);

		for (const { lines } of [open, more]) {
			const scan = lines.filter((line) => /FROM asks/.test(line.sql));
			expect(scan.length).toBeGreaterThan(0);
			expect(scan.reduce((n, line) => n + line.rowsRead, 0)).toBeLessThanOrEqual(51);
		}
	});

	it("reads one row past the page for a reader, whatever the store holds", async () => {
		const { stub, space } = await freshMetered();
		await populate(stub, { open: 1000, closed: 5000 });

		for (const list of ["open", "recent"] as const) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const { lines } = await rowsDuring(stub, () =>
				Effect.runPromise(space.page(list, null, 50, OWNER.id)),
			);

			const scan = lines.filter((line) => /FROM asks/.test(line.sql));
			expect(
				scan.reduce((n, line) => n + line.rowsRead, 0),
				list,
			).toBeLessThanOrEqual(51);
		}
	});

	it("reads at most four pages' rows for a reader who archived a thousand asks newer than the page, and stops short there", async () => {
		const { stub, space } = await freshMetered();
		await populate(stub, { open: 0, closed: 1100 });
		await runInDurableObject(stub, (object: MeteredPerson) => {
			object.meter.exec(
				`INSERT INTO marks (person, ask_id, archived_at)
				 SELECT ?, id, ? FROM asks WHERE state = 1 ORDER BY sort_at DESC LIMIT 1000`,
				OWNER.id,
				new Date().toISOString(),
			);
		});

		const { lines } = await rowsDuring(stub, () =>
			Effect.runPromise(space.page("recent", null, 50, OWNER.id)),
		);

		// Each of four pages of rows examined is read once, with the mark that leaves each row out,
		// and the row it carries on from once more.
		const scan = lines.filter((line) => /FROM asks/.test(line.sql));
		expect(scan.reduce((n, line) => n + line.rowsRead, 0)).toBeLessThanOrEqual(4 * (2 * 51 + 1));
		const first = await Effect.runPromise(space.page("recent", null, 50, OWNER.id));
		expect(first.items).toEqual([]);
		expect(first.more).toBe(true);
		// It carries on from the last row it examined, and the reader's list is all there in the end.
		const shown: Array<string> = [];
		let page = first;

		for (let pages = 0; page.more && pages < 10; pages += 1) {
			const from = page.stoppedAt ?? askPosition(page.items.at(-1)!, "recent");
			// oxlint-disable-next-line no-await-in-loop -- each page is read from where the page before it ended
			page = await Effect.runPromise(space.page("recent", from, 50, OWNER.id));
			shown.push(...page.items.map((ask) => ask.id));
		}

		expect(page.more).toBe(false);
		expect(new Set(shown).size).toBe(100);
	});
});

/**
 * A workspace's own store, its SQL metered, in a workspace of its own, as `reader` reads it: the
 * store that lists the asks shared with them, from a pointer per principal.
 */
const freshShared = () => {
	const space = crypto.randomUUID();
	const stub = exports.MeteredSpace.getByName(space);

	const as = (reader: Me) =>
		spaceClient(() => stub, { revision: REVISION, reader, store: { space } });

	return { space, stub, as };
};

/** `count` asks a minute apart, open, as pointers name them. */
const openAsks = (count: number) => {
	const base = Date.now() - (count + 1) * 60_000;

	return Array.from({ length: count }, (_, index) => ({
		id: crypto.randomUUID(),
		createdAt: new Date(base + index * 60_000).toISOString(),
		closedAt: null,
	}));
};

describe("what the workspace's page reads", () => {
	const BO: Me = { id: "bo", groups: [] };

	it("reads about one row past the page for each principal", async () => {
		const { stub, as } = freshShared();
		const group = await Effect.runPromise(as(BO).createGroup("g1"));
		await Effect.runPromise(as(BO).setMembers(group.id, ["bo"]));
		await pointTo(stub, "ada", "w", openAsks(1000));
		await pointTo(stub, "ada", `g:${group.id}`, openAsks(1000));

		const { lines } = await rowsDuring(stub, () =>
			Effect.runPromise(as(BO).page("open", null, 50, BO.id)),
		);

		// One scan of `shared` for each of bo's principals: the workspace, g1 and his own `u:bo`, which
		// holds only what others shared with him by name, none here, and whose scan reads one row to find
		// that out.
		const scans = lines.filter((line) => /FROM shared\s/.test(line.sql));

		const principals = scans.flatMap((line) =>
			line.bindings.filter(
				(bound): bound is string =>
					bound === "w" || (Predicate.isString(bound) && /^[gu]:/.test(bound)),
			),
		);

		expect(principals.toSorted()).toEqual([`g:${group.id}`, "u:bo", "w"].toSorted());
		expect(scans.reduce((n, line) => n + line.rowsRead, 0)).toBeLessThanOrEqual(2 * 51 + 1);
	});

	it("reads at most four pages' rows a principal for a sharee who archived a thousand shared asks, and stops short there", async () => {
		const { space, stub, as } = freshShared();
		// Her store knows whose it is, as every store that holds asks does, from a call of her own.
		await Effect.runPromise(personClientFor(space, "ada").page("open", null, 1));

		const written = await populate(personStub(space, "ada"), {
			open: 0,
			closed: 1100,
			audience: { workspace: true, groups: [], canDecide: false },
		});

		await pointTo(stub, "ada", "w", written);
		await runInDurableObject(stub, (object: MeteredSpace) => {
			object.meter.exec(
				`INSERT INTO shared_marks (person, owner, ask_id, archived_at)
				 SELECT ?, owner, ask_id, ? FROM shared
				 WHERE principal = 'w' AND state = 1 ORDER BY at DESC LIMIT 1000`,
				BO.id,
				new Date().toISOString(),
			);
		});

		const { lines } = await rowsDuring(stub, () =>
			Effect.runPromise(as(BO).page("recent", null, 50, BO.id)),
		);

		// Each of four pages of pointers examined is read once, with the mark that leaves each out,
		// and the pointer it carries on from once more: the bound a person's store's page keeps.
		const scans = lines.filter((line) => /FROM shared\s/.test(line.sql));
		expect(scans.length).toBeGreaterThan(0);
		expect(scans.reduce((n, line) => n + line.rowsRead, 0)).toBeLessThanOrEqual(4 * (2 * 51 + 1));
		const first = await Effect.runPromise(as(BO).page("recent", null, 50, BO.id));
		expect(first.items).toEqual([]);
		expect(first.more).toBe(true);
		// It carries on from the last pointer it examined, and bo's list is all there in the end.
		const shown: Array<string> = [];
		let page = first;

		for (let pages = 0; page.more && pages < 10; pages += 1) {
			const from = page.stoppedAt ?? askPosition(page.items.at(-1)!, "recent");
			// oxlint-disable-next-line no-await-in-loop -- each page is read from where the page before it ended
			page = await Effect.runPromise(as(BO).page("recent", from, 50, BO.id));
			shown.push(...page.items.map(askKey));
		}

		expect(page.more).toBe(false);
		expect(shown).toHaveLength(100);
		expect(new Set(shown).size).toBe(100);
	});
});
