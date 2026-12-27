import type {
	Audience,
	Block,
	Me,
	QuestionInput,
	Reply,
	ReviewInput,
	UploadType,
} from "@loopbacktools/contract";
import { runInDurableObject } from "cloudflare:test";
import { Cause, Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";
import type { PersonClient } from "../../src/core/space/rpc.ts";
import { personOperations } from "../../src/core/space/tables.ts";
import { personClientFor, personStub } from "./stores.ts";

/**
 * Every read of an ask names who reads it, and a store shows it only to someone who may see it:
 * its owner, or someone its audience names. Each reply is held to what its replier may do, an
 * upload is read only by someone who may see an ask that shows it, and a person's store serves
 * everything else to its own person alone. Each store is called as the core and the workspace's
 * store call it: ada's, holding her agents' asks, read by ada and by bo and cy in her workspace.
 * An ask is shared by setting its audience in SQL, which leaves the relay out: each store is called
 * directly.
 */

const ADA: Me = { id: "ada", groups: [] };
const BO: Me = { id: "bo", groups: [] };

/** Shared with the whole workspace, to see; with `canDecide`, as one kept while sharees could still answer. */
const workspace = (canDecide = false): Audience => ({ workspace: true, groups: [], canDecide });

/** Shared with no one. */
const unshared: Audience = { workspace: false, groups: [], canDecide: false };

/** ada's store in a workspace of its own, as `reader` reads it, and how to share one of its asks. */
const fresh = () => {
	const space = crypto.randomUUID();

	return {
		space,
		as: (reader: Me): PersonClient => personClientFor(space, ADA.id, reader),
		share: (askId: string, audience: Audience) =>
			runInDurableObject(personStub(space, ADA.id), (_object, state) => {
				state.storage.sql.exec(
					"UPDATE asks SET audience = ? WHERE id = ?",
					JSON.stringify(audience),
					askId,
				);
			}),
		uploadsShown: () =>
			runInDurableObject(personStub(space, ADA.id), (_object, state) =>
				state.storage.sql
					.exec<{ uploadId: string; askId: string }>(
						"SELECT upload_id AS uploadId, ask_id AS askId FROM ask_uploads ORDER BY upload_id",
					)
					.toArray(),
			),
		/** A person's marks on an ask in ada's store, set in SQL. */
		mark: (person: string, askId: string, marks: { snoozedUntil?: string; archivedAt?: string }) =>
			runInDurableObject(personStub(space, ADA.id), (_object, state) => {
				state.storage.sql.exec(
					"INSERT INTO marks (person, ask_id, snoozed_until, archived_at) VALUES (?, ?, ?, ?)",
					person,
					askId,
					marks.snoozedUntil ?? null,
					marks.archivedAt ?? null,
				);
			}),
		/** What a reply or a mark writes in ada's store: each ask's row, its turns, and every mark. */
		written: () =>
			runInDurableObject(personStub(space, ADA.id), (_object, state) => ({
				asks: state.storage.sql
					.exec("SELECT id, status, updated_at AS updatedAt FROM asks ORDER BY id")
					.toArray(),
				entries: state.storage.sql
					.exec("SELECT ask_id AS askId, seq FROM entries ORDER BY ask_id, seq")
					.toArray(),
				marks: state.storage.sql
					.exec(
						`SELECT person, ask_id AS askId, snoozed_until AS snoozedUntil, archived_at AS archivedAt
						FROM marks ORDER BY person, ask_id`,
					)
					.toArray(),
			})),
	};
};

const run = Effect.runPromise;
const exitOf = Effect.runPromiseExit;

/** The tag of the error a call failed with, and its action when it was refused one. */
const failureOf = <A, E extends { readonly _tag: string; readonly action?: string }>(
	exit: Exit.Exit<A, E>,
): string => {
	if (Exit.isSuccess(exit)) {
		return "succeeded";
	}

	const [reason] = exit.cause.reasons;

	if (reason?._tag !== "Fail") {
		return "died";
	}

	const { error } = reason;

	return error.action === undefined ? error._tag : `${error._tag} ${error.action}`;
};

/** What a call died of, by each defect's message; none for a call that didn't die. */
const deathsOf = <A, E>(exit: Exit.Exit<A, E>): Array<string> =>
	Exit.isSuccess(exit)
		? []
		: exit.cause.reasons.flatMap((reason) =>
				Cause.isDieReason(reason) ? [String(reason.defect)] : [],
			);

const question = (text: string, image?: string): QuestionInput => ({
	questions: [
		{
			question: text,
			options:
				image === undefined
					? [{ label: "Yes" }, { label: "No" }]
					: [{ label: "This", image }, { label: "No" }],
		},
	],
	project: "reader",
});

const review = (title: string, content: Array<Block>): ReviewInput => ({
	title,
	content,
	project: "reader",
});

const answered: Reply = {
	outcome: "answered",
	version: 1,
	answers: [{ question: "1", selected: ["Yes"] }],
};

const askBack = (text: string): Reply => ({ outcome: "follow_up", question: text });
const dismissed: Reply = { outcome: "dismissed" };

/** ada's agent opens an ask in her store. */
const opens = async (
	ada: PersonClient,
	request:
		| { readonly kind: "question"; readonly input: QuestionInput }
		| { readonly kind: "review"; readonly input: ReviewInput }
		| { readonly kind: "action"; readonly input: { title: string; project: string } }
		| {
				readonly kind: "update";
				readonly input: { title: string; content?: Array<Block>; project: string };
		  },
) => (await run(ada.open({ ...request, actor: { id: ADA.id } }))).id;

/** An upload of `type`, stored in ada's store, as the upload URL stores one. */
const stored = async (ada: PersonClient, type: UploadType) => {
	const ticket = await run(ada.createUpload(type));
	await run(ada.claimUpload(ticket.token, type));
	await run(ada.completeUpload(ticket.uploadId, 3));

	return ticket.uploadId;
};

/** Whether `reader` is served the upload: its type, or `UploadNotFound`. */
const fileFor = async (store: ReturnType<typeof fresh>, reader: Me, uploadId: string) =>
	failureOf(await exitOf(store.as(reader).findUpload(uploadId)));

const inAnHour = () => new Date(Date.now() + 60 * 60_000).toISOString();

/** Calls on a store, by name, each called to see how it ends. */
interface Calls {
	readonly [name: string]: Effect.Effect<unknown, unknown>;
}

describe("reading an ask", () => {
	it("doesn't show an ask to someone it isn't shared with", async () => {
		const store = fresh();
		const askId = await opens(store.as(ADA), { kind: "question", input: question("Mine?") });
		expect(failureOf(await exitOf(store.as(BO).get(askId)))).toBe("AskNotFound");
		await store.share(askId, workspace());
		const read = await run(store.as(BO).get(askId));
		expect(read).toMatchObject({ id: askId, owner: "ada", audience: workspace() });
	});

	it("holds the marks a call reads to its reader", async () => {
		const store = fresh();
		const ada = store.as(ADA);
		const askId = await opens(ada, { kind: "question", input: question("Later?") });
		const until = inAnHour();
		await run(ada.snooze(askId, ADA.id, until));
		expect(await run(ada.get(askId, ADA.id))).toMatchObject({ id: askId, snoozedUntil: until });

		const reads: Calls = {
			get: ada.get(askId, BO.id),
			page: ada.page("open", null, 10, BO.id),
			search: ada.search({ limit: 10 }, BO.id),
		};

		for (const [name, read] of Object.entries(reads)) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(deathsOf(await exitOf(read)), name).toEqual([
				expect.stringContaining('A call read as "ada" asked for the marks of "bo".'),
			]);
		}
	});

	it("holds who a reply is by, and whose marks a call writes, to its reader, writing nothing otherwise", async () => {
		const store = fresh();
		const ada = store.as(ADA);
		const open = await opens(ada, { kind: "question", input: question("Open?") });
		const snoozed = await opens(ada, { kind: "question", input: question("Snoozed?") });
		const archived = await opens(ada, { kind: "question", input: question("Archived?") });
		const kept = await opens(ada, { kind: "question", input: question("Kept?") });

		for (const id of [archived, kept]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await run(ada.reply(id, dismissed, { id: ADA.id }));
		}

		// bo's own marks, which a call naming bo would change: a snooze to wake, an archive to undo.
		await store.mark(BO.id, snoozed, { snoozedUntil: inAnHour() });
		await store.mark(BO.id, archived, { archivedAt: new Date().toISOString() });
		const before = await store.written();

		// Called as ada, each naming bo, as each would write for bo.
		const calls: Calls = {
			reply: ada.reply(open, answered, { id: BO.id }),
			snooze: ada.snooze(open, BO.id, inAnHour()),
			wake: ada.wake(snoozed, BO.id),
			archive: ada.archive(kept, BO.id),
			unarchive: ada.unarchive(archived, BO.id),
		};

		for (const [name, call] of Object.entries(calls)) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(deathsOf(await exitOf(call)), name).toEqual([
				expect.stringContaining('A call read as "ada" asked for the marks of "bo".'),
			]);
		}

		expect(await store.written()).toEqual(before);
	});
});

describe("replying to an ask", () => {
	it("refuses someone it's shared with a question back, an answer and a dismissal, whoever's turn it is", async () => {
		const store = fresh();
		const ada = store.as(ADA);
		const askId = await opens(ada, { kind: "question", input: question("Ship it?") });
		await store.share(askId, workspace());
		const bo = store.as(BO);

		const refusals = async () => [
			failureOf(await exitOf(bo.reply(askId, askBack("Which branch?"), { id: BO.id }))),
			failureOf(await exitOf(bo.reply(askId, answered, { id: BO.id }))),
			failureOf(await exitOf(bo.reply(askId, dismissed, { id: BO.id }))),
		];

		const denied = ["AskDenied askBack", "AskDenied decide", "AskDenied dismiss"];
		expect(await refusals()).toEqual(denied);
		expect((await run(ada.get(askId))).thread).toHaveLength(0);
		const asked = await run(ada.reply(askId, askBack("Which branch?"), { id: ADA.id }));
		expect(asked).toMatchObject({ id: askId, status: "awaiting_agent" });
		// On the agent's turn, refused for what bo may not do, not for whose turn it is.
		expect(await refusals()).toEqual(denied);
		// Refused before anything was written: the one turn is ada's ask back.
		expect((await run(ada.get(askId))).thread).toHaveLength(1);
	});

	it("holds revision 4's final answers to the asker, however the ask was kept: done, can't do and read", async () => {
		const store = fresh();
		const ada = store.as(ADA);

		const doing = await opens(ada, {
			kind: "action",
			input: { title: "Rotate the key", project: "reader" },
		});

		const failing = await opens(ada, {
			kind: "action",
			input: { title: "Renew the domain", project: "reader" },
		});

		const update = await opens(ada, {
			kind: "update",
			input: { title: "Deployed", project: "reader" },
		});

		const replies: ReadonlyArray<[string, Reply]> = [
			[doing, { outcome: "done", version: 1 }],
			[failing, { outcome: "cant_do", version: 1, reason: "No access." }],
			[update, { outcome: "read", version: 1 }],
		];

		for (const [askId] of replies) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await store.share(askId, workspace(false));
		}

		const bo = store.as(BO);

		for (const [askId, given] of replies) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(failureOf(await exitOf(bo.reply(askId, given, { id: BO.id }))), given.outcome).toBe(
				"AskDenied decide",
			);
		}

		for (const [askId] of replies) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await store.share(askId, workspace(true));
		}

		for (const [askId, given] of replies) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(failureOf(await exitOf(bo.reply(askId, given, { id: BO.id }))), given.outcome).toBe(
				"AskDenied decide",
			);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(failureOf(await exitOf(ada.reply(askId, given, { id: ADA.id }))), given.outcome).toBe(
				"succeeded",
			);
		}
	});

	it("refuses their answer on an ask kept as one they may decide, and takes the asker's", async () => {
		const store = fresh();
		const ada = store.as(ADA);
		const askId = await opens(ada, { kind: "question", input: question("Merge it?") });
		await store.share(askId, workspace(true));
		expect(failureOf(await exitOf(store.as(BO).reply(askId, answered, { id: BO.id })))).toBe(
			"AskDenied decide",
		);
		expect(await run(ada.reply(askId, answered, { id: ADA.id }))).toMatchObject({
			id: askId,
			status: "closed",
		});
	});

	it("lets the asker ask back again, as from another device, only once the agent has answered the first", async () => {
		const store = fresh();
		const ada = store.as(ADA);
		const askId = await opens(ada, { kind: "question", input: question("Which region?") });
		await run(ada.reply(askId, askBack("Why not both?"), { id: ADA.id }));
		const again = () => exitOf(store.as(ADA).reply(askId, askBack("And cost?"), { id: ADA.id }));
		expect(failureOf(await again())).toBe("NotYourTurn");
		await run(ada.update({ askId, message: "Both doubles the bill." }));
		expect(failureOf(await again())).toBe("succeeded");
	});
});

describe("an upload", () => {
	it("serves an image to whoever may see an ask that shows it", async () => {
		const store = fresh();
		const ada = store.as(ADA);
		const image = await stored(ada, "image/png");

		const askId = await opens(ada, {
			kind: "review",
			input: review("The header", [{ type: "image", uploadId: image }]),
		});

		expect(await fileFor(store, BO, image)).toBe("UploadNotFound");
		await store.share(askId, workspace());
		expect(await fileFor(store, BO, image)).toBe("succeeded");
	});

	it("serves a video, and a picture choice's image, to whoever may see the ask that shows it", async () => {
		const store = fresh();
		const ada = store.as(ADA);
		const video = await stored(ada, "video/mp4");
		const picture = await stored(ada, "image/png");

		const update = await opens(ada, {
			kind: "update",
			input: {
				title: "Recorded",
				content: [{ type: "video", uploadId: video }],
				project: "reader",
			},
		});

		const choosing = await opens(ada, {
			kind: "question",
			input: question("This one?", picture),
		});

		expect(await fileFor(store, BO, video)).toBe("UploadNotFound");
		expect(await fileFor(store, BO, picture)).toBe("UploadNotFound");
		await store.share(update, workspace());
		expect(await fileFor(store, BO, video)).toBe("succeeded");
		expect(await fileFor(store, BO, picture)).toBe("UploadNotFound");
		await store.share(choosing, workspace());
		expect(await fileFor(store, BO, picture)).toBe("succeeded");
	});

	it("serves an image reused by a second ask to whoever may see either", async () => {
		const store = fresh();
		const ada = store.as(ADA);
		const image = await stored(ada, "image/png");

		const first = await opens(ada, {
			kind: "review",
			input: review("First look", [{ type: "image", uploadId: image }]),
		});

		const second = await opens(ada, {
			kind: "review",
			input: review("Second look", [{ type: "image", uploadId: image }]),
		});

		await store.share(second, workspace());
		expect(await fileFor(store, BO, image)).toBe("succeeded");
		await store.share(second, unshared);
		expect(await fileFor(store, BO, image)).toBe("UploadNotFound");
		await store.share(first, workspace());
		expect(await fileFor(store, BO, image)).toBe("succeeded");
	});

	it("serves an upload no ask shows yet to its store's owner alone", async () => {
		const store = fresh();
		const image = await stored(store.as(ADA), "image/png");
		expect(await fileFor(store, ADA, image)).toBe("succeeded");
		expect(await fileFor(store, BO, image)).toBe("UploadNotFound");
	});

	it("records every upload a new ask shows", async () => {
		const store = fresh();
		const ada = store.as(ADA);
		const image = await stored(ada, "image/png");
		const video = await stored(ada, "video/mp4");

		const askId = await opens(ada, {
			kind: "review",
			input: review("Both", [
				{ type: "image", uploadId: image },
				{ type: "video", uploadId: video },
			]),
		});

		expect(await store.uploadsShown()).toEqual(
			[
				{ uploadId: image, askId },
				{ uploadId: video, askId },
			].toSorted((a, b) => (a.uploadId < b.uploadId ? -1 : 1)),
		);
	});

	it("records the uploads a new version shows", async () => {
		const store = fresh();
		const ada = store.as(ADA);

		const askId = await opens(ada, {
			kind: "review",
			input: review("Words first", [{ type: "markdown", text: "The plan." }]),
		});

		await store.share(askId, workspace());
		const image = await stored(ada, "image/png");
		expect(await fileFor(store, BO, image)).toBe("UploadNotFound");

		const moved = await run(
			ada.update({
				askId,
				content: [
					{ type: "markdown", text: "The plan." },
					{ type: "image", uploadId: image },
				],
			}),
		);

		expect(moved.ask.version).toBe(2);
		expect(await fileFor(store, BO, image)).toBe("succeeded");
	});
});

/** The operations of a person's store that serve someone other than its person. */
type Open =
	| "get"
	| "reply"
	| "pausedOn"
	| "findUpload"
	| "findMany"
	| "claimUpload"
	| "completeUpload"
	| "roomTicket";

/** Every other operation of a person's store, called on `askId` as the person `reader` would. */
const guarded = (askId: string, reader: string) =>
	({
		page: (store) => store.page("open", null, 10, reader),
		snooze: (store) => store.snooze(askId, reader, inAnHour()),
		wake: (store) => store.wake(askId, reader),
		archive: (store) => store.archive(askId, reader),
		unarchive: (store) => store.unarchive(askId, reader),
		issueTicket: (store) => store.issueTicket(reader),
		open: (store) =>
			store.open({ kind: "question", input: question("Whose store?"), actor: { id: reader } }),
		plan: (store) =>
			store.plan({
				input: { plan: "# Plan", planFile: "/plans/plan.md", session: "s", cwd: "/p/reader" },
				actor: { id: reader },
			}),
		permission: (store) =>
			store.permission({
				input: { tool: "Bash", input: "{}", session: "s", cwd: "/p/reader" },
				actor: { id: reader },
			}),
		denied: (store) =>
			store.denied({
				input: { tool: "Bash", input: "{}", reason: "", session: "s", cwd: "/p/reader" },
				actor: { id: reader },
			}),
		terminal: (store) =>
			store.terminal({ input: { event: "turn", session: "s" }, actor: { id: reader } }),
		elicit: (store) => store.elicit("lb-elicit-reader", askId, reader),
		elicited: (store) => store.elicited("lb-elicit-reader"),
		elicitationAnswered: (store) => store.elicitationAnswered("lb-elicit-reader", reader, "allow"),
		settings: (store) => store.settings(),
		changeSettings: (store) => store.changeSettings({ approvals: { codex: false } }),
		sessionProject: (store) =>
			store.sessionProject({ input: { session: "s", project: "reader" }, actor: { id: reader } }),
		update: (store) => store.update({ askId, message: "Still on it." }),
		close: (store) => store.close(askId, "Not needed."),
		decision: (store) => store.decision(askId, 0),
		hookOf: (store) => store.hookOf(askId),
		workingOf: (store) => store.workingOf(askId, 1),
		pausedNow: (store) => store.pausedNow(),
		setPause: (store) => store.setPause(null, 1),
		takeReply: (store) => store.takeReply(askId, 0),
		markDelivered: (store) => store.markDelivered(askId, 1),
		cancelCall: (store) => store.cancelCall("c".repeat(64)),
		followTask: (store) => store.followTask(askId, 0),
		cancelTask: (store) => store.cancelTask(askId, 0),
		cancelledOf: (store) => store.cancelledOf(askId, 0),
		createUpload: (store) => store.createUpload("image/png"),
		search: (store) => store.search({ limit: 10 }, reader),
		setAudience: (store) =>
			store.setAudience(
				askId,
				{ workspace: true, groups: [], canDecide: false },
				{ id: reader },
				true,
			),
		removeSharee: (store) => store.removeSharee("cy", [askId], 1),
		leaveRooms: (store) => store.leaveRooms(["cy"], [askId]),
		finishRooms: (store) => store.finishRooms(),
	}) satisfies {
		readonly [K in Exclude<keyof typeof personOperations, Open>]: (
			store: PersonClient,
		) => Effect.Effect<unknown, unknown>;
	};

describe("a person's store", () => {
	it("serves every other operation of a person's store to its own person alone", async () => {
		const store = fresh();
		const askId = await opens(store.as(ADA), { kind: "question", input: question("Mine alone?") });

		const exempt: ReadonlySet<string> = new Set<Open>([
			"get",
			"reply",
			"pausedOn",
			"findUpload",
			"findMany",
			"claimUpload",
			"completeUpload",
			"roomTicket",
		]);

		// Read from the table, so an operation added to it later is called here too.
		const names = Object.keys(personOperations).filter((name) => !exempt.has(name));

		const callAs = async (reader: Me) => {
			const calls: Readonly<
				Record<string, ((on: PersonClient) => Effect.Effect<unknown, unknown>) | undefined>
			> = guarded(askId, reader.id);

			const deaths = new Map<string, Array<string>>();

			for (const name of names) {
				const call = calls[name];
				deaths.set(
					name,
					// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
					call === undefined ? ["not called"] : deathsOf(await exitOf(call(store.as(reader)))),
				);
			}

			return deaths;
		};

		const asBo = await callAs(BO);
		expect([...asBo].flatMap(([name, died]) => (died.length === 0 ? [name] : []))).toEqual([]);

		for (const [name, died] of asBo) {
			expect(died, name).toEqual([
				expect.stringContaining(
					`A person's store serves this to its own person alone: "bo" called the store of "ada".`,
				),
			]);
		}

		const asAda = await callAs(ADA);
		expect([...asAda].filter(([, died]) => died.length > 0)).toEqual([]);
	});
});
