import { askPosition } from "@loopbacktools/contract";
import type { QuestionInput, ReviewInput, ServerEvent } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { describe, expect, it } from "@effect/vitest";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { Cause, Effect, Exit } from "effect";
import { REATTACH_WINDOW_MS } from "../../src/core/domain/ask.ts";
import { AskNotFound } from "../../src/core/domain/errors.ts";
import { NOTE_WAITING_EVERY_MS } from "../../src/core/space/asks.ts";
import type { OpenRequest } from "../../src/core/space/operations.ts";
import { OutboxStore, RelayStore } from "../../src/core/space/outbox-store.ts";
import { personClient } from "../../src/core/space/rpc.ts";
import { AskStore, MarkStore, UploadStore } from "../../src/core/space/store.ts";
import { POLL_INTERVALS } from "../../src/core/domain/polling.ts";
import { holdWorkspace } from "./clock.ts";
import { inStore, personClientFor, personStub, workspaceStub } from "./stores.ts";

/** Who asks and replies in these tests, as the token gate names its one person. */
const OWNER = { id: "owner" };
const OWNER_READER = { id: OWNER.id, groups: [] };

/** The owner's store in a workspace of its own, where their agents' asks live. */
const fresh = () => {
	const name = crypto.randomUUID();

	return { stub: personStub(name, OWNER.id), space: personClientFor(name, OWNER.id) };
};

/** The store's newest open asks and most recently closed, a page of each. */
const listed = (space: ReturnType<typeof fresh>["space"]) =>
	Effect.map(
		Effect.all([space.page("open", null, 50), space.page("recent", null, 50)]),
		([open, recent]) => ({ open: open.items, recent: recent.items }),
	);

const colour: QuestionInput = {
	questions: [
		{
			question: "Which colour should the button be?",
			options: [{ label: "Red" }, { label: "Blue" }],
		},
	],
	project: "loopback",
};

const copy: ReviewInput = {
	title: "Landing page copy",
	content: [{ type: "markdown", text: "Ask your agent anything." }],
	project: "loopback",
};

const failureTag = <A, E extends { readonly _tag: string }>(exit: Exit.Exit<A, E>) =>
	Exit.isFailure(exit)
		? exit.cause.reasons.flatMap((reason) =>
				Cause.isFailReason(reason) ? [reason.error._tag] : [],
			)
		: [];

/** The frames a socket the test holds has received, and a wait for the next of them. */
const framesOf = <F>(socket: WebSocket, read: (data: string) => F) => {
	const frames: Array<F> = [];
	const listeners = new Set<() => void>();
	socket.addEventListener("message", (event) => {
		frames.push(read(String(event.data)));

		for (const listener of listeners) {
			listener();
		}
	});
	socket.accept();

	/** Resolves once `count` frames have arrived. */
	const until = (count: number) =>
		new Promise<Array<F>>((resolve) => {
			const check = () => {
				if (frames.length >= count) {
					listeners.delete(check);
					resolve(frames.slice());
				}
			};

			listeners.add(check);
			check();
		});

	return { socket, frames, until };
};

/** The owner's inbox's event socket on their store, opened with a ticket the store issued. */
const connect = async (stub: DurableObjectStub, space: ReturnType<typeof fresh>["space"]) => {
	const { secret } = await Effect.runPromise(space.issueTicket(OWNER.id, null));

	const response = await stub.fetch(`http://space/events?ticket=${encodeURIComponent(secret)}`, {
		headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": "loopback.v1" },
	});

	expect(response.status).toBe(101);
	expect(response.headers.get("Sec-WebSocket-Protocol")).toBe("loopback.v1");

	if (response.webSocket === null) {
		throw new Error("no socket");
	}

	return framesOf(response.webSocket, (data) => {
		const frame: ServerEvent = JSON.parse(data);

		return frame;
	});
};

/** An agent's wait on one turn of an ask, as the Worker holds it: the space's answer to the upgrade. */
const upgradeWait = (stub: DurableObjectStub, askId: string, afterSeq = 0) =>
	stub.fetch(`http://space/wait/${askId}/${afterSeq}`, { headers: { Upgrade: "websocket" } });

/** An agent's wait on one turn of an ask, open. */
const waitOn = async (stub: DurableObjectStub, askId: string, afterSeq = 0) => {
	const response = await upgradeWait(stub, askId, afterSeq);
	expect(response.status).toBe(101);

	if (response.webSocket === null) {
		throw new Error("no socket");
	}

	return framesOf(response.webSocket, (data) => data);
};

/** Polls until `check` holds, for up to `ms`. */
const eventually = (check: () => Effect.Effect<boolean, unknown>, ms = 1000) =>
	Effect.gen(function* () {
		const until = Date.now() + ms;

		while (!(yield* check())) {
			if (Date.now() > until) {
				return false;
			}

			yield* Effect.sleep("20 millis");
		}

		return true;
	});

describe("waiting", () => {
	it.live("wakes a waiting socket when the reply lands", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "review", input: copy });
			const waiter = yield* Effect.promise(() => waitOn(stub, ask.id));
			expect((yield* space.get(ask.id)).waiting).toBe(true);
			yield* space.reply(ask.id, { outcome: "approved", version: 1, comment: "Ship it" }, OWNER);
			expect(yield* Effect.promise(() => waiter.until(1))).toEqual(["reply"]);
			expect(yield* space.takeReply(ask.id, 0)).toEqual({
				askId: ask.id,
				reply: { outcome: "approved", version: 1, comment: "Ship it" },
				seq: 1,
			});
			waiter.socket.close();
		}),
	);

	it.live("wakes at once a waiter whose reply landed before it connected", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			yield* space.reply(
				ask.id,
				{ outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
				OWNER,
			);
			const waiter = yield* Effect.promise(() => waitOn(stub, ask.id));
			expect(yield* Effect.promise(() => waiter.until(1))).toEqual(["reply"]);
			waiter.socket.close();
		}),
	);

	it.live("shows the agent gone as soon as its wait socket closes", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			const inbox = yield* Effect.promise(() => connect(stub, space));
			const waiter = yield* Effect.promise(() => waitOn(stub, ask.id));
			expect((yield* space.get(ask.id)).waiting).toBe(true);
			waiter.socket.close(1000, "The agent stopped waiting.");

			const gone = yield* eventually(() =>
				Effect.map(space.get(ask.id), (current) => !current.waiting),
			);

			expect(gone).toBe(true);

			// The inbox hears it on its own socket, which may arrive after the RPC's answer.
			const told = yield* eventually(() =>
				Effect.succeed(
					inbox.frames.some(
						(frame) =>
							frame.type === "ask.updated" && frame.ask.id === ask.id && !frame.ask.waiting,
					),
				),
			);

			expect(told).toBe(true);
			inbox.socket.close();
		}),
	);

	it.live("keeps an ask waiting while its space hibernates", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "review", input: copy });
			const waiter = yield* Effect.promise(() => waitOn(stub, ask.id));
			yield* Effect.promise(() => evictDurableObject(stub));
			expect((yield* space.get(ask.id)).waiting).toBe(true);
			yield* space.reply(ask.id, { outcome: "approved", version: 1 }, OWNER);
			expect(yield* Effect.promise(() => waiter.until(1))).toEqual(["reply"]);
			waiter.socket.close();
		}),
	);

	it.live("wakes a waiter whose reply another call has already taken", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			yield* space.reply(
				ask.id,
				{ outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
				OWNER,
			);
			yield* space.markDelivered(ask.id, 1);
			const waiter = yield* Effect.promise(() => waitOn(stub, ask.id, 0));
			expect(yield* Effect.promise(() => waiter.until(1))).toEqual(["reply"]);
			waiter.socket.close();
		}),
	);

	it.live("wakes every waiter on one ask", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			const first = yield* Effect.promise(() => waitOn(stub, ask.id));
			const second = yield* Effect.promise(() => waitOn(stub, ask.id));
			yield* space.reply(
				ask.id,
				{ outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Blue"] }] },
				OWNER,
			);
			expect(yield* Effect.promise(() => first.until(1))).toEqual(["reply"]);
			expect(yield* Effect.promise(() => second.until(1))).toEqual(["reply"]);
			first.socket.close();
			second.socket.close();
		}),
	);

	it.live("sends inbox events to inboxes only", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			const inbox = yield* Effect.promise(() => connect(stub, space));
			const waiter = yield* Effect.promise(() => waitOn(stub, ask.id));
			const other = yield* space.open({ actor: OWNER, kind: "review", input: copy });
			const frames = yield* Effect.promise(() => inbox.until(3));
			expect(frames.at(-1)).toMatchObject({ type: "ask.opened", ask: { id: other.id } });
			yield* Effect.sleep("300 millis");
			expect(waiter.frames).toEqual([]);
			inbox.socket.close();
			waiter.socket.close();
		}),
	);

	it.live("doesn't count a wait whose start failed", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });

			const rename = (from: string, to: string) =>
				Effect.promise(() =>
					runInDurableObject(stub, (_object, state) => {
						state.storage.sql.exec(`ALTER TABLE ${from} RENAME TO ${to}`);
					}),
				);

			// The thread can't be read, so starting the wait dies after its socket was accepted.
			yield* rename("entries", "entries_away");

			const upgrade = yield* Effect.promise(() =>
				upgradeWait(stub, ask.id).then(
					(response) => response.status,
					() => "refused" as const,
				),
			);

			yield* rename("entries_away", "entries");
			expect(upgrade).not.toBe(101);
			expect((yield* space.get(ask.id)).waiting).toBe(false);
		}),
	);

	it.effect("refuses a wait on an ask it doesn't hold", () =>
		Effect.gen(function* () {
			const { stub } = fresh();
			const response = yield* Effect.promise(() => upgradeWait(stub, crypto.randomUUID()));
			expect(response.status).toBe(404);
		}),
	);
});

const reset = () =>
	Object.assign(new Error("Durable Object reset because its code was updated."), {
		retryable: true,
	});

describe("asks", () => {
	it.effect("opens a question awaiting the person", () =>
		Effect.gen(function* () {
			const { space } = fresh();

			const ask = yield* space.open({
				actor: OWNER,
				kind: "question",
				input: colour,
				client: "test 1.0",
			});

			expect(ask).toMatchObject({
				kind: "question",
				status: "awaiting_human",
				project: "loopback",
				client: "test 1.0",
				thread: [],
				version: 1,
				prompt: { questions: colour.questions },
			});
			const snapshot = yield* listed(space);
			expect(snapshot.open.map((open) => open.id)).toEqual([ask.id]);
			expect(snapshot.recent).toEqual([]);
		}),
	);

	it.effect("hands a reply over until the agent has taken it", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });

			const closed = yield* space.reply(
				ask.id,
				{ outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Blue"] }] },
				OWNER,
			);

			expect(closed.status).toBe("closed");
			expect(closed.closedAt).toBeDefined();
			const handed = yield* space.takeReply(ask.id, 0);
			expect(handed).toEqual({
				askId: ask.id,
				reply: {
					outcome: "answered",
					version: 1,
					answers: [{ question: "1", selected: ["Blue"] }],
				},
				seq: 1,
			});
			// A wait cut off before the agent took the reply hands it over again.
			expect(yield* space.takeReply(ask.id, 0)).toEqual(handed);
			yield* space.markDelivered(ask.id, 1);
			// Another call waiting on the same turn still gets it once one has taken it.
			expect(yield* space.takeReply(ask.id, 0)).toEqual(handed);
			// A later turn has no reply yet.
			expect(yield* space.takeReply(ask.id, 1)).toBeNull();
		}),
	);

	// 101 round trips into the space, one at a time: a second warm, several on a cold, busy runner.
	it.effect(
		"serves the space however many asks are open, a page at a time",
		() =>
			Effect.gen(function* () {
				const { space } = fresh();

				for (let n = 0; n < 101; n += 1) {
					yield* space.open({
						actor: OWNER,
						kind: "question",
						input: { questions: [{ question: `Question ${n}?` }], project: "loopback" },
					});
				}

				const first = yield* space.page("open", null, 50);
				expect(first.items).toHaveLength(50);
				const seen = new Set(first.items.map((ask) => ask.id));
				const end = first.items.at(-1);
				let cursor = first.more && end !== undefined ? askPosition(end, "open") : null;

				while (cursor !== null) {
					const next = yield* space.page("open", cursor, 50);

					for (const ask of next.items) {
						seen.add(ask.id);
					}

					const last = next.items.at(-1);
					cursor = next.more && last !== undefined ? askPosition(last, "open") : null;
				}

				expect(seen.size).toBe(101);
			}),
		30_000,
	);

	it.effect("runs a follow-up round trip in one ask", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "review", input: copy });

			const asked = yield* space.reply(
				ask.id,
				{
					outcome: "follow_up",
					question: "Why this tone?",
				},
				OWNER,
			);

			expect(asked.status).toBe("awaiting_agent");
			expect(yield* space.takeReply(ask.id, 0)).toMatchObject({
				reply: { outcome: "follow_up", question: "Why this tone?" },
			});
			const answered = yield* space.update({ askId: ask.id, message: "It matches the docs." });
			expect(answered).toMatchObject({ turn: 2, handsBack: true });
			expect(answered.ask.status).toBe("awaiting_human");
			const again = yield* space.update({ askId: ask.id, message: "It matches the docs." });
			expect(again).toMatchObject({ turn: 2, handsBack: true });
			expect(again.ask.thread).toHaveLength(2);
			const approved = yield* space.reply(ask.id, { outcome: "approved", version: 1 }, OWNER);
			expect(approved.status).toBe("closed");
			expect(approved.thread.map((entry) => entry.author)).toEqual(["human", "agent", "human"]);
		}),
	);

	it.effect("refuses a reply out of turn or after closing", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "review", input: copy });
			yield* space.reply(ask.id, { outcome: "follow_up", question: "Which page?" }, OWNER);
			expect(
				failureTag(
					yield* Effect.exit(space.reply(ask.id, { outcome: "approved", version: 1 }, OWNER)),
				),
			).toEqual(["NotYourTurn"]);
			yield* space.update({ askId: ask.id, message: "The home page." });
			yield* space.reply(ask.id, { outcome: "dismissed" }, OWNER);
			expect(
				failureTag(
					yield* Effect.exit(space.reply(ask.id, { outcome: "approved", version: 1 }, OWNER)),
				),
			).toEqual(["AskClosed"]);
			expect(
				failureTag(yield* Effect.exit(space.update({ askId: ask.id, message: "More." }))),
			).toEqual(["AskClosed"]);
			expect(failureTag(yield* Effect.exit(space.close(ask.id, "Stale.")))).toEqual(["AskClosed"]);
		}),
	);

	it.effect("refuses replies that do not fit the ask", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const question = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			const review = yield* space.open({ actor: OWNER, kind: "review", input: copy });

			const refused = (askId: string, reply: Parameters<typeof space.reply>[1]) =>
				Effect.map(Effect.exit(space.reply(askId, reply, OWNER)), failureTag);

			expect(
				yield* refused(question.id, {
					outcome: "answered",
					version: 1,
					answers: [{ question: "1", selected: ["Green"] }],
				}),
			).toEqual(["ReplyInvalid"]);
			expect(
				yield* refused(question.id, {
					outcome: "answered",
					version: 1,
					answers: [{ question: "1", selected: ["Red", "Blue"] }],
				}),
			).toEqual(["ReplyInvalid"]);
			expect(
				yield* refused(question.id, {
					outcome: "answered",
					version: 1,
					answers: [{ question: "1", selected: [], text: " " }],
				}),
			).toEqual(["ReplyInvalid"]);
			expect(yield* refused(question.id, { outcome: "approved", version: 1 })).toEqual([
				"ReplyInvalid",
			]);
			expect(
				yield* refused(review.id, {
					outcome: "answered",
					version: 1,
					answers: [{ question: "1", selected: [], text: "Hm" }],
				}),
			).toEqual(["ReplyInvalid"]);
			expect(
				(yield* space.reply(
					question.id,
					{
						outcome: "answered",
						version: 1,
						answers: [{ question: "1", selected: [], text: "Green, please" }],
					},
					OWNER,
				)).status,
			).toBe("closed");
		}),
	);

	it.effect("refuses an ask too large to keep, saying so", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const huge = { type: "markdown", text: "x".repeat(300 * 1024) } as const;

			const review = yield* Effect.flip(
				space.open({ actor: OWNER, kind: "review", input: { ...copy, content: [huge] } }),
			);

			expect(review).toHaveProperty("_tag", "ContentInvalid");
			expect(review).toMatchObject({
				reason: expect.stringMatching(/too large to show/),
			});

			const question = yield* Effect.flip(
				space.open({ actor: OWNER, kind: "question", input: { ...colour, context: huge.text } }),
			);

			expect(question).toHaveProperty("_tag", "ContentInvalid");
		}),
	);

	it.effect("keeps typed errors across the RPC boundary", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			expect(yield* Effect.flip(space.get("missing"))).toEqual(
				new AskNotFound({ askId: "missing" }),
			);
		}),
	);

	it.live("retry a call a restart refused, on a fresh stub, where running it twice is safe", () =>
		Effect.gen(function* () {
			const name = crypto.randomUUID();
			const stub = personStub(name, OWNER.id);
			const refusals: Array<Error> = [];
			const stubs: Array<number> = [];

			/** A stub to the store whose next call is refused with `refusals[0]`, when there is one. */
			const flaky = () => {
				stubs.push(stubs.length);

				return {
					call: (...[method, args, envelope]: Parameters<typeof stub.call>) => {
						const refusal = refusals.shift();

						return refusal === undefined
							? stub.call(method, args, envelope)
							: Promise.reject(refusal);
					},
				};
			};

			const space = personClient(flaky, {
				revision: REVISION,
				reader: OWNER_READER,
				store: { space: name, person: OWNER.id },
			});

			refusals.push(reset());
			const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			expect(stubs).toHaveLength(2);

			// A reply is not safe to send twice: a refused one is the caller's to resend.
			refusals.push(reset());
			const refused = yield* Effect.exit(space.reply(ask.id, { outcome: "dismissed" }, OWNER));
			expect(Exit.isFailure(refused) && Cause.hasDies(refused.cause)).toBe(true);
			expect((yield* space.get(ask.id)).status).toBe("awaiting_human");

			// An overloaded object is never retried, whatever the operation.
			refusals.push(Object.assign(reset(), { overloaded: true }));
			expect(Exit.isFailure(yield* Effect.exit(space.get(ask.id)))).toBe(true);
		}),
	);
});

/** A column of the ask's row, read from the space's storage. */
const columnOf = (stub: DurableObjectStub, askId: string, name: string) =>
	Effect.promise(() =>
		runInDurableObject(
			stub,
			(_object, state) =>
				state.storage.sql
					.exec<{ value: string | null }>(`SELECT ${name} AS value FROM asks WHERE id = ?`, askId)
					.one().value,
		),
	);

/** Sets a column of the ask's row in the space's storage. */
const setColumnOf = (stub: DurableObjectStub, askId: string, name: string, value: string | null) =>
	Effect.promise(() =>
		runInDurableObject(stub, (_object, state) => {
			state.storage.sql.exec(`UPDATE asks SET ${name} = ? WHERE id = ?`, value, askId);
		}),
	);

/** The space's storage alarm, as set. */
const alarmOf = (stub: DurableObjectStub) =>
	Effect.promise(() => runInDurableObject(stub, (_object, state) => state.storage.getAlarm()));

/** Whether the space shows an agent waiting on the ask. */
const waitingOn = (space: ReturnType<typeof fresh>["space"], askId: string) =>
	Effect.map(space.get(askId), (ask) => ask.waiting);

/** One of a task's checks as the core makes it, held: its look at the task, and its wait socket. */
const check = (stub: DurableObjectStub, space: ReturnType<typeof fresh>["space"], askId: string) =>
	Effect.gen(function* () {
		const state = yield* space.followTask(askId, 0, POLL_INTERVALS, true);
		const socket = yield* Effect.promise(() => waitOn(stub, askId));

		return { state, socket };
	});

describe("presence", () => {
	it.live(
		"shows a task's agent waiting while a check's socket is open, and tells the inbox once the last closes",
		() =>
			Effect.gen(function* () {
				const { stub, space } = fresh();
				const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });
				const inbox = yield* Effect.promise(() => connect(stub, space));
				const first = yield* check(stub, space, ask.id);
				expect(first.state.status).toBe("working");
				expect(yield* waitingOn(space, ask.id)).toBe(true);
				first.socket.socket.close(1000, "The agent stopped waiting.");
				expect(yield* eventually(() => Effect.map(waitingOn(space, ask.id), (on) => !on))).toBe(
					true,
				);
				// The snapshot, which code serves it, the wait's opening, and its close.
				const frames = yield* Effect.promise(() => inbox.until(4));
				expect(frames[1]).toMatchObject({ type: "version" });
				expect(frames[2]).toMatchObject({
					type: "ask.updated",
					ask: { id: ask.id, waiting: true },
				});
				expect(frames[3]).toMatchObject({
					type: "ask.updated",
					ask: { id: ask.id, waiting: false },
				});
				inbox.socket.close();
			}),
	);

	it.live("writes nothing and sets no alarm for a check that holds", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			const before = yield* alarmOf(stub);
			const first = yield* check(stub, space, ask.id);
			const second = yield* check(stub, space, ask.id);
			first.socket.socket.close(1000, "held");
			expect(yield* columnOf(stub, ask.id, "followed_until")).toBeNull();
			expect(yield* alarmOf(stub)).toBe(before);
			second.socket.socket.close(1000, "held");
		}),
	);

	it.live(
		"keeps a task's agent waiting from one check to the next while their sockets overlap, asleep or not",
		() =>
			Effect.gen(function* () {
				const { stub, space } = fresh();
				const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });
				const first = yield* check(stub, space, ask.id);
				const second = yield* check(stub, space, ask.id);
				first.socket.socket.close(1000, "held");
				yield* Effect.sleep("100 millis");
				expect(yield* waitingOn(space, ask.id)).toBe(true);
				yield* Effect.promise(() => evictDurableObject(stub));
				expect(yield* waitingOn(space, ask.id)).toBe(true);
				second.socket.socket.close(1000, "held");
			}),
	);

	it.live("shows an older edge's plain check waiting, with nothing written and no alarm set", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			const before = yield* alarmOf(stub);
			const inbox = yield* Effect.promise(() => connect(stub, space));
			yield* space.followTask(ask.id, 0, POLL_INTERVALS);
			expect(yield* waitingOn(space, ask.id)).toBe(true);
			expect(yield* columnOf(stub, ask.id, "followed_until")).toBeNull();
			expect(yield* alarmOf(stub)).toBe(before);
			inbox.socket.close();
		}),
	);

	it.live(
		"shows a thread waited on in the last ten minutes waiting after a restart drops its sockets, until its next check",
		() =>
			Effect.gen(function* () {
				const { stub, space } = fresh();
				const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });
				yield* check(stub, space, ask.id);
				yield* Effect.promise(() => evictDurableObject(stub, { webSockets: "close" }));
				expect(yield* waitingOn(space, ask.id)).toBe(true);
				const next = yield* check(stub, space, ask.id);
				expect(yield* waitingOn(space, ask.id)).toBe(true);
				next.socket.socket.close(1000, "The agent stopped waiting.");
				expect(yield* eventually(() => Effect.map(waitingOn(space, ask.id), (on) => !on))).toBe(
					true,
				);
			}),
	);

	it.live("shows no agent after a restart once its agent was seen to leave", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			const first = yield* check(stub, space, ask.id);
			first.socket.socket.close(1000, "The agent stopped waiting.");
			expect(yield* eventually(() => Effect.map(waitingOn(space, ask.id), (on) => !on))).toBe(true);
			yield* Effect.promise(() => evictDurableObject(stub, { webSockets: "close" }));
			expect(yield* waitingOn(space, ask.id)).toBe(false);
		}),
	);

	it.live("shows no agent after a restart on a thread no longer on the person's move", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			yield* check(stub, space, ask.id);
			yield* space.reply(ask.id, { outcome: "follow_up", question: "Why?" }, OWNER);
			yield* Effect.promise(() => evictDurableObject(stub, { webSockets: "close" }));
			expect(yield* waitingOn(space, ask.id)).toBe(false);
		}),
	);

	it.live("shows no agent after a restart on a thread last waited on over ten minutes ago", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			yield* check(stub, space, ask.id);
			const long = new Date(Date.now() - NOTE_WAITING_EVERY_MS - 1000).toISOString();
			yield* Effect.promise(() => evictDurableObject(stub, { webSockets: "close" }));
			yield* setColumnOf(stub, ask.id, "last_waited_at", long);
			yield* Effect.promise(() => evictDurableObject(stub));
			expect(yield* waitingOn(space, ask.id)).toBe(false);
		}),
	);

	it.live(
		"writes down an agent back on a thread it was seen to leave, so a restart shows it waiting",
		() =>
			Effect.gen(function* () {
				const { stub, space } = fresh();
				const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });
				const first = yield* check(stub, space, ask.id);
				first.socket.socket.close(1000, "The agent stopped waiting.");
				expect(yield* eventually(() => Effect.map(waitingOn(space, ask.id), (on) => !on))).toBe(
					true,
				);
				const left = yield* columnOf(stub, ask.id, "left_at");
				expect(left).not.toBeNull();
				yield* check(stub, space, ask.id);
				expect(yield* columnOf(stub, ask.id, "left_at")).toBeNull();
				yield* Effect.promise(() => evictDurableObject(stub, { webSockets: "close" }));
				expect(yield* waitingOn(space, ask.id)).toBe(true);
			}),
	);

	it.live(
		"shows no agent waiting on a thread a task opened until the task's first check opens its socket, restarted or not",
		() =>
			Effect.gen(function* () {
				const { stub, space } = fresh();

				const opened = yield* space.open({
					actor: OWNER,
					kind: "question",
					input: colour,
					asTask: true,
				});

				expect(yield* waitingOn(space, opened.id)).toBe(false);
				yield* Effect.promise(() => evictDurableObject(stub, { webSockets: "close" }));
				expect(yield* waitingOn(space, opened.id)).toBe(false);
				yield* check(stub, space, opened.id);
				expect(yield* waitingOn(space, opened.id)).toBe(true);
				// Its check wrote the agent down, so a restart that drops the socket still shows it waiting.
				yield* Effect.promise(() => evictDurableObject(stub, { webSockets: "close" }));
				expect(yield* waitingOn(space, opened.id)).toBe(true);
			}),
	);

	it.live(
		"moved onto this code, shows no agent waiting on a thread nothing waited on before it, and one waiting on a thread a task followed",
		() =>
			Effect.gen(function* () {
				const { stub, space } = fresh();
				const quiet = yield* space.open({ actor: OWNER, kind: "question", input: colour });
				const followed = yield* space.open({ actor: OWNER, kind: "review", input: copy });

				// As code before this kept them: no `left_at`, a task's following of one stored ahead, and no
				// backfill owed. Its newest migration was 0025, so none from 0026 on is on record: the
				// migrator runs only those above the newest it has run.
				yield* Effect.promise(() =>
					runInDurableObject(stub, (_object, state) => {
						state.storage.sql.exec("DROP TABLE session_projects");
						state.storage.sql.exec("ALTER TABLE asks DROP COLUMN left_at");
						state.storage.sql.exec(
							"UPDATE asks SET followed_until = ? WHERE id = ?",
							new Date(Date.now() + 60_000).toISOString(),
							followed.id,
						);
						// Owed again from 0026 on, 0027 and every one after it with it.
						state.storage.sql.exec(
							"DELETE FROM effect_sql_migrations WHERE migration_id >= (SELECT migration_id FROM effect_sql_migrations WHERE name = 'left_at')",
						);
						// It ran search's backfill at its start long since, and struck it off.
						state.storage.sql.exec("DELETE FROM owed_backfills WHERE name = 'ask_text'");
					}),
				);

				yield* Effect.promise(() => evictDurableObject(stub, { webSockets: "close" }));
				expect(yield* waitingOn(space, quiet.id)).toBe(false);
				expect(yield* waitingOn(space, followed.id)).toBe(true);
			}),
	);

	it.live(
		"shows no agent waiting on a thread handed back to the person until the agent's next check opens its socket",
		() =>
			Effect.gen(function* () {
				const { stub, space } = fresh();

				const ask = yield* space.open({
					actor: OWNER,
					kind: "question",
					input: colour,
					asTask: true,
				});

				const first = yield* check(stub, space, ask.id);
				yield* space.reply(ask.id, { outcome: "follow_up", question: "Why?" }, OWNER);
				yield* Effect.promise(() => first.socket.until(1));
				first.socket.socket.close(1000, "news");
				// The agent answers as a task, and goes before its next check.
				yield* space.update({ askId: ask.id, message: "Because it's warmer." });
				expect(yield* waitingOn(space, ask.id)).toBe(false);
				yield* Effect.promise(() => evictDurableObject(stub, { webSockets: "close" }));
				expect(yield* waitingOn(space, ask.id)).toBe(false);
				yield* check(stub, space, ask.id);
				expect(yield* waitingOn(space, ask.id)).toBe(true);
			}),
	);

	it.live(
		"shows no agent waiting on a thread a retry rejoins, until a check opens its socket",
		() =>
			Effect.gen(function* () {
				const { stub, space } = fresh();
				const opening = { actor: OWNER, kind: "question", input: colour, asTask: true } as const;
				const ask = yield* space.open(opening);
				// Its wait written down long enough ago that a rejoin writes it down again.
				yield* setColumnOf(
					stub,
					ask.id,
					"last_waited_at",
					new Date(Date.now() - 11 * 60_000).toISOString(),
				);
				expect((yield* space.open(opening)).id).toBe(ask.id);
				expect(yield* waitingOn(space, ask.id)).toBe(false);
			}),
	);

	it.live(
		"moved back onto this code after a rollback, shows no agent waiting on a thread code before this opened meanwhile",
		() =>
			Effect.gen(function* () {
				const { stub, space } = fresh();
				const opened = yield* space.open({ actor: OWNER, kind: "question", input: colour });

				// As code before this left it, rolled back: the thread it opened writes no `left_at`, and its
				// backfill of search's index was run and struck off.
				yield* Effect.promise(() =>
					runInDurableObject(stub, (_object, state) => {
						state.storage.sql.exec("UPDATE asks SET left_at = NULL WHERE id = ?", opened.id);
						state.storage.sql.exec("DELETE FROM owed_backfills WHERE name = 'ask_text'");
					}),
				);

				yield* Effect.promise(() => evictDurableObject(stub, { webSockets: "close" }));
				expect(yield* waitingOn(space, opened.id)).toBe(false);
			}),
	);

	it.live(
		"says until when it shows an agent waiting with no socket open: a lease's end, or the restart cover's, and no end while a socket is open",
		() =>
			Effect.gen(function* () {
				const { stub, space } = fresh();

				const ask = yield* space.open({
					actor: OWNER,
					kind: "question",
					input: colour,
					asTask: true,
				});

				const polled = Date.now();
				yield* space.followTask(ask.id, 0, POLL_INTERVALS);
				const leased = yield* space.get(ask.id);
				expect(leased.waiting).toBe(true);
				const leaseEnd = Date.parse(leased.waitingUntil ?? "");
				expect(leaseEnd - polled).toBeGreaterThanOrEqual(POLL_INTERVALS[0] + 10_000 - 50);
				expect(leaseEnd - polled).toBeLessThanOrEqual(POLL_INTERVALS[0] + 10_000 + 1000);

				const held = yield* check(stub, space, ask.id);
				const socketed = yield* space.get(ask.id);
				expect(socketed.waiting).toBe(true);
				expect(socketed).not.toHaveProperty("waitingUntil");

				yield* Effect.promise(() => evictDurableObject(stub, { webSockets: "close" }));
				const covered = yield* space.get(ask.id);
				const stamped = Date.parse((yield* columnOf(stub, ask.id, "last_waited_at")) ?? "");
				expect(covered.waiting).toBe(true);
				expect(covered.waitingUntil).toBe(new Date(stamped + NOTE_WAITING_EVERY_MS).toISOString());
				held.socket.socket.close();
			}),
	);

	it.live("shows no agent waiting on an update no task follows, as no call waits on it", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const input = { title: "Deployed", body: "The pilot is green.", project: "loopback" };
			const sent = yield* space.open({ actor: OWNER, kind: "update", input });
			expect(yield* waitingOn(space, sent.id)).toBe(false);
		}),
	);

	it.live("stops showing a task's agent once its check takes the reply", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			const first = yield* check(stub, space, ask.id);
			yield* space.reply(
				ask.id,
				{ outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
				OWNER,
			);
			yield* Effect.promise(() => first.socket.until(1));
			first.socket.socket.close(1000, "news");
			expect(yield* space.followTask(ask.id, 0, POLL_INTERVALS, true)).toMatchObject({
				status: "completed",
			});
			expect(yield* eventually(() => Effect.map(waitingOn(space, ask.id), (on) => !on))).toBe(true);
			expect(yield* columnOf(stub, ask.id, "left_at")).toBeNull();
		}),
	);
});

describe("retries", () => {
	it.effect("rejoin the ask a dropped call opened", () =>
		Effect.gen(function* () {
			const { space } = fresh();

			const first = yield* space.open({
				actor: OWNER,
				kind: "question",
				input: colour,
				client: "test 1.0",
			});

			const retried = yield* space.open({
				actor: OWNER,
				kind: "question",
				input: colour,
				client: "test 1.0",
			});

			expect(retried.id).toBe(first.id);

			const other = yield* space.open({
				actor: OWNER,
				kind: "question",
				input: colour,
				client: "other 2.0",
			});

			expect(other.id).not.toBe(first.id);
		}),
	);

	it.effect("are only ever the same person's: two people asking alike get an ask each", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const ada = { id: "person-1", name: "Ada" };
			const bea = { id: "person-2", name: "Bea" };
			const first = yield* space.open({ actor: ada, kind: "question", input: colour });
			const second = yield* space.open({ actor: bea, kind: "question", input: colour });
			expect(second.id).not.toBe(first.id);
			expect(first.raisedBy).toEqual(ada);
			expect(second.raisedBy).toEqual(bea);

			// The store's person answers, as the call's reader: a reply names who gave it.
			const answered = yield* space.reply(
				second.id,
				{ outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
				OWNER,
			);

			expect(answered.thread).toMatchObject([{ author: "human", by: OWNER }]);
		}),
	);

	it.effect("collect a reply given while no agent was listening", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const first = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			yield* space.reply(
				first.id,
				{ outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
				OWNER,
			);
			const retried = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			expect(retried.id).toBe(first.id);
			const handed = yield* space.takeReply(retried.id, 0);
			expect(handed).toMatchObject({
				reply: { outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
			});
			// Until the agent takes the reply, asking again is still a retry.
			expect((yield* space.open({ actor: OWNER, kind: "question", input: colour })).id).toBe(
				first.id,
			);
			yield* space.markDelivered(retried.id, handed?.seq ?? 0);
			const asked = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			expect(asked.id).not.toBe(first.id);
		}),
	);

	it.effect(
		"rejoin for an hour after the last wait, however long before it its stamp was written",
		() =>
			Effect.gen(function* () {
				const name = crypto.randomUUID();
				const space = personClientFor(name, OWNER.id);
				const asked = { actor: OWNER, kind: "question", input: colour } as const;
				const start = Date.now();
				holdWorkspace(name, start);
				const first = yield* space.open(asked);
				// A retry nine minutes on waits on it too, too soon after the stamp to write another.
				holdWorkspace(name, start + 9 * 60_000);
				expect((yield* space.open(asked)).id).toBe(first.id);
				// Within the hour of that wait, though more than an hour after the stamp.
				holdWorkspace(name, start + 9 * 60_000 + REATTACH_WINDOW_MS - 60_000);
				expect((yield* space.open(asked)).id).toBe(first.id);
			}),
	);

	it.effect("open a fresh ask once the window has passed", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			const first = yield* space.open({ actor: OWNER, kind: "question", input: colour });

			// Its stamp lags the last wait by less than the time between stamps, so the window runs on
			// from the stamp by that much.
			const stale = new Date(
				Date.now() - REATTACH_WINDOW_MS - NOTE_WAITING_EVERY_MS - 1000,
			).toISOString();

			yield* Effect.promise(() =>
				runInDurableObject(stub, (_object, state) => {
					state.storage.sql.exec("UPDATE asks SET last_waited_at = ?", stale);
				}),
			);

			const later = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			expect(later.id).not.toBe(first.id);
		}),
	);
});

/** Every ask the space holds, open or closed, by id. */
const asksIn = (space: ReturnType<typeof fresh>["space"]) =>
	Effect.map(listed(space), (snapshot) =>
		[...snapshot.open, ...snapshot.recent].map((ask) => ask.id).toSorted(),
	);

describe("a call that may only continue", () => {
	it.effect("rejoins the ask a dropped call opened, as any call does", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const first = yield* space.open({ actor: OWNER, kind: "question", input: colour });

			const rejoined = yield* space.open({
				actor: OWNER,
				kind: "question",
				input: colour,
				mode: "continue",
			});

			expect(rejoined.id).toBe(first.id);
			expect(yield* asksIn(space)).toEqual([first.id]);
		}),
	);

	it.effect("opens no new ask of any kind, and writes nothing", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const before = yield* space.open({ actor: OWNER, kind: "question", input: colour });

			const opening: ReadonlyArray<OpenRequest> = [
				{
					actor: OWNER,
					kind: "question",
					input: { ...colour, questions: [{ question: "Something new?" }] },
				},
				{ actor: OWNER, kind: "review", input: copy },
			];

			for (const request of opening) {
				const exit = yield* Effect.exit(space.open({ ...request, mode: "continue" }));
				expect(failureTag(exit), request.kind).toEqual(["NotOpened"]);
			}

			expect(yield* asksIn(space)).toEqual([before.id]);
		}),
	);

	it.effect(
		"opens no new review after the person asked changes on one: its next round is update_ask",
		() =>
			Effect.gen(function* () {
				const { space } = fresh();
				const first = yield* space.open({ actor: OWNER, kind: "review", input: copy });
				yield* space.reply(
					first.id,
					{ outcome: "changes_requested", version: 1, comment: "Warmer." },
					OWNER,
				);

				const exit = yield* Effect.exit(
					space.open({
						actor: OWNER,
						kind: "review",
						input: { ...copy, title: "Warmer copy" },
						mode: "continue",
					}),
				);

				expect(failureTag(exit)).toEqual(["NotOpened"]);
				expect(yield* asksIn(space)).toEqual([first.id]);
				// The next round is the same review's next version, which no wall refuses.
				const next = yield* space.update({ askId: first.id, title: "Warmer copy" });
				expect(next).toMatchObject({
					handsBack: true,
					ask: { version: 2, status: "awaiting_human" },
				});
			}),
	);
});

describe("uploads", () => {
	it.effect("issue single-use tickets for the declared type", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const ticket = yield* space.createUpload("image/png");
			expect(failureTag(yield* Effect.exit(space.claimUpload(ticket.token, "image/jpeg")))).toEqual(
				["UploadRejected"],
			);
			expect(failureTag(yield* Effect.exit(space.claimUpload("not-a-token", "image/png")))).toEqual(
				["UploadNotFound"],
			);
			const claimed = yield* space.claimUpload(ticket.token, "image/png; charset=binary");
			expect(claimed.uploadId).toBe(ticket.uploadId);
			expect(failureTag(yield* Effect.exit(space.claimUpload(ticket.token, "image/png")))).toEqual([
				"UploadExpired",
			]);
			expect(failureTag(yield* Effect.exit(space.findUpload(ticket.uploadId)))).toEqual([
				"UploadNotFound",
			]);
			yield* space.completeUpload(ticket.uploadId, 1234);
			expect(yield* space.findUpload(ticket.uploadId)).toEqual({
				uploadId: ticket.uploadId,
				contentType: "image/png",
				size: 1234,
			});
		}),
	);

	it.effect("refuse an expired ticket", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			const ticket = yield* space.createUpload("image/webp");
			yield* Effect.promise(() =>
				runInDurableObject(stub, (_object, state) => {
					state.storage.sql.exec("UPDATE uploads SET expires_at = ?", new Date(0).toISOString());
				}),
			);
			expect(failureTag(yield* Effect.exit(space.claimUpload(ticket.token, "image/webp")))).toEqual(
				["UploadExpired"],
			);
		}),
	);

	it.effect("are the only images a review may show", () =>
		Effect.gen(function* () {
			const { space } = fresh();

			const shot: ReviewInput = {
				title: "Screenshot",
				content: [{ type: "image", uploadId: "nope" }],
				project: "loopback",
			};

			expect(
				failureTag(yield* Effect.exit(space.open({ actor: OWNER, kind: "review", input: shot }))),
			).toEqual(["ContentInvalid"]);
			const ticket = yield* space.createUpload("image/png");
			yield* space.claimUpload(ticket.token, "image/png");
			yield* space.completeUpload(ticket.uploadId, 10);

			const ask = yield* space.open({
				actor: OWNER,
				kind: "review",
				input: { ...shot, content: [{ type: "image", uploadId: ticket.uploadId }] },
			});

			expect(ask.kind).toBe("review");
		}),
	);
});

describe("event socket", () => {
	it.live("sends a snapshot, then every change", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			const existing = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			const { socket, until } = yield* Effect.promise(() => connect(stub, space));
			const [first] = yield* Effect.promise(() => until(1));
			expect(first).toMatchObject({ type: "snapshot", snapshot: { open: [{ id: existing.id }] } });

			const review = yield* space.open({ actor: OWNER, kind: "review", input: copy });
			const waiter = yield* Effect.promise(() => waitOn(stub, review.id));
			yield* space.reply(
				review.id,
				{ outcome: "changes_requested", version: 1, comment: "Shorter." },
				OWNER,
			);
			yield* Effect.promise(() => waiter.until(1));

			const frames = yield* Effect.promise(() => until(5));
			// Which code serves it comes right after the snapshot, then the changes.
			expect(frames.slice(1, 5).map((frame) => frame.type)).toEqual([
				"version",
				"ask.opened",
				"ask.updated",
				"ask.updated",
			]);
			expect(frames[2]).toMatchObject({ ask: { id: review.id, status: "awaiting_human" } });
			expect(frames[3]).toMatchObject({ ask: { id: review.id, waiting: true } });
			// A request for changes hands the move to the agent.
			expect(frames[4]).toMatchObject({ ask: { id: review.id, status: "awaiting_agent" } });
			socket.close();
			waiter.socket.close();
		}),
	);

	it.effect("refuses anything but an upgrade", () =>
		Effect.gen(function* () {
			const { stub } = fresh();
			const response = yield* Effect.promise(() => stub.fetch("http://space/events"));
			expect(response.status).toBe(426);
		}),
	);
});

describe("an ask on the agent's move", () => {
	it.effect(
		"lets questions and reviews be dismissed on the agent's move too, and nothing else",
		() =>
			Effect.gen(function* () {
				const { space } = fresh();

				for (const opening of [
					{ actor: OWNER, kind: "review", input: copy } as const,
					{ actor: OWNER, kind: "question", input: colour } as const,
				]) {
					const ask = yield* space.open(opening);
					yield* space.reply(ask.id, { outcome: "follow_up", question: "Why?" }, OWNER);

					const again = yield* Effect.exit(
						space.reply(ask.id, { outcome: "follow_up", question: "And?" }, OWNER),
					);

					expect(failureTag(again)).toEqual(["NotYourTurn"]);
					const dismissed = yield* space.reply(ask.id, { outcome: "dismissed" }, OWNER);
					expect(dismissed.status).toBe("closed");
					// The agent's move on it now meets the close.
					const moved = yield* Effect.exit(space.update({ askId: ask.id, message: "Because." }));
					expect(failureTag(moved)).toEqual(["AskClosed"]);
				}
			}),
	);

	it.effect("hands over replies the person sent before dismissing, then the dismissal", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "review", input: copy });
			const asked = { outcome: "changes_requested", version: 1, comment: "Warmer." } as const;
			yield* space.reply(ask.id, asked, OWNER);
			yield* space.reply(ask.id, { outcome: "dismissed" }, OWNER);
			const first = yield* space.takeReply(ask.id, 0);
			expect(first).toMatchObject({ reply: asked });
			yield* space.markDelivered(ask.id, first?.seq ?? 0);
			expect(yield* space.takeReply(ask.id, 0)).toMatchObject({ reply: { outcome: "dismissed" } });
		}),
	);
});

/**
 * What a person's store holds alone, its asks, their marks and uploads, its relay to the
 * workspace's store and its outbox, each by its service: one store's runtime provides each, and the
 * other's none.
 */
const personsOwn: ReadonlyArray<readonly [string, Effect.Effect<unknown, never, unknown>]> = [
	["AskStore", AskStore],
	["MarkStore", MarkStore],
	["UploadStore", UploadStore],
	["RelayStore", RelayStore],
	["OutboxStore", OutboxStore],
];

describe("what each kind of store runs with", () => {
	it("gives a person's store its asks, marks, uploads, relay and outbox", async () => {
		const name = crypto.randomUUID();
		// Its first call makes it learn whose it is, as every store does before it serves anything.
		await Effect.runPromise(personClientFor(name, OWNER.id).page("open", null, 1));

		for (const [, service] of personsOwn) {
			// oxlint-disable-next-line no-await-in-loop -- each runs in the store once the one before it has, so a failure names the service it was for
			await expect(inStore(personStub(name, OWNER.id), OWNER.id, service)).resolves.toBeDefined();
		}
	});

	it("gives the workspace's store none of them, so nothing it runs reaches a person's asks", async () => {
		const name = crypto.randomUUID();

		for (const [label, service] of personsOwn) {
			// oxlint-disable-next-line no-await-in-loop -- each runs in the store once the one before it has, so a failure names the service it was for
			const exit = await inStore(workspaceStub(name), OWNER.id, Effect.exit(service));
			expect(Exit.hasDies(exit), label).toBe(true);
		}
	});
});
