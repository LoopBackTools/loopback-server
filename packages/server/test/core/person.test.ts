import { UNSHARED } from "@loopbacktools/contract";
import type { Audience, QuestionInput, Reply } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { describe, expect, it } from "@effect/vitest";
import { runInDurableObject } from "cloudflare:test";
import { Effect, Exit } from "effect";
import { setAudience } from "../../src/core/space/audience.ts";
import { open, reply } from "../../src/core/space/operations.ts";
import { personClient } from "../../src/core/space/rpc.ts";
import type { Caller } from "../../src/rpc/index.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import {
	drain,
	inStore,
	personClientFor,
	personStub,
	spaceClientFor,
	workspaceStub,
} from "./stores.ts";
import { issuedUpload, ok } from "./answered.ts";

/**
 * Each person's asks live in a store of their own, which the core reaches by the caller. Through
 * the core's binding, as an edge reaches it, with two people, ada and bo, in one fresh workspace
 * per test.
 */

const people = () => {
	const space = crypto.randomUUID();

	return { space, ada: callerFor("ada", space), bo: callerFor("bo", space) };
};

const pause = (ms: number) =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

const question = (text: string): QuestionInput => ({
	questions: [{ question: text, options: [{ label: "Yes" }, { label: "No" }] }],
	project: "person-test",
});

/** An agent of `caller`'s asks, and is left to follow it as a task. */
const ask = async (caller: Caller, text: string) => {
	const outcome = await core().askQuestion(caller, question(text), undefined, undefined, undefined);

	if (outcome.outcome !== "started") {
		throw new Error(outcome.outcome);
	}

	return outcome;
};

/** Who an ask shared with the whole workspace is shared with. */
const WORKSPACE: Audience = { workspace: true, groups: [], canDecide: false };

/** The caller shares their own ask with the whole workspace, which must take it. */
const share = async (caller: Caller, id: string) =>
	ok(await core().Asks_setAudience(caller, { id, owner: caller.actor.id, ...WORKSPACE }));

const bytes = (...values: Array<number>): ReadableStream<Uint8Array> =>
	new ReadableStream({
		type: "bytes",
		start(controller) {
			controller.enqueue(new Uint8Array(values));
			controller.close();
		},
	});

const opening = (person: string, index: number) =>
	({ actor: { id: person }, kind: "question", input: question(`Tied ${index}?`) }) as const;

describe("a person's store", () => {
	it("keeps an agent's ask in its person's store", async () => {
		const { space, ada } = people();
		const { askId } = await ask(ada, "Mine?");
		const mine = await Effect.runPromise(personClientFor(space, "ada").get(askId));
		expect(mine.id).toBe(askId);
	});

	it("names an ask's owner and audience", async () => {
		const { ada } = people();
		const { askId } = await ask(ada, "Whose?");
		const read = await core().Asks_read(ada, { id: askId, owner: "ada" });
		expect(read.status).toBe(200);
		expect(read.body).toMatchObject({ id: askId, owner: "ada", audience: UNSHARED });
	});

	it("lists a person's own asks, and no one else's", async () => {
		const { ada, bo } = people();
		const own: Array<string> = [];

		for (const text of ["One?", "Two?", "Three?"]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			own.push((await ask(ada, text)).askId);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await pause(5);
		}

		const theirs = [(await ask(bo, "Bo's one?")).askId, (await ask(bo, "Bo's two?")).askId];
		const snapshot = ok(await core().Snapshots_read(ada, {}));
		const openAsks = snapshot.body.open;
		expect(openAsks.map((item) => item.id).toSorted()).toEqual(own.toSorted());

		for (const id of theirs) {
			expect(openAsks.map((item) => item.id)).not.toContain(id);
		}

		const newestFirst = openAsks.toSorted((a, b) =>
			a.createdAt === b.createdAt ? (a.id < b.id ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1,
		);

		expect(openAsks.map((item) => item.id)).toEqual(newestFirst.map((item) => item.id));
	});

	it("lists a person's own asks and those shared with them, the two stores' pages merged", async () => {
		const { space, ada, bo } = people();
		const own: Array<string> = [];
		const theirs: Array<string> = [];

		for (const text of ["One?", "Two?", "Three?"]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			own.push((await ask(ada, text)).askId);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await pause(5);

			if (theirs.length < 2) {
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				const { askId } = await ask(bo, `Bo's ${text}`);
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				await share(bo, askId);
				theirs.push(askId);
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				await pause(5);
			}
		}

		await drain(personStub(space, "bo"), "relay");
		const { open: openAsks } = ok(await core().Snapshots_read(ada, {})).body;
		// Bo's fall between hers, so the pages were merged, not laid end to end.
		expect(openAsks.map((item) => item.id)).toEqual([own[2], theirs[1], own[1], theirs[0], own[0]]);
	});

	it("merges the two stores' pages without skipping or repeating a tie", async () => {
		const { space, ada } = people();
		const tied = "2026-03-04T05:06:07.008Z";

		/**
		 * Thirty asks of `person`'s, closed, each shared with everyone when `shared`: the first through
		 * their store's client, as the core calls it, so the store learns whose it is, and the others
		 * by the store's own operations inside it, in one call (`inStore`).
		 */
		const closedOf = async (person: string, shared: boolean) => {
			const client = personClientFor(space, person);
			const actor = { id: person };
			const first = await Effect.runPromise(client.open(opening(person, 0)));

			if (shared) {
				await Effect.runPromise(client.setAudience(first.id, WORKSPACE, actor, true));
			}

			await Effect.runPromise(client.reply(first.id, { outcome: "dismissed" }, actor));

			const rest = await inStore(
				personStub(space, person),
				person,
				Effect.forEach(
					Array.from({ length: 29 }, (_, index) => index + 1),
					(index) =>
						open(opening(person, index)).pipe(
							Effect.tap((made) =>
								shared ? setAudience(made.id, WORKSPACE, actor, true) : Effect.void,
							),
							Effect.tap((made) => reply(made.id, { outcome: "dismissed" }, actor)),
							Effect.map((made) => made.id),
						),
				),
			);

			return [first.id, ...rest];
		};

		const ids = [...(await closedOf("ada", false)), ...(await closedOf("bo", true))];
		await drain(personStub(space, "bo"), "relay");

		// All sixty closed at one moment: in each store, and in the workspace's pointers to Bo's.
		for (const person of ["ada", "bo"]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await runInDurableObject(personStub(space, person), (_object, state) => {
				state.storage.sql.exec(
					"UPDATE asks SET closed_at = ?, sort_at = ?",
					tied,
					Date.parse(tied),
				);
			});
		}

		await runInDurableObject(workspaceStub(space), (_object, state) => {
			state.storage.sql.exec("UPDATE shared SET at = ? WHERE state = 1", Date.parse(tied));
		});
		const first = ok(await core().Asks_list(ada, { limit: 50 })).body;
		expect(first.items).toHaveLength(50);
		expect(first.nextBefore).toBeDefined();

		const rest = ok(
			await core().Asks_list(ada, { limit: 50, before: first.nextBefore ?? "" }),
		).body;

		expect(rest.nextBefore).toBeUndefined();
		const seen = [...first.items, ...rest.items].map((item) => item.id);
		expect(seen).toHaveLength(60);
		expect(seen.toSorted()).toEqual(ids.toSorted());
		expect([...first.items, ...rest.items].filter((item) => item.owner === "bo")).toHaveLength(30);
	});

	it("reads and replies by owner", async () => {
		const { ada, bo } = people();
		const { askId } = await ask(ada, "Read me?");
		expect((await core().Asks_read(ada, { id: askId, owner: "ada" })).status).toBe(200);
		expect((await core().Asks_read(bo, { id: askId, owner: "ada" })).status).toBe(404);
		expect((await core().Asks_read(ada, { id: askId, owner: "bo" })).status).toBe(404);

		const answered: Reply = {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Yes"] }],
		};

		expect((await core().Asks_reply(bo, { id: askId, owner: "ada", reply: answered })).status).toBe(
			404,
		);
		expect((await core().Asks_reply(ada, { id: askId, owner: "bo", reply: answered })).status).toBe(
			404,
		);
		const replied = await core().Asks_reply(ada, { id: askId, owner: "ada", reply: answered });
		expect(replied).toMatchObject({ status: 200, body: { status: "closed", owner: "ada" } });
	});

	it("uploads into the person's store and serves the file by owner", async () => {
		const { ada, bo } = people();
		const issued = issuedUpload(await core().createUpload(ada, "image/png"));
		expect(issued.storeRef).toMatch(/^p[0-9a-f]{64}$/);

		const stored = await core().Uploads_store(callerFor("anonymous", ""), {
			storeRef: issued.storeRef,
			token: issued.token,
			"Content-Type": "image/png",
			length: 3,
			body: bytes(1, 2, 3),
		});

		expect(stored.status).toBe(201);
		const file = await core().Files_read(ada, { uploadId: issued.uploadId, owner: "ada" });
		expect(file.status).toBe(200);

		if (file.status !== 200) {
			return;
		}

		expect([...new Uint8Array(await new Response(file.body).arrayBuffer())]).toEqual([1, 2, 3]);
		expect((await core().Files_read(ada, { uploadId: issued.uploadId, owner: "bo" })).status).toBe(
			404,
		);
		expect((await core().Files_read(bo, { uploadId: issued.uploadId, owner: "ada" })).status).toBe(
			404,
		);
	});

	it("follows a task in the person's store", async () => {
		const { ada, bo } = people();
		const { askId, taskId } = await ask(ada, "Follow me?");
		expect(await core().followTask(ada, taskId)).toMatchObject({ status: "working" });

		const given: Reply = {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Yes"] }],
		};

		expect((await core().Asks_reply(ada, { id: askId, owner: "ada", reply: given })).status).toBe(
			200,
		);
		expect(await core().followTask(ada, taskId)).toMatchObject({
			status: "completed",
			reply: given,
		});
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
