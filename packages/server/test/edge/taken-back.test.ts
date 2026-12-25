import { REVISION } from "@loopbacktools/contract/schema";
import { runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { personName } from "../../src/core/space/rpc.ts";
import { api, callTool, json, question, refusedIn, reply, rpc, textOf, TOKENS } from "./helpers.ts";

/**
 * What a server taken back to an earlier release says of a thread that holds something of the later
 * one. Its store keeps the thread as it is and can't read it, so no list shows it; but one asked for
 * by its id is there, and is never said not to be: its person, and their agents, are told that it
 * can't be shown now. An agent told there is no such ask would ask its person the same thing again.
 */

const ownersStore = () => exports.Person.getByName(personName("default", "owner"));

/** Has the owner's store hold a thread as a later release wrote it. */
const writtenLater = (id: string) =>
	runInDurableObject(ownersStore(), (_object, state) => {
		state.storage.sql.exec("UPDATE asks SET revision = ? WHERE id = ?", REVISION + 1, id);
	});

/** Everything the owner's store holds of a thread. */
const kept = (id: string) =>
	runInDurableObject(ownersStore(), (_object, state) => [
		...state.storage.sql.exec("SELECT * FROM asks WHERE id = ?", id).toArray(),
		...state.storage.sql.exec("SELECT * FROM entries WHERE ask_id = ?", id).toArray(),
	]);

const NOT_NOW = expect.stringContaining("can't be shown right now");

const PASSED_OVER =
	"At least one more that may match can't be shown right now: it holds something from a later release of Loopback than the one answering. It is kept, and shown again once that release is back.";

/** What an agent's search is told. */
const searched = async (args: { query?: string; project?: string; open?: boolean }) =>
	textOf((await callTool("search_asks", args)).result ?? {});

/** One look at the task that follows a question, as its agent waits for it. */
const follow = (askId: string) => rpc("tasks/get", { taskId: `ask_question:${askId}:0` });

describe("a thread from a later release, on a server taken back", () => {
	it("is refused to its person as one that can't be shown now, on every route, and left as it is", async () => {
		const id = await question("Written by a later release?");
		await writtenLater(id);
		const before = await kept(id);
		const at = `/asks/${id}`;

		const answers = await Promise.all([
			api(`${at}?owner=owner`),
			reply(id, { outcome: "dismissed" }),
			api(
				`${at}/snooze?owner=owner`,
				json({ until: new Date(Date.now() + 3_600_000).toISOString() }),
			),
			api(`${at}/snooze?owner=owner`, { method: "DELETE" }),
			api(`${at}/archive?owner=owner`, { method: "POST" }),
			api(`${at}/archive?owner=owner`, { method: "DELETE" }),
			api(
				`${at}/audience?owner=owner`,
				json({ workspace: true, groups: [], canDecide: false }, "PUT"),
			),
			api(`${at}/room?owner=owner`, { method: "POST" }),
		]);

		for (const answer of answers) {
			expect(answer.status).toBe(404);
			// oxlint-disable-next-line no-await-in-loop -- one answer after the other, so a failure names its own
			expect(await answer.json()).toEqual({ code: "ask.unavailable", message: NOT_NOW });
		}

		expect(await kept(id)).toEqual(before);

		// One that was never there still isn't.
		const none = await api("/asks/nothing-here?owner=owner");
		expect(none.status).toBe(404);
		expect(await none.json()).toMatchObject({ code: "not_found" });
	});

	it("is no thread to anyone else, though it is shared with them", async () => {
		const id = await question("Shared before a later release wrote on it?");

		const shared = await api(
			`/asks/${id}/audience?owner=owner`,
			json({ workspace: true, groups: [], canDecide: false }, "PUT"),
		);

		expect(shared.status).toBe(200);
		const asAda = () => api(`/asks/${id}?owner=owner`, { token: TOKENS.ada.inbox });
		await expect.poll(async () => (await asAda()).status, { timeout: 10_000 }).toBe(200);
		await writtenLater(id);
		const answer = await asAda();
		expect(answer.status).toBe(404);
		expect(await answer.json()).toMatchObject({ code: "not_found" });
	});

	it("is refused to an agent the same, with its next move, whatever it does with it", async () => {
		const id = await question("Asked by an agent, of a later release?");
		await writtenLater(id);

		const answers = await Promise.all([
			callTool("read_ask", { askId: id }),
			callTool("update_ask", { askId: id, message: "And?" }),
			callTool("close_ask", { askId: id, reason: "Done." }),
		]);

		for (const { result } of answers) {
			expect(refusedIn(result)).toMatchObject({
				code: "ask.unavailable",
				message: NOT_NOW,
				next: "Carry on without it for now, and make the same call again later.",
			});
		}

		const none = await callTool("read_ask", { askId: "nothing-here" });
		expect(refusedIn(none.result)).toMatchObject({ code: "not_found" });
	});

	it("goes on being waited for by the task that follows it", async () => {
		const id = await question("Followed by a task?");
		await writtenLater(id);
		const { error, result } = await follow(id);
		expect(error).toBeUndefined();
		expect(result).toMatchObject({ status: "working", statusMessage: NOT_NOW });
		expect((await follow("nothing-here")).error).toBeDefined();
	});

	it("is told of by a search that passes over it, and by no other", async () => {
		const word = `walrus${crypto.randomUUID().slice(0, 8)}`;
		const shown = await question(`Where is the ${word}?`);
		const later = await question(`Is the ${word} back?`);
		await writtenLater(later);

		const found = await searched({ query: word });
		expect(found).toContain(shown);
		expect(found).not.toContain(later);
		expect(found.split("\n").at(-1)).toBe(PASSED_OVER);
		expect(await searched({ query: word, open: true })).toContain(PASSED_OVER);
		expect(await searched({ project: "edge-test" })).toContain(PASSED_OVER);

		// It is open, in this project, and holds this word alone.
		expect(await searched({ query: word, open: false })).toBe("No asks match.");
		expect(await searched({ query: word, project: "another" })).toBe("No asks match.");
		expect(await searched({ query: `${word}x` })).toBe("No asks match.");
	});

	it("is what a search says of it when nothing else matches", async () => {
		const word = `narwhal${crypto.randomUUID().slice(0, 8)}`;
		await writtenLater(await question(`Is the ${word} back?`));
		expect(await searched({ query: word })).toBe(`No asks match.\n${PASSED_OVER}`);
	});
});
