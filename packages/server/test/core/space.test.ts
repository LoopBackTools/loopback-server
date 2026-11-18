import {
	askPosition,
	type BriefingInput,
	type PointReply,
	type QuestionInput,
	type Reply,
	type ReviewInput,
	type ServerEvent,
} from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { describe, expect, it } from "@effect/vitest";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { Cause, Effect, Exit } from "effect";
import { REATTACH_WINDOW_MS } from "../../src/core/domain/ask.ts";
import { AskNotFound } from "../../src/core/domain/errors.ts";
import type { OpenRequest } from "../../src/core/space/operations.ts";
import { personClient } from "../../src/core/space/rpc.ts";
import { POLL_INTERVALS } from "../../src/core/domain/polling.ts";
import { personClientFor, personStub } from "./stores.ts";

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
		? exit.cause.reasons.flatMap((reason) => (reason._tag === "Fail" ? [reason.error._tag] : []))
		: [];

/** The frames a socket the test holds has received, and a wait for the next of them. */
const framesOf = <F>(socket: WebSocket, read: (data: string) => F) => {
	const frames: F[] = [];
	const listeners = new Set<() => void>();
	socket.addEventListener("message", (event) => {
		frames.push(read(String(event.data)));
		for (const listener of listeners) listener();
	});
	socket.accept();
	/** Resolves once `count` frames have arrived. */
	const until = (count: number) =>
		new Promise<F[]>((resolve) => {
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
	const { secret } = await Effect.runPromise(space.issueTicket(OWNER.id));
	const response = await stub.fetch(`http://space/events?ticket=${encodeURIComponent(secret)}`, {
		headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": "loopback.v1" },
	});
	expect(response.status).toBe(101);
	expect(response.headers.get("Sec-WebSocket-Protocol")).toBe("loopback.v1");
	if (response.webSocket === null) throw new Error("no socket");
	return framesOf(response.webSocket, (data) => JSON.parse(data) as ServerEvent);
};

/** An agent's wait on one turn of an ask, as the Worker holds it: the space's answer to the upgrade. */
const upgradeWait = (stub: DurableObjectStub, askId: string, afterSeq = 0) =>
	stub.fetch(`http://space/wait/${askId}/${afterSeq}`, { headers: { Upgrade: "websocket" } });

/** An agent's wait on one turn of an ask, open. */
const waitOn = async (stub: DurableObjectStub, askId: string, afterSeq = 0) => {
	const response = await upgradeWait(stub, askId, afterSeq);
	expect(response.status).toBe(101);
	if (response.webSocket === null) throw new Error("no socket");
	return framesOf(response.webSocket, (data) => data);
};

/** Polls until `check` holds, for up to `ms`. */
const eventually = (check: () => Effect.Effect<boolean, unknown>, ms = 1_000) =>
	Effect.gen(function* () {
		const until = Date.now() + ms;
		while (!(yield* check())) {
			if (Date.now() > until) return false;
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
			yield* space.reply(ask.id, { outcome: "approved", note: "Ship it" }, OWNER);
			expect(yield* Effect.promise(() => waiter.until(1))).toEqual(["reply"]);
			expect(yield* space.takeReply(ask.id, 0)).toEqual({
				askId: ask.id,
				reply: { outcome: "approved", note: "Ship it" },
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
			yield* space.reply(ask.id, { outcome: "approved" }, OWNER);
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
					for (const ask of next.items) seen.add(ask.id);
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
			const approved = yield* space.reply(ask.id, { outcome: "approved" }, OWNER);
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
				failureTag(yield* Effect.exit(space.reply(ask.id, { outcome: "approved" }, OWNER))),
			).toEqual(["NotYourTurn"]);
			yield* space.update({ askId: ask.id, message: "The home page." });
			yield* space.reply(ask.id, { outcome: "dismissed" }, OWNER);
			expect(
				failureTag(yield* Effect.exit(space.reply(ask.id, { outcome: "approved" }, OWNER))),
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
			expect(yield* refused(question.id, { outcome: "approved" })).toEqual(["ReplyInvalid"]);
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
			expect(review).toMatchObject({
				_tag: "ContentInvalid",
				reason: expect.stringMatching(/too large to show/),
			});
			const question = yield* Effect.flip(
				space.open({ actor: OWNER, kind: "question", input: { ...colour, context: huge.text } }),
			);
			expect(question).toMatchObject({ _tag: "ContentInvalid" });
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
			const refusals: Error[] = [];
			const stubs: number[] = [];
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
			const reset = () =>
				Object.assign(new Error("Durable Object reset because its code was updated."), {
					retryable: true,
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

describe("presence", () => {
	/** When the space holds an ask followed until, read from its storage. */
	const followedUntil = (stub: DurableObjectStub, askId: string) =>
		Effect.promise(() =>
			runInDurableObject(
				stub,
				(_object, state) =>
					state.storage.sql
						.exec<{ followed_until: string | null }>(
							"SELECT followed_until FROM asks WHERE id = ?",
							askId,
						)
						.one().followed_until,
			),
		);
	const followUntil = (stub: DurableObjectStub, askId: string, at: number) =>
		Effect.promise(() =>
			runInDurableObject(stub, (_object, state) => {
				state.storage.sql.exec(
					"UPDATE asks SET followed_until = ? WHERE id = ?",
					new Date(at).toISOString(),
					askId,
				);
			}),
		);

	it.live("shows a task followed until its grace passes, then tells the inbox", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			const inbox = yield* Effect.promise(() => connect(stub, space));
			yield* space.followTask(ask.id, 0, POLL_INTERVALS);
			expect((yield* space.get(ask.id)).waiting).toBe(true);
			yield* followUntil(stub, ask.id, Date.now() - 1_000);
			// The store still holds the poll's lease, which a stored end in the past does not end: it
			// ends once the store has restarted and goes by what it stored.
			yield* Effect.promise(() => evictDurableObject(stub));
			expect(yield* Effect.promise(() => runDurableObjectAlarm(stub))).toBe(true);
			expect((yield* space.get(ask.id)).waiting).toBe(false);
			expect(inbox.frames.at(-1)).toMatchObject({
				type: "ask.updated",
				ask: { id: ask.id, waiting: false },
			});
			inbox.socket.close();
		}),
	);

	it.live("writes followed_until at most once for two quick polls", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			yield* space.followTask(ask.id, 0, POLL_INTERVALS);
			const first = yield* followedUntil(stub, ask.id);
			expect(first).not.toBeNull();
			yield* Effect.sleep("10 millis");
			yield* space.followTask(ask.id, 0, POLL_INTERVALS);
			expect(yield* followedUntil(stub, ask.id)).toBe(first);
		}),
	);

	it.live("stops showing a task's agent once its poll takes the reply", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			yield* space.followTask(ask.id, 0, POLL_INTERVALS);
			yield* space.reply(
				ask.id,
				{ outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
				OWNER,
			);
			expect(yield* space.followTask(ask.id, 0, POLL_INTERVALS)).toMatchObject({
				status: "completed",
			});
			expect((yield* space.get(ask.id)).waiting).toBe(false);
		}),
	);

	it.live("keeps a task followed across hibernation", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			yield* space.followTask(ask.id, 0, POLL_INTERVALS);
			yield* Effect.promise(() => evictDurableObject(stub));
			expect((yield* space.get(ask.id)).waiting).toBe(true);
		}),
	);

	it.live("shows a task polled every 30 s as followed between polls", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			const polledAt = Date.now();
			yield* space.followTask(ask.id, 0, [30_000, 30_000, 30_000]);
			const until = Date.parse((yield* followedUntil(stub, ask.id)) ?? "");
			// Followed past the next poll, 30 s on, with room for it to be late.
			expect(until - polledAt).toBeGreaterThanOrEqual(39_000);
			yield* followUntil(stub, ask.id, Date.now() + 9_000);
			expect((yield* space.get(ask.id)).waiting).toBe(true);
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
			const answered = yield* space.reply(
				second.id,
				{ outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
				ada,
			);
			expect(answered.thread).toMatchObject([{ author: "human", by: ada }]);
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

	it.effect("open a fresh ask once the window has passed", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			const first = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			const stale = new Date(Date.now() - REATTACH_WINDOW_MS - 1000).toISOString();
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

describe("a call that may only continue", () => {
	/** Every ask the space holds, open or closed, by id. */
	const asksIn = (space: ReturnType<typeof fresh>["space"]) =>
		Effect.map(listed(space), (snapshot) =>
			[...snapshot.open, ...snapshot.recent].map((ask) => ask.id).toSorted(),
		);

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
			const opening: readonly OpenRequest[] = [
				{
					actor: OWNER,
					kind: "question",
					input: { ...colour, questions: [{ question: "Something new?" }] },
				},
				{ actor: OWNER, kind: "review", input: copy },
				{
					actor: OWNER,
					kind: "briefing",
					input: { title: "New", sections: [{ points: [{ title: "One" }] }], project: "x" },
				},
			];
			for (const request of opening) {
				const exit = yield* Effect.exit(space.open({ ...request, mode: "continue" }));
				expect(failureTag(exit), request.kind).toEqual(["NotOpened"]);
			}
			expect(yield* asksIn(space)).toEqual([before.id]);
		}),
	);

	it.effect("revises a review the person asked changes on, once", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const first = yield* space.open({ actor: OWNER, kind: "review", input: copy });
			yield* space.reply(first.id, { outcome: "changes_requested", feedback: "Warmer." }, OWNER);
			const revision = { ...copy, title: "Warmer copy", revises: first.id };
			const revised = yield* space.open({
				actor: OWNER,
				kind: "review",
				input: revision,
				mode: "continue",
			});
			expect(revised).toMatchObject({
				kind: "review",
				revises: first.id,
				status: "awaiting_human",
			});
			// The same call again rejoins the revision.
			const rejoined = yield* space.open({
				actor: OWNER,
				kind: "review",
				input: revision,
				mode: "continue",
			});
			expect(rejoined.id).toBe(revised.id);
			// Another revision of the same request for changes would be a new ask.
			const again = yield* Effect.exit(
				space.open({
					actor: OWNER,
					kind: "review",
					input: { ...revision, title: "Warmer still" },
					mode: "continue",
				}),
			);
			expect(failureTag(again)).toEqual(["NotOpened"]);
			expect(yield* asksIn(space)).toEqual([first.id, revised.id].toSorted());
		}),
	);

	it.effect(
		"opens no revision of a review no one asked changes on, of someone else's, or of nothing",
		() =>
			Effect.gen(function* () {
				const { space } = fresh();
				const approved = yield* space.open({ actor: OWNER, kind: "review", input: copy });
				yield* space.reply(approved.id, { outcome: "approved" }, OWNER);
				const open = yield* space.open({
					actor: OWNER,
					kind: "review",
					input: { ...copy, title: "Still open" },
				});
				const theirs = yield* space.open({
					actor: { id: "person-2" },
					kind: "review",
					input: { ...copy, title: "Theirs" },
				});
				yield* space.reply(theirs.id, { outcome: "changes_requested", feedback: "No." }, OWNER);
				const question = yield* space.open({ actor: OWNER, kind: "question", input: colour });
				const before = yield* asksIn(space);
				for (const revises of [approved.id, open.id, theirs.id, question.id, "missing"]) {
					const exit = yield* Effect.exit(
						space.open({
							actor: OWNER,
							kind: "review",
							input: { ...copy, title: `Revising ${revises}`, revises },
							mode: "continue",
						}),
					);
					expect(failureTag(exit), revises).toEqual(["NotOpened"]);
				}
				expect(yield* asksIn(space)).toEqual(before);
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
			yield* space.reply(review.id, { outcome: "changes_requested", feedback: "Shorter." }, OWNER);
			yield* Effect.promise(() => waiter.until(1));

			const frames = yield* Effect.promise(() => until(4));
			expect(frames.slice(1, 4).map((frame) => frame.type)).toEqual([
				"ask.opened",
				"ask.updated",
				"ask.updated",
			]);
			expect(frames[1]).toMatchObject({ ask: { id: review.id, status: "awaiting_human" } });
			expect(frames[2]).toMatchObject({ ask: { id: review.id, waiting: true } });
			expect(frames[3]).toMatchObject({ ask: { id: review.id, status: "closed" } });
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

describe("briefings", () => {
	const migration: BriefingInput = {
		title: "What the migration changes",
		sections: [
			{
				title: "Storage",
				points: [{ title: "Sessions move to D1" }, { title: "R2 keeps images" }],
			},
			{ points: [{ title: "Tokens are hashed at rest" }] },
		],
		project: "loopback",
	};

	const responded = (...points: PointReply[]): Reply => ({ outcome: "responded", points });

	/** The error a failed call ended with, so a test can read its reason. */
	const failureOf = <A, E>(exit: Exit.Exit<A, E>): E | undefined =>
		Exit.isFailure(exit)
			? exit.cause.reasons.flatMap((reason) => (reason._tag === "Fail" ? [reason.error] : []))[0]
			: undefined;

	/** A briefing the person has written on point 1 of, so the agent owes an answer there. */
	const owing = Effect.fnUntraced(function* (space: ReturnType<typeof fresh>["space"]) {
		const ask = yield* space.open({ actor: OWNER, kind: "briefing", input: migration });
		yield* space.reply(ask.id, responded({ point: "1", text: "Why D1?" }), OWNER);
		return ask;
	});

	it.effect("opens a briefing with its points numbered", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "briefing", input: migration });
			expect(ask).toMatchObject({ kind: "briefing", status: "awaiting_human", thread: [] });
			expect(
				ask.kind === "briefing" && ask.prompt.sections.map((s) => s.points.map((p) => p.id)),
			).toEqual([["1", "2"], ["3"]]);
		}),
	);

	it.effect("refuses more than fifty points", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const points = Array.from({ length: 51 }, (_, n) => ({ title: `Point ${n}` }));
			const exit = yield* Effect.exit(
				space.open({
					actor: OWNER,
					kind: "briefing",
					input: {
						...migration,
						sections: [{ points: points.slice(0, 30) }, { points: points.slice(30) }],
					},
				}),
			);
			expect(failureTag(exit)).toEqual(["ContentInvalid"]);
		}),
	);

	it.effect("refuses an image it does not hold, in a point or an answer", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const image = [{ type: "image" as const, uploadId: "nowhere" }];
			const opened = yield* Effect.exit(
				space.open({
					actor: OWNER,
					kind: "briefing",
					input: { ...migration, sections: [{ points: [{ title: "See", content: image }] }] },
				}),
			);
			expect(failureTag(opened)).toEqual(["ContentInvalid"]);
			const ask = yield* owing(space);
			const answered = yield* Effect.exit(
				space.answerBriefing({
					askId: ask.id,
					answers: [{ point: "1", answer: "See.", points: [{ title: "This", content: image }] }],
				}),
			);
			expect(failureTag(answered)).toEqual(["ContentInvalid"]);
		}),
	);

	it.effect(
		"hands the move to the agent when a reply owes an answer, and back when it is answered",
		() =>
			Effect.gen(function* () {
				const { space } = fresh();
				const ask = yield* space.open({ actor: OWNER, kind: "briefing", input: migration });
				const replied = yield* space.reply(
					ask.id,
					responded({ point: "1", text: "Why D1?" }, { point: "2", resolved: true }),
					OWNER,
				);
				expect(replied.status).toBe("awaiting_agent");
				const { ask: answered } = yield* space.answerBriefing({
					askId: ask.id,
					answers: [
						{ point: "1", answer: "Queries.", points: [{ title: "Counting sessions" }] },
						{ point: "3", answer: "With SHA-256." },
					],
				});
				expect(answered.status).toBe("awaiting_human");
				expect(
					answered.thread.map((entry) => (entry.author === "agent" ? entry.point : "human")),
				).toEqual(["human", "1", "3"]);
				const [, first] = answered.thread;
				expect(first?.author === "agent" && first.points).toEqual([
					{ id: "1.1", title: "Counting sessions" },
				]);
			}),
	);

	it.effect("closes once every point is resolved", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const ask = yield* owing(space);
			yield* space.answerBriefing({ askId: ask.id, answers: [{ point: "1", answer: "Queries." }] });
			const closing = responded(
				{ point: "1", text: "Makes sense", resolved: true },
				{ point: "2", resolved: true },
				{ point: "3", resolved: true },
			);
			const closed = yield* space.reply(ask.id, closing, OWNER);
			expect(closed.status).toBe("closed");
			expect(closed.closedAt).toBeDefined();
			expect(yield* space.takeReply(ask.id, 0)).toMatchObject({ reply: closing });
		}),
	);

	it.effect("refuses a reply with nothing owed that leaves it open", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "briefing", input: migration });
			const exit = yield* Effect.exit(
				space.reply(ask.id, responded({ point: "2", resolved: true }), OWNER),
			);
			expect(failureTag(exit)).toEqual(["ReplyInvalid"]);
		}),
	);

	it.effect("refuses whitespace as words", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "briefing", input: migration });
			const exit = yield* Effect.exit(
				space.reply(ask.id, responded({ point: "1", text: "   " }), OWNER),
			);
			expect(failureTag(exit)).toEqual(["ReplyInvalid"]);
		}),
	);

	it.effect("refuses an answer that leaves out an owed point, naming it", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const ask = yield* owing(space);
			const exit = yield* Effect.exit(
				space.answerBriefing({ askId: ask.id, answers: [{ point: "2", answer: "Unasked." }] }),
			);
			expect(failureOf(exit)).toMatchObject({
				_tag: "ContentInvalid",
				reason: "Answer every point the person wrote on: 1 is missing.",
			});
		}),
	);

	it.effect("records a retried answer once", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const ask = yield* owing(space);
			const move = {
				askId: ask.id,
				answers: [{ point: "1", answer: "Queries.", points: [{ title: "Counting sessions" }] }],
			};
			const first = yield* space.answerBriefing(move);
			const again = yield* space.answerBriefing(move);
			expect(again.ask.thread).toEqual(first.ask.thread);
			expect(again.turn).toBe(first.turn);
		}),
	);

	it.effect(
		"rejoins a retried answer once the person has replied again, and hands that reply over",
		() =>
			Effect.gen(function* () {
				const { space } = fresh();
				const ask = yield* owing(space);
				const move = {
					askId: ask.id,
					answers: [{ point: "1", answer: "Queries.", points: [{ title: "Counting sessions" }] }],
				};
				const first = yield* space.answerBriefing(move);
				yield* space.reply(ask.id, responded({ point: "1", text: "Which queries?" }), OWNER);
				const again = yield* space.answerBriefing(move);
				expect(again.turn).toBe(first.turn);
				expect(again.ask.thread).toHaveLength(first.ask.thread.length + 1);
				expect(yield* space.takeReply(ask.id, 0)).toMatchObject({
					reply: responded({ point: "1", text: "Which queries?" }),
				});
			}),
	);

	it.effect("takes the same answer after a delivered reply for a new move, not a retry", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const ask = yield* owing(space);
			const move = { askId: ask.id, answers: [{ point: "1", answer: "Queries." }] };
			yield* space.answerBriefing(move);
			yield* space.reply(ask.id, responded({ point: "1", text: "Which queries?" }), OWNER);
			const delivered = yield* space.takeReply(ask.id, 0);
			yield* space.markDelivered(ask.id, delivered?.seq ?? 0);
			yield* space.reply(ask.id, { outcome: "dismissed" }, OWNER);
			const exit = yield* Effect.exit(space.answerBriefing(move));
			expect(failureTag(exit)).toEqual(["AskClosed"]);
		}),
	);

	it.effect("rejoins a retried answer whose briefing the person then closed", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const ask = yield* owing(space);
			const move = { askId: ask.id, answers: [{ point: "1", answer: "Queries." }] };
			const first = yield* space.answerBriefing(move);
			const closing = responded(
				{ point: "1", resolved: true },
				{ point: "2", resolved: true },
				{ point: "3", resolved: true },
			);
			yield* space.reply(ask.id, closing, OWNER);
			const again = yield* space.answerBriefing(move);
			expect(again.turn).toBe(first.turn);
			expect(yield* space.takeReply(ask.id, 0)).toMatchObject({ reply: closing });
		}),
	);

	it.effect(
		"lets the person dismiss it during the agent's move, and refuses the answer after",
		() =>
			Effect.gen(function* () {
				const { space } = fresh();
				const ask = yield* owing(space);
				const dismissed = yield* space.reply(ask.id, { outcome: "dismissed" }, OWNER);
				expect(dismissed.status).toBe("closed");
				const exit = yield* Effect.exit(
					space.answerBriefing({ askId: ask.id, answers: [{ point: "1", answer: "Too late." }] }),
				);
				expect(failureTag(exit)).toEqual(["AskClosed"]);
			}),
	);

	it.effect("keeps questions and reviews to today's turn rule", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			for (const opening of [
				{ actor: OWNER, kind: "review", input: copy } as const,
				{ actor: OWNER, kind: "question", input: colour } as const,
			]) {
				const ask = yield* space.open(opening);
				yield* space.reply(ask.id, { outcome: "follow_up", question: "Why?" }, OWNER);
				const exit = yield* Effect.exit(space.reply(ask.id, { outcome: "dismissed" }, OWNER));
				expect(failureTag(exit)).toEqual(["NotYourTurn"]);
			}
		}),
	);

	it.effect("hands over replies the person sent before dismissing, then the dismissal", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const ask = yield* owing(space);
			yield* space.reply(ask.id, { outcome: "dismissed" }, OWNER);
			const first = yield* space.takeReply(ask.id, 0);
			expect(first).toMatchObject({ reply: responded({ point: "1", text: "Why D1?" }) });
			yield* space.markDelivered(ask.id, first?.seq ?? 0);
			expect(yield* space.takeReply(ask.id, 0)).toMatchObject({ reply: { outcome: "dismissed" } });
		}),
	);

	it.effect("refuses a briefing too large to keep, advising it as a briefing", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const huge = "x".repeat(300 * 1024);
			const refused = yield* Effect.flip(
				space.open({
					actor: OWNER,
					kind: "briefing",
					input: { ...migration, sections: [{ points: [{ title: "Big", detail: huge }] }] },
				}),
			);
			expect(refused).toMatchObject({
				_tag: "ContentInvalid",
				reason: expect.stringMatching(/too large to show.*split it into several briefings/),
			});
		}),
	);

	it.effect("tells the agent answer_briefing is for briefings only", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			const refused = yield* Effect.flip(
				space.answerBriefing({ askId: ask.id, answers: [{ point: "1", answer: "?" }] }),
			);
			expect(refused).toMatchObject({
				_tag: "ContentInvalid",
				reason: "This is a question, not a briefing: answer_briefing answers only briefings.",
			});
		}),
	);

	it.effect("refuses responded on a question, and follow_up and update_ask on a briefing", () =>
		Effect.gen(function* () {
			const { space } = fresh();
			const question = yield* space.open({ actor: OWNER, kind: "question", input: colour });
			const onQuestion = yield* Effect.exit(
				space.reply(question.id, responded({ point: "1", text: "?" }), OWNER),
			);
			expect(failureTag(onQuestion)).toEqual(["ReplyInvalid"]);
			const briefing = yield* space.open({ actor: OWNER, kind: "briefing", input: migration });
			const followUp = yield* Effect.exit(
				space.reply(briefing.id, { outcome: "follow_up", question: "Why?" }, OWNER),
			);
			expect(failureTag(followUp)).toEqual(["ReplyInvalid"]);
			yield* space.reply(briefing.id, responded({ point: "1", text: "Why D1?" }), OWNER);
			const answered = yield* Effect.exit(
				space.update({ askId: briefing.id, message: "Because." }),
			);
			expect(failureTag(answered)).toEqual(["ContentInvalid"]);
		}),
	);
});
