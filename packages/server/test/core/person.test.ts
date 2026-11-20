import { type QuestionInput, type Reply, UNSHARED } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { describe, expect, it } from "@effect/vitest";
import { runInDurableObject } from "cloudflare:test";
import { Effect, Exit } from "effect";
import { open, reply } from "../../src/core/space/operations.ts";
import { personClient } from "../../src/core/space/rpc.ts";
import type { Caller } from "../../src/rpc.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import {
	inStore,
	insertOldAsk,
	insertOldAsks,
	personClientFor,
	personStub,
	spaceClientFor,
	workspaceStub,
} from "./stores.ts";
import { issuedUpload, ok } from "./answered.ts";

/**
 * Each person's asks live in a store of their own, which the core reaches by the caller, and the
 * workspace's store keeps the asks from before. Through the core's binding, as an edge reaches it,
 * with two people, ada and bo, in one fresh workspace per test.
 */

const people = () => {
	const space = crypto.randomUUID();
	return { space, ada: callerFor("ada", space), bo: callerFor("bo", space) };
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const question = (text: string): QuestionInput => ({
	questions: [{ question: text, options: [{ label: "Yes" }, { label: "No" }] }],
	project: "person-test",
});

/** An agent of `caller`'s asks, and is left to follow it as a task. */
const ask = async (caller: Caller, text: string) => {
	const outcome = await core().askQuestion(caller, question(text));
	if (outcome.outcome !== "started") throw new Error(outcome.outcome);
	return outcome;
};

const bytes = (...values: number[]): ReadableStream<Uint8Array> =>
	new ReadableStream({
		type: "bytes",
		start(controller) {
			controller.enqueue(new Uint8Array(values));
			controller.close();
		},
	});

describe("a person's store", () => {
	it("keeps an agent's ask in its person's store", async () => {
		const { space, ada } = people();
		const { askId } = await ask(ada, "Mine?");
		const mine = await Effect.runPromise(personClientFor(space, "ada").get(askId));
		expect(mine.id).toBe(askId);
		const workspace = await Effect.runPromiseExit(spaceClientFor(space).get(askId));
		expect(Exit.isFailure(workspace) && JSON.stringify(workspace.cause)).toContain("AskNotFound");
	});

	it("names an ask's owner and audience, and an old ask neither", async () => {
		const { space, ada } = people();
		const { askId } = await ask(ada, "Whose?");
		const read = await core().Asks_read(ada, { id: askId, owner: "ada" });
		expect(read.status).toBe(200);
		expect(read.body).toMatchObject({ id: askId, owner: "ada", audience: UNSHARED });
		const old = await insertOldAsk(space);
		const before = await core().Asks_read(ada, { id: old });
		expect(before.status).toBe(200);
		expect(before.body).not.toHaveProperty("owner");
		expect(before.body).not.toHaveProperty("audience");
	});

	it("lists a person's own asks and the workspace's old asks, and no one else's", async () => {
		const { space, ada, bo } = people();
		const old = [
			await insertOldAsk(space, { createdAt: new Date(Date.now() - 60_000).toISOString() }),
		];
		const own: string[] = [];
		for (const text of ["One?", "Two?", "Three?"]) {
			own.push((await ask(ada, text)).askId);
			await pause(5);
			if (old.length === 1) old.push(await insertOldAsk(space));
			await pause(5);
		}
		const theirs = [(await ask(bo, "Bo's one?")).askId, (await ask(bo, "Bo's two?")).askId];
		const snapshot = ok(await core().Snapshots_read(ada, {}));
		const open = snapshot.body.open;
		expect(open.map((item) => item.id).toSorted()).toEqual([...own, ...old].toSorted());
		for (const id of theirs) expect(open.map((item) => item.id)).not.toContain(id);
		const newestFirst = open.toSorted((a, b) =>
			a.createdAt === b.createdAt ? (a.id < b.id ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1,
		);
		expect(open.map((item) => item.id)).toEqual(newestFirst.map((item) => item.id));
		// The old asks fall between ada's, so the two stores' pages were merged, not laid end to end.
		expect(open.map((item) => item.id).indexOf(old[1] ?? "")).toBe(2);
	});

	it("merges the two stores' pages without skipping or repeating a tie", async () => {
		const { space, ada } = people();
		const tied = "2026-03-04T05:06:07.008Z";
		const mine = personClientFor(space, "ada");
		const opening = (index: number) =>
			({ actor: { id: "ada" }, kind: "question", input: question(`Tied ${index}?`) }) as const;
		// Thirty of Ada's asks, opened and dismissed: the first through her store's client, as the core
		// calls it, so the store learns whose it is, and the others by the store's own operations inside
		// it, in one call (`inStore`), as each call into a store waits its turn in a loaded full run.
		const opened = await Effect.runPromise(mine.open(opening(0)));
		await Effect.runPromise(mine.reply(opened.id, { outcome: "dismissed" }, { id: "ada" }));
		const ids = [
			opened.id,
			...(await inStore(
				personStub(space, "ada"),
				"ada",
				Effect.forEach(
					Array.from({ length: 29 }, (_, index) => index + 1),
					(index) =>
						open(opening(index)).pipe(
							Effect.tap((ask) => reply(ask.id, { outcome: "dismissed" }, { id: "ada" })),
							Effect.map((ask) => ask.id),
						),
				),
			)),
		];
		await runInDurableObject(personStub(space, "ada"), (_object, state) => {
			state.storage.sql.exec("UPDATE asks SET closed_at = ?, sort_at = ?", tied, Date.parse(tied));
		});
		// And thirty of the workspace's, all closed at that moment too.
		ids.push(
			...(await insertOldAsks(
				space,
				Array.from({ length: 30 }, () => ({ createdAt: tied, closedAt: tied })),
			)),
		);
		const first = await core().Asks_list(ada, { limit: 50 });
		if (first.status !== 200) throw new Error(String(first.status));
		expect(first.body.items).toHaveLength(50);
		expect(first.body.nextBefore).toBeDefined();
		const rest = await core().Asks_list(ada, { limit: 50, before: first.body.nextBefore ?? "" });
		if (rest.status !== 200) throw new Error(String(rest.status));
		expect(rest.body.nextBefore).toBeUndefined();
		const seen = [...first.body.items, ...rest.body.items].map((item) => item.id);
		expect(seen).toHaveLength(60);
		expect(seen.toSorted()).toEqual(ids.toSorted());
	});

	it("reads and replies by owner", async () => {
		const { space, ada, bo } = people();
		const { askId } = await ask(ada, "Read me?");
		expect((await core().Asks_read(ada, { id: askId, owner: "ada" })).status).toBe(200);
		expect((await core().Asks_read(bo, { id: askId, owner: "ada" })).status).toBe(404);
		expect((await core().Asks_read(ada, { id: askId })).status).toBe(404);
		const old = await insertOldAsk(space);
		expect((await core().Asks_read(bo, { id: old })).status).toBe(200);
		const answered: Reply = {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Yes"] }],
		};
		expect((await core().Asks_reply(bo, { id: askId, owner: "ada", reply: answered })).status).toBe(
			404,
		);
		expect((await core().Asks_reply(ada, { id: askId, reply: answered })).status).toBe(404);
		const replied = await core().Asks_reply(ada, { id: askId, owner: "ada", reply: answered });
		expect(replied).toMatchObject({ status: 200, body: { status: "closed", owner: "ada" } });
		expect((await core().Asks_reply(bo, { id: old, reply: { outcome: "dismissed" } })).status).toBe(
			200,
		);
	});

	it("uploads into the person's store and serves the file by owner", async () => {
		const { ada, bo } = people();
		const issued = issuedUpload(await core().createUpload(ada, "image/png"));
		expect(issued.spaceId).toMatch(/^p[0-9a-f]{64}$/);
		const stored = await core().Uploads_store(callerFor("anonymous", ""), {
			spaceId: issued.spaceId,
			token: issued.token,
			"Content-Type": "image/png",
			length: 3,
			body: bytes(1, 2, 3),
		});
		expect(stored.status).toBe(201);
		const file = await core().Files_read(ada, { uploadId: issued.uploadId, owner: "ada" });
		expect(file.status).toBe(200);
		if (file.status !== 200) return;
		expect([...new Uint8Array(await new Response(file.body).arrayBuffer())]).toEqual([1, 2, 3]);
		expect((await core().Files_read(ada, { uploadId: issued.uploadId })).status).toBe(404);
		expect((await core().Files_read(bo, { uploadId: issued.uploadId, owner: "ada" })).status).toBe(
			404,
		);
	});

	it("follows a task in the person's store", async () => {
		const { ada, bo } = people();
		const { askId, taskId } = await ask(ada, "Follow me?");
		expect(await core().followTask(ada, taskId)).toMatchObject({ status: "working" });
		const reply: Reply = {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Yes"] }],
		};
		expect((await core().Asks_reply(ada, { id: askId, owner: "ada", reply })).status).toBe(200);
		expect(await core().followTask(ada, taskId)).toMatchObject({ status: "completed", reply });
		expect(await core().followTask(bo, taskId)).toBeNull();
	});

	it("registers a person's store with the workspace's on its first call", async () => {
		const { space, ada } = people();
		expect(await Effect.runPromise(spaceClientFor(space).people())).toEqual([]);
		await ask(ada, "Registered?");
		expect(await Effect.runPromise(spaceClientFor(space).people())).toEqual(["ada"]);
		await ask(ada, "Again?");
		expect(await Effect.runPromise(spaceClientFor(space).people())).toEqual(["ada"]);
	});

	it("refuses a call to a person's store that names another person", async () => {
		const { space } = people();
		await Effect.runPromise(personClientFor(space, "ada").page("open", null, 1));
		const astray = personClient(() => personStub(space, "ada"), {
			revision: REVISION,
			reader: { id: "bo", groups: [] },
			store: { space, person: "bo" },
		});
		const exit = await Effect.runPromiseExit(astray.page("open", null, 1));
		expect(Exit.hasDies(exit)).toBe(true);
		// The workspace store was never told of bo.
		const registered = await runInDurableObject(workspaceStub(space), (_object, state) =>
			state.storage.sql.exec<{ person: string }>("SELECT person FROM people").toArray(),
		);
		expect(registered.map((row) => row.person)).toEqual(["ada"]);
	});
});
