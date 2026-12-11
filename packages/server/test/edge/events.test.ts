import type { AskChange } from "@loopbacktools/contract/schema";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { personName } from "../../src/core/space/rpc.ts";
import { api, callTool, json, OWNER, TOKENS } from "./helpers.ts";

/**
 * The ask-events port, as a host wires it: the test deployment exports `Person` as
 * `withPorts(() => recorder).Person`, so the core reaches every person's store through its own
 * exports with the port given, as hosted's will. Each change goes in through the edge, as an agent's
 * MCP call or a person's HTTP call, and comes out of the port with the workspace, the person whose
 * store holds the ask, and whoever made it.
 */

/** A store of the test deployment's, which holds what its port was handed if it has one. */
type Recorded = { readonly recording?: { readonly published: ReadonlyArray<Array<AskChange>> } };

/** The store of `person`'s asks in the test deployment's one workspace. */
const storeOf = (person: string): DurableObjectStub<Rpc.DurableObjectBranded | undefined> =>
	exports.Person.getByName(personName(OWNER.space, person));

/**
 * Hands over everything `person`'s store has written to its outbox, running its alarm until none is
 * left, at most ten times; then every change its port has been handed, in order.
 */
const handedOver = async (person: string): Promise<Array<AskChange>> => {
	const stub = storeOf(person);

	// Every row but the first, the last change handed over, which the outbox keeps.
	const waiting = () =>
		runInDurableObject(
			stub,
			(_object, state) =>
				state.storage.sql
					.exec<{
						n: number;
					}>("SELECT COUNT(*) AS n FROM outbox WHERE seq > (SELECT MIN(seq) FROM outbox)")
					.one().n,
		);

	// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
	for (let run = 0; run < 10 && (await waiting()) > 0; run += 1) {
		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		await runDurableObjectAlarm(stub);
	}

	return runInDurableObject(
		stub,
		// SAFETY: the stub is to a RecordingPerson, whose recording is read where it has one.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the store is read as the recording one it is: telling it apart would take a class check, or one of its own that adds a refusal the test doesn't make today
		(object) => (object as Recorded).recording?.published.flat() ?? [],
	);
};

/** A question an agent asks through MCP, as a task, which names its ask: answers the ask's id. */
const askedThroughMcp = async (question: string) => {
	const answered = await callTool("ask_question", {
		questions: [{ question, options: [{ label: "Yes" }, { label: "No" }] }],
		project: "events",
	});

	expect(answered.result).toMatchObject({ resultType: "task", status: "working" });
	// oxlint-disable-next-line typescript/no-base-to-string -- a task's id is the text the edge writes into its result, read as String reads it; narrowing it to a string first would add a refusal the test doesn't make today
	const askId = String(answered.result?.["taskId"]).split(":")[1];

	if (askId === undefined || askId === "") {
		throw new Error(JSON.stringify(answered));
	}

	return askId;
};

describe("the ask-events port, through the core's entry point", () => {
	it("hands over an agent's MCP question as opened, naming the workspace and the person", async () => {
		const question = `Through the port ${crypto.randomUUID()}?`;
		const askId = await askedThroughMcp(question);
		const changes = await handedOver(OWNER.actor.id);
		expect(changes.filter((change) => change.askId === askId)).toEqual([
			expect.objectContaining({
				type: "opened",
				workspace: OWNER.space,
				person: OWNER.actor.id,
				askId,
				actor: expect.objectContaining({ id: OWNER.actor.id }),
			}),
		]);
	});

	it("hands over a sharee's HTTP reply as theirs, in the owner's record", async () => {
		const askId = await askedThroughMcp(`Shared through the port ${crypto.randomUUID()}?`);

		const shared = await api(
			`/asks/${askId}/audience?owner=${OWNER.actor.id}`,
			json({ workspace: true, groups: [], canDecide: true }, "PUT"),
		);

		expect(shared.status).toBe(200);

		// Ada, in the workspace, answers the owner's ask from her own inbox.
		const replied = await api(`/asks/${askId}/reply?owner=${OWNER.actor.id}`, {
			...json({ outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Yes"] }] }),
			token: TOKENS.ada.inbox,
		});

		expect(replied.status).toBe(200);
		const changes = await handedOver(OWNER.actor.id);

		const theirs = changes.filter(
			(change) => change.askId === askId && (change.type === "replied" || change.type === "closed"),
		);

		expect(theirs).toEqual([
			expect.objectContaining({
				type: "replied",
				workspace: OWNER.space,
				person: OWNER.actor.id,
				actor: expect.objectContaining({ id: "ada" }),
			}),
			expect.objectContaining({
				type: "closed",
				person: OWNER.actor.id,
				actor: expect.objectContaining({ id: "ada" }),
			}),
		]);
	});
});
