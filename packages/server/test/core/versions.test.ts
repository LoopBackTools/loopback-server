import type { Reply } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { describe, expect, it } from "@effect/vitest";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Cause, Duration, Effect, Exit, Result } from "effect";
import { TestClock } from "effect/testing";
import { askPosition, BUILD_HEADER, REVISION_HEADER } from "@loopbacktools/contract";
import { SpaceUnreachable } from "../../src/core/space/services.ts";
import { encodeExit, personClient, RESTART_REASON } from "../../src/core/space/rpc.ts";
import { buildOf, Outdated } from "../../src/restart.ts";
import type { Caller, ExitJson } from "../../src/core/space/rpc.ts";
import { caller } from "./caller.ts";
import { personStub } from "./stores.ts";

/**
 * For a while after a deploy, the Worker and a space can run different code. A space called by newer
 * code refuses, running nothing, and restarts onto it; the Worker tries the call again. Older code
 * calling a newer space carries on. See docs/versioned-messages.md.
 */

const OWNER = { id: "owner" };
const READER = { id: OWNER.id, groups: [] };
const own = buildOf(env);
const later = new Date(Date.parse(own ?? "") + 60_000).toISOString();
const earlier = new Date(Date.parse(own ?? "") - 60_000).toISOString();

const question = (text: string) => ({
	actor: OWNER,
	kind: "question" as const,
	input: {
		questions: [{ question: text, options: [{ label: "Yes" }, { label: "No" }] }],
		project: "versions",
	},
});

const review = (title: string) => ({
	actor: OWNER,
	kind: "review" as const,
	input: { title, content: [{ type: "markdown" as const, text: "Copy." }], project: "versions" },
});

let spaces = 0;

/**
 * The owner's store in a workspace of its own for each test, on the code the tests run, and which
 * store that is. A stub is no use once its object has reset, so each is taken anew, as the Worker's
 * client does.
 */
const freshSpace = () => {
	const name = `versions-${(spaces += 1)}`;

	return Object.assign(() => personStub(name, OWNER.id), {
		store: { space: name, person: OWNER.id },
	});
};

/** The store's client, for code of `version`. */
const clientOf = (stub: ReturnType<typeof freshSpace>, version: Caller = caller) =>
	personClient(stub, { ...version, reader: READER, store: stub.store });

/** The store's open asks, a page of them. */
const openIn = (stub: ReturnType<typeof freshSpace>) =>
	Effect.map(clientOf(stub).page("open", null, 50), (page) => page.items);

/** Whether a call's encoded answer is the space refusing it as Outdated. */
const isOutdated = (json: ExitJson) => JSON.stringify(json).includes('"_tag":"Outdated"');

/**
 * Each test starts a space from cold, which can take seconds while the rest of the suite runs
 * alongside it: well past vitest's default of five.
 */
const COLD_START = 15_000;

/** Long enough for a space that refused newer code to have restarted. */
const restarted = () =>
	new Promise((resolve) => {
		setTimeout(resolve, 400);
	});

describe("a space called by newer code", () => {
	it("has a build to compare, from the deployment's version metadata", () => {
		expect(own).toMatch(/^\d{4}-\d{2}-\d{2}T/);
	});

	it(
		"refuses, running nothing, and restarts onto it",
		async () => {
			const stub = freshSpace();

			const refused = await stub().call("open", [question("From the future?")], {
				revision: REVISION,
				build: later,
				reader: READER,
				store: stub.store,
			});

			expect(isOutdated(refused)).toBe(true);
			await restarted();
			expect(await Effect.runPromise(openIn(stub))).toEqual([]);
		},
		COLD_START,
	);

	it(
		"refuses whatever reaches it until it has restarted, whoever calls",
		async () => {
			const stub = freshSpace();
			const held = stub();
			const page = ["open", null, 1];
			await held.call("page", page, {
				revision: REVISION,
				build: later,
				reader: READER,
				store: stub.store,
			});

			// The space restarts a moment after it refuses newer code. A call from its own code that
			// lands before then is refused too; one that lands after finds the space reset under the stub
			// it was made on. Which comes first is the scheduler's to say, so either passes, and only a
			// call the space serves fails.
			const outcome = await held.call("page", page, { ...caller, reader: READER }).then(
				(answered) => (isOutdated(answered) ? "refused" : "served"),
				// oxlint-disable-next-line anti-slop/no-unknown-parameters -- conflict: use-unknown-in-catch-callback-variable has a rejection's callback take unknown, and catch-error-name names it error, where this rule takes unknown only of a parameter named cause
				(error: unknown) => (String(error).includes(RESTART_REASON) ? "reset" : String(error)),
			);

			expect(["refused", "reset"]).toContain(outcome);
			await restarted();
		},
		COLD_START,
	);

	it(
		"refuses a call writing a later revision of the contract, where there is no build to compare",
		async () => {
			const stub = freshSpace();

			const refused = await stub().call("open", [question("From a later contract?")], {
				revision: REVISION + 1,
				reader: READER,
				store: stub.store,
			});

			expect(isOutdated(refused)).toBe(true);
			await restarted();
			expect(await Effect.runPromise(openIn(stub))).toEqual([]);
		},
		COLD_START,
	);

	it(
		"refuses an inbox's socket handed over by a later revision",
		async () => {
			const response = await freshSpace()().fetch(
				new Request("https://space/events", {
					headers: { Upgrade: "websocket", [REVISION_HEADER]: String(REVISION + 1) },
				}),
			);

			expect(response.status).toBe(503);
			await restarted();
		},
		COLD_START,
	);

	it(
		"spends a ticket a restarting store refused, so a copy of it never opens one",
		async () => {
			const stub = freshSpace();
			const { secret } = await Effect.runPromise(clientOf(stub).issueTicket(OWNER.id));

			const upgrade = (headers: Record<string, string>) =>
				stub().fetch(
					new Request(`https://space/events?ticket=${encodeURIComponent(secret)}`, {
						headers: { Upgrade: "websocket", ...headers },
					}),
				);

			expect((await upgrade({ [REVISION_HEADER]: String(REVISION + 1) })).status).toBe(503);
			await restarted();
			// The inbox reconnects with a fresh ticket. This one, as a log of the refused upgrade holds
			// it, opens nothing on the restarted space.
			const again = await upgrade({});
			again.webSocket?.accept();
			again.webSocket?.close();
			expect(again.status).toBe(401);
		},
		COLD_START,
	);

	it(
		"takes a revision written as no code writes one for none, never for newer code",
		async () => {
			for (const written of [
				`0${REVISION + 1}`,
				`${REVISION + 1}.0`,
				`0x${(REVISION + 1).toString(16)}`,
			]) {
				// oxlint-disable-next-line no-await-in-loop -- each space is asked once the one before it has answered, so a failure names the revision it was for
				const response = await freshSpace()().fetch(
					new Request("https://space/events", {
						headers: { Upgrade: "websocket", [REVISION_HEADER]: written },
					}),
				);

				// Refused for its missing ticket, as this code's own upgrade would be, and not restarting.
				expect(response.status, written).toBe(401);
			}
		},
		COLD_START,
	);

	it(
		"refuses an inbox's socket, which reconnects",
		async () => {
			const response = await freshSpace()().fetch(
				new Request("https://space/events", {
					headers: { Upgrade: "websocket", [BUILD_HEADER]: later },
				}),
			);

			expect(response.status).toBe(503);
			await restarted();
		},
		COLD_START,
	);
});

describe("a space called by older code", () => {
	it(
		"carries on",
		async () => {
			const stub = freshSpace();
			const space = clientOf(stub, { revision: REVISION, build: earlier });
			const ask = await Effect.runPromise(space.open(question("From the past?")));
			expect(ask.kind).toBe("question");
		},
		COLD_START,
	);
});

/** The owner's inbox's socket onto their store, and the frames and close it hears. */
const listen = async (stub: ReturnType<typeof freshSpace>) => {
	const { secret } = await Effect.runPromise(clientOf(stub).issueTicket(OWNER.id));

	const response = await stub().fetch(
		new Request(`https://space/events?ticket=${encodeURIComponent(secret)}`, {
			headers: { Upgrade: "websocket" },
		}),
	);

	const socket = response.webSocket;

	if (socket === null) {
		throw new Error("no socket");
	}

	const frames: Array<string> = [];

	const closed = new Promise<number>((resolve) => {
		socket.addEventListener("close", (event) => resolve(event.code));
	});

	socket.addEventListener("message", (event) => frames.push(String(event.data)));
	socket.accept();

	return { socket, frames, closed };
};

describe("a space's inboxes", () => {
	it.live(
		"are closed rather than sent what their page may not read, once other code accepted them",
		() =>
			Effect.gen(function* () {
				const stub = freshSpace();
				const theirs = yield* Effect.promise(() => listen(stub));
				// As if accepted before a deploy, then kept through hibernation.
				yield* Effect.promise(() =>
					runInDurableObject(stub(), (_, state) => {
						for (const older of state.getWebSockets()) {
							older.serializeAttachment({ revision: REVISION, build: earlier });
						}
					}),
				);
				const ours = yield* Effect.promise(() => listen(stub));
				yield* clientOf(stub).open(question("Who hears this?"));
				expect(yield* Effect.promise(() => theirs.closed)).toBe(1012);
				expect(theirs.frames.some((frame) => frame.includes("ask.opened"))).toBe(false);
				yield* Effect.promise(
					() =>
						new Promise((resolve) => {
							setTimeout(resolve, 50);
						}),
				);
				expect(ours.frames.some((frame) => frame.includes("ask.opened"))).toBe(true);
				ours.socket.close();
			}),
		COLD_START,
	);
});

/** Whether a call died unread: what a space does with arguments it can't read. */
const unread = <A, E>(exit: Exit.Exit<A, E>) =>
	Exit.isFailure(exit) &&
	Exit.hasDies(exit) &&
	exit.cause.reasons.some(
		(reason) =>
			Cause.isDieReason(reason) && String(reason.defect).includes("can't read its arguments"),
	);

/**
 * A call the space must refuse, typed as the caller never could.
 *
 * SAFETY: what is handed in is what the space must refuse, which a call typed as the caller is
 * never is.
 */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion, typescript/no-unnecessary-type-parameters -- the test hands the space what its type refuses, to see it refused: typed as what the space takes, it would be nothing to refuse; and conflict: no-unknown-parameters refuses unknown for what the test hands the space, which is of any kind, as a refusal's test needs, and no declared type takes every one
const unchecked = <A>(args: A) => args as never;

describe("a space reading what it is called with", () => {
	it.live(
		"refuses an ask of a kind it does not know, keeping nothing",
		() =>
			Effect.gen(function* () {
				const space = clientOf(freshSpace());
				const memo = { ...question("A memo?"), kind: "memo" };
				expect(unread(yield* Effect.exit(space.open(unchecked(memo))))).toBe(true);
				expect((yield* space.page("open", null, 50)).items).toEqual([]);
			}),
		COLD_START,
	);

	it.live(
		"refuses a review showing a block it does not know",
		() =>
			Effect.gen(function* () {
				const space = clientOf(freshSpace());

				const chart = {
					actor: OWNER,
					kind: "review",
					input: { title: "Revenue", content: [{ type: "chart", series: [1, 2, 3] }] },
				};

				expect(unread(yield* Effect.exit(space.open(unchecked(chart))))).toBe(true);
				expect((yield* space.page("open", null, 50)).items).toEqual([]);
			}),
		COLD_START,
	);

	it.live(
		"refuses a reply with an outcome it does not know, leaving the ask as it was",
		() =>
			Effect.gen(function* () {
				const space = clientOf(freshSpace());
				const ask = yield* space.open(question("Snooze me?"));
				const snoozed = space.reply(ask.id, unchecked({ outcome: "snoozed" }), OWNER);
				expect(unread(yield* Effect.exit(snoozed))).toBe(true);
				expect(yield* space.get(ask.id)).toMatchObject({ status: "awaiting_human", thread: [] });
			}),
		COLD_START,
	);

	it.live(
		"takes a task poll from a Worker still on code that sends no poll intervals",
		() =>
			Effect.gen(function* () {
				const space = clientOf(freshSpace());
				const ask = yield* space.open(question("Polled by older code?"));

				// Older code polls with the ask and the turn only.
				const poll = space.followTask;

				expect(yield* poll(ask.id, 0)).toMatchObject({ status: "working" });
				expect((yield* space.get(ask.id)).waiting).toBe(true);
			}),
		COLD_START,
	);

	it.live(
		"refuses arguments of the wrong shape",
		() =>
			Effect.gen(function* () {
				const space = clientOf(freshSpace());
				const ask = yield* space.open(question("Wait for me?"));
				expect(unread(yield* Effect.exit(space.markDelivered(ask.id, unchecked("soon"))))).toBe(
					true,
				);
				expect(unread(yield* Effect.exit(space.get(unchecked(7))))).toBe(true);
			}),
		COLD_START,
	);
});

/** Each ask's revision, and each of its entries', as the space holds them. */
const revisions = (stub: DurableObjectStub) =>
	runInDurableObject(stub, (_, state) => ({
		asks: state.storage.sql.exec("SELECT id, revision FROM asks").toArray(),
		entries: state.storage.sql.exec("SELECT ask_id, seq, revision FROM entries").toArray(),
	}));

/** Runs SQL against a space's storage, as other code might have left it. */
const exec = (stub: DurableObjectStub, query: string, ...bindings: Array<unknown>) =>
	Effect.promise(() =>
		runInDurableObject(stub, (_, state) => state.storage.sql.exec(query, ...bindings).toArray()),
	);

describe("a space's stored asks", () => {
	it.live(
		"are stamped with the revision they were written at, as is each entry in their threads",
		() =>
			Effect.gen(function* () {
				const stub = freshSpace();
				const space = clientOf(stub);
				const ask = yield* space.open(question("Stamped?"));
				yield* space.reply(ask.id, { outcome: "dismissed" }, OWNER);
				const stored = yield* Effect.promise(() => revisions(stub()));
				expect(stored.asks).toEqual([{ id: ask.id, revision: REVISION }]);
				expect(stored.entries).toEqual([{ ask_id: ask.id, seq: 1, revision: REVISION }]);
			}),
		COLD_START,
	);

	it.live(
		"from a later revision, as after a rollback, are left out, found by nothing, and left as they are",
		() =>
			Effect.gen(function* () {
				const stub = freshSpace();
				const space = clientOf(stub);
				const newer = yield* space.open(question("Written by newer code?"));
				const ours = yield* space.open(question("Written by this code?"));
				yield* exec(stub(), "UPDATE asks SET revision = ? WHERE id = ?", REVISION + 1, newer.id);
				expect((yield* space.page("open", null, 50)).items.map((ask) => ask.id)).toEqual([ours.id]);
				expect(yield* Effect.flip(space.get(newer.id))).toHaveProperty("_tag", "AskNotFound");
				const replied = space.reply(newer.id, { outcome: "dismissed" }, OWNER);
				expect(yield* Effect.flip(replied)).toHaveProperty("_tag", "AskNotFound");
				expect(
					yield* exec(stub(), "SELECT status, revision FROM asks WHERE id = ?", newer.id),
				).toEqual([{ status: "awaiting_human", revision: REVISION + 1 }]);
				expect(yield* exec(stub(), "SELECT * FROM entries WHERE ask_id = ?", newer.id)).toEqual([]);
			}),
		COLD_START,
	);

	it.live(
		"that can't be read are left out of history without ending it",
		() =>
			Effect.gen(function* () {
				const stub = freshSpace();
				const space = clientOf(stub);
				const closed: Array<string> = [];

				for (const text of ["First?", "Second?", "Third?"]) {
					const ask = yield* space.open(question(text));
					yield* space.reply(ask.id, { outcome: "dismissed" }, OWNER);
					closed.unshift(ask.id);
					yield* Effect.sleep("5 millis");
				}

				const [third, second, first] = closed;
				yield* exec(stub(), "UPDATE asks SET prompt = '{}' WHERE id = ?", second);
				// A page reads on past the ask it can't read, to fill itself and to say the list goes on.
				expect((yield* space.page("recent", null, 2)).items.map((ask) => ask.id)).toEqual([
					third,
					first,
				]);
				const page = yield* space.page("recent", null, 1);
				expect(page.items.map((ask) => ask.id)).toEqual([third]);
				expect(page.more).toBe(true);
				const last = page.items.at(-1);

				const rest = yield* space.page(
					"recent",
					last === undefined ? null : askPosition(last, "recent"),
					1,
				);

				expect(rest.items.map((ask) => ask.id)).toEqual([first]);
				expect(rest.more).toBe(false);
				// A search without words pages through them the same way.
				const found = yield* space.search({ open: false, limit: 2 });
				expect(found.items.map((ask) => ask.id)).toEqual([third]);
				expect(found.nextBefore).toBeDefined();
				const after = yield* space.search({ open: false, limit: 2, before: found.nextBefore });
				expect(after.items.map((ask) => ask.id)).toEqual([first]);
			}),
		COLD_START,
	);

	it.live(
		"whose thread can't be read are left out of the snapshot, which still serves the rest",
		() =>
			Effect.gen(function* () {
				const stub = freshSpace();
				const space = clientOf(stub);
				const broken = yield* space.open(question("Broken thread?"));
				const fine = yield* space.open(question("Fine thread?"));
				yield* space.reply(broken.id, { outcome: "dismissed" }, OWNER);
				yield* exec(stub(), "UPDATE entries SET body = 'not json' WHERE ask_id = ?", broken.id);
				const open = yield* space.page("open", null, 50);
				const recent = yield* space.page("recent", null, 50);
				expect([...open.items, ...recent.items].map((ask) => ask.id)).toEqual([fine.id]);
			}),
		COLD_START,
	);

	for (const [place, on, known, unknown] of [
		["a part of a review", { block: "title" }, '"block":"title"', '"block":"masthead"'],
		["a kind of place", { turn: 2 }, '"turn":2', '"stanza":2'],
	] as const) {
		it.live(
			`holding a note on ${place} this code doesn't know, as after a rollback in the open revision, are left out alone and left as they are`,
			() =>
				Effect.gen(function* () {
					const stub = freshSpace();
					const space = clientOf(stub);
					const newer = yield* space.open(review("Noted by newer code"));
					const ours = yield* space.open(review("Noted by this code"));

					for (const { id } of [newer, ours]) {
						yield* space.reply(id, { outcome: "follow_up", question: "Why?" }, OWNER);
						yield* space.update({ askId: id, message: "As it reads." });
					}

					const noted: Reply = {
						outcome: "changes_requested",
						version: 1,
						notes: [{ on, text: "Shorter?" }],
					};

					yield* space.reply(newer.id, noted, OWNER);
					yield* space.reply(ours.id, noted, OWNER);

					const listed = Effect.map(space.page("open", null, 50), (page) =>
						page.items.map((ask) => ask.id).toSorted(),
					);

					expect(yield* listed).toEqual([newer.id, ours.id].toSorted());

					const entry = exec(
						stub(),
						"SELECT body, revision FROM entries WHERE ask_id = ? AND seq = 3",
						newer.id,
					);

					const [before] = yield* entry;

					// The same revision, so nothing but the note says newer code wrote it.
					yield* exec(
						stub(),
						"UPDATE entries SET body = replace(body, ?, ?) WHERE ask_id = ?",
						known,
						unknown,
						newer.id,
					);

					const [after] = yield* entry;
					expect(after).not.toEqual(before);
					expect(yield* listed).toEqual([ours.id]);

					// Named alone it can't be read, and a move on it writes nothing.
					expect(Exit.isFailure(yield* Effect.exit(space.get(newer.id)))).toBe(true);
					expect(
						Exit.isFailure(
							yield* Effect.exit(space.reply(newer.id, { outcome: "dismissed" }, OWNER)),
						),
					).toBe(true);
					expect(yield* entry).toEqual([after]);

					// Code that knows it, rolled forward, reads it as it was.
					yield* exec(
						stub(),
						"UPDATE entries SET body = replace(body, ?, ?) WHERE ask_id = ?",
						unknown,
						known,
						newer.id,
					);

					expect(yield* listed).toEqual([newer.id, ours.id].toSorted());
				}),
			COLD_START,
		);
	}
});

describe("the client, refused as Outdated", () => {
	it.live(
		"tries again whatever the call is, even a reply, which then runs once",
		() =>
			Effect.gen(function* () {
				const stub = freshSpace();
				const space = clientOf(stub);
				const ask = yield* space.open(question("Retried?"));
				let refusals = 2;
				let calls = 0;

				const restarting = personClient(
					() => ({
						call: (method, args, from) => {
							calls += 1;

							if (refusals > 0) {
								refusals -= 1;

								return Promise.resolve(encodeExit(Exit.fail(new Outdated())));
							}

							return stub().call(method, args, from);
						},
					}),
					{ ...caller, reader: READER, store: stub.store },
				);

				const closed = yield* restarting.reply(ask.id, { outcome: "dismissed" }, OWNER);
				expect(closed.status).toBe("closed");
				expect(calls).toBe(3);
				expect((yield* space.get(ask.id)).thread).toHaveLength(1);
			}),
		COLD_START,
	);

	it.live(
		"gives up as a fault when the space never moves onto the new code",
		() =>
			Effect.gen(function* () {
				const never = personClient(
					() => ({ call: () => Promise.resolve(encodeExit(Exit.fail(new Outdated()))) }),
					{ ...caller, reader: READER },
				);

				const exit = yield* Effect.exit(never.page("open", null, 1));
				expect(Exit.hasDies(exit)).toBe(true);
			}),
		COLD_START,
	);
});

/**
 * What the platform rejected a call with, when the call died of the store's silence
 * (`SpaceUnreachable`); undefined when it ended any other way.
 */
const unansweredWith = (exit: Exit.Exit<unknown, unknown>) => {
	if (Exit.isSuccess(exit)) {
		return undefined;
	}

	const defect = Cause.findDefect(exit.cause);

	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
	return Result.isSuccess(defect) && defect.success instanceof SpaceUnreachable
		? defect.success.cause
		: undefined;
};

describe("the client, meeting a space's restart", () => {
	/** A page of a store with nothing open, as one back from its restart answers. */
	const back = { items: [], more: false };

	/**
	 * A client whose first call is rejected with `refusal`, as one that reaches a space as it restarts
	 * is, and whose calls after that are answered with `back`; and how many calls it has made.
	 */
	const restartingUnder = (refusal: Error) => {
		let calls = 0;

		const space = personClient(
			() => ({
				call: () => {
					calls += 1;

					return calls === 1
						? Promise.reject(refusal)
						: Promise.resolve(encodeExit(Exit.succeed(back)));
				},
			}),
			{ ...caller, reader: READER },
		);

		return { space, calls: () => calls };
	};

	it.live("tries a read again when the space's own restart refused it", () =>
		Effect.gen(function* () {
			const { space, calls } = restartingUnder(new Error(RESTART_REASON));
			expect(yield* space.page("open", null, 1)).toEqual(back);
			expect(calls()).toBe(2);
		}),
	);

	it.live("tries a read again when Cloudflare marks the refusal a reset", () =>
		Effect.gen(function* () {
			const { space, calls } = restartingUnder(
				Object.assign(new Error("Durable Object reset."), { durableObjectReset: true }),
			);

			expect(yield* space.page("open", null, 1)).toEqual(back);
			expect(calls()).toBe(2);
		}),
	);

	/** What becomes of `call` where the store can't be reached at all, and how often it was tried by when. */
	const outOfReach = Effect.fnUntraced(function* (
		call: (space: ReturnType<typeof personClient>) => Effect.Effect<unknown, unknown>,
	) {
		const lost = Object.assign(new Error("Network connection lost."), { retryable: true });
		let calls = 0;

		const space = personClient(
			() => ({
				call: () => {
					calls += 1;

					return Promise.reject(lost);
				},
			}),
			{ ...caller, reader: READER },
		);

		const trying = yield* Effect.forkChild(Effect.exit(call(space)));
		// Its pauses, 100 ms and doubling, are 3.1 s in all, each a fifth shorter or longer.
		yield* TestClock.adjust(Duration.seconds(2.4));
		const early = calls;
		yield* TestClock.adjust(Duration.seconds(1.4));

		// A sixth more would end after 5 seconds at the earliest.
		const ended = trying.pollUnsafe();

		return {
			early,
			calls,
			diedOfIt:
				ended !== undefined && Exit.isSuccess(ended) && unansweredWith(ended.value) === lost,
		};
	});

	it.effect("tries a read five times more, over about three seconds", () =>
		Effect.gen(function* () {
			const { early, calls, diedOfIt } = yield* outOfReach((space) => space.page("open", null, 1));
			expect(early).toBeLessThan(6);
			expect({ calls, diedOfIt }).toEqual({ calls: 6, diedOfIt: true });
		}),
	);

	it.effect("tries a turn's end no more often than a read", () =>
		Effect.gen(function* () {
			const { early, calls, diedOfIt } = yield* outOfReach((space) =>
				space.terminal({ input: { event: "turn", session: "s" }, actor: { id: "ada" } }),
			);

			expect(early).toBeLessThan(6);
			expect({ calls, diedOfIt }).toEqual({ calls: 6, diedOfIt: true });
		}),
	);

	it.live("leaves a reply the restart refused to its caller, since it may have run", () =>
		Effect.gen(function* () {
			const refusal = new Error(RESTART_REASON);
			const { space, calls } = restartingUnder(refusal);
			const exit = yield* Effect.exit(space.reply("ask", { outcome: "dismissed" }, OWNER));
			expect(unansweredWith(exit)).toBe(refusal);
			expect(calls()).toBe(1);
		}),
	);

	it.live("never tries again a call an overloaded space refused, reset or not", () =>
		Effect.gen(function* () {
			for (const refusal of [
				Object.assign(new Error("Durable Object is overloaded."), {
					retryable: true,
					overloaded: true,
				}),
				Object.assign(new Error("Durable Object reset."), {
					durableObjectReset: true,
					overloaded: true,
				}),
				Object.assign(new Error(RESTART_REASON), { overloaded: true }),
			]) {
				const { space, calls } = restartingUnder(refusal);
				expect(unansweredWith(yield* Effect.exit(space.page("open", null, 1)))).toBe(refusal);
				expect(calls()).toBe(1);
			}
		}),
	);

	it.live(
		"reaches the restarted space on a fresh stub, after the restart broke the one it held",
		() =>
			Effect.gen(function* () {
				const stub = freshSpace();
				const held = stub();
				// Newer code calls the space on this stub, so the space restarts, which breaks the stub.
				yield* Effect.promise(async () => {
					await held.call("page", ["open", null, 1], {
						revision: REVISION,
						build: later,
						reader: READER,
						store: stub.store,
					});
				});
				yield* Effect.promise(restarted);
				let stubs = 0;
				/** What the held stub's call met: the restart, unless the space had not yet restarted. */
				let met: unknown;

				const space = personClient(
					() => {
						stubs += 1;

						if (stubs > 1) {
							return stub();
						}

						return {
							call: (method, args, from) =>
								// oxlint-disable-next-line anti-slop/no-unknown-parameters -- conflict: use-unknown-in-catch-callback-variable has a rejection's callback take unknown, and catch-error-name names it error, where this rule takes unknown only of a parameter named cause
								held.call(method, args, from).catch((error: unknown) => {
									met = error;
									throw error;
								}),
						};
					},
					{ ...caller, reader: READER, store: stub.store },
				);

				expect((yield* space.page("open", null, 50)).items).toEqual([]);
				expect(stubs).toBe(2);
				// Answered `Outdated` instead, the call would succeed by the other retry, proving nothing.
				expect(met).toHaveProperty("message", RESTART_REASON);
			}),
		COLD_START,
	);
});
