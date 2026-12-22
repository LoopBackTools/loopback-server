import { describe, expect, it } from "@effect/vitest";
import { exports } from "cloudflare:workers";
import { Effect, Stream } from "effect";
import { afterEach, vi } from "vitest";
import { Messages, MessagesClient, MessagesRefused } from "../../src/client/index.ts";
import type { LiveSocket, MessagesApi, MessagesOptions } from "../../src/client/index.ts";
import type {
	Boards,
	Claimed,
	Entry,
	LiveFrame,
	Page,
	Posted,
	ThreadClaimed,
} from "../../src/contract/schema.ts";
import { CursorAhead } from "../../src/domain/errors.ts";
import { refusalOf } from "../../src/domain/refusals.ts";
import {
	accepted,
	closeAll,
	freshBoard,
	holderToken,
	pageOf,
	posted,
	seqs,
	TOKENS,
} from "./requests.ts";

/** Where the development edge is served: the client finds Messages' API under it. */
const ORIGIN = "https://messages.test";

/** The development edge's own `fetch`, which every request and socket of the client crosses. */
const edge: typeof fetch = async (input, init) => exports.default.fetch(new Request(input, init));

/** What the client connects with, for `token`, through the development edge. */
const optionsFor = (token: string): MessagesOptions => ({ baseUrl: ORIGIN, token, fetch: edge });

/** The promise client, for `token`. */
const clientFor = (token: string) => new MessagesClient(optionsFor(token));

/** What a `MessagesRefused` says when no refusal said anything: the client's own fixed text. */
const REFUSED =
	"Loopback Messages refused the request, or it never reached Messages. Its code says which.";

/** How long a socket may take to hear what was written, on a slow machine. */
const HEARD_WITHIN_MS = 5000;

/** The live sockets a test followed a board on, for the `afterEach` to close. */
const following = new Set<LiveSocket>();

/** A live socket a test opened, kept for the `afterEach` to close. */
const followed = (socket: LiveSocket) => {
	following.add(socket);

	return socket;
};

afterEach(() => {
	for (const socket of following) {
		socket.close();
	}

	following.clear();
	closeAll();
});

/** Every entry the frames carried, in the order they came. */
const entriesOf = (frames: ReadonlyArray<LiveFrame>): ReadonlyArray<Entry> =>
	frames.flatMap((frame) => (frame.type === "entries" ? frame.entries : []));

/** A refusal as the client rejects with it: its code and status, and the edge's message. */
const refusal = (code: string, status: number) => ({
	code,
	status,
	message: expect.not.stringContaining(REFUSED),
});

/** The edge's `cursor.ahead` refusal, as its refusal table answers it: its message names `head`. */
const ahead = (head: number) => {
	const { status, body } = refusalOf(new CursorAhead({ head }));

	return { status, code: body.code, message: body.message };
};

/** The board's head as `client` reads it: where a cursor beyond it is refused. */
const headOf = async (client: MessagesClient, board: string) => (await client.read(board)).head;

/** What a call of the promise client this test makes answers, when it isn't refused. */
type Answered = Boards | Page | Claimed | ThreadClaimed | Posted;

/** Expects `answer` to be refused with `code` at `status`, as a `MessagesRefused`, an `Error`. */
const expectRefused = async (answer: Promise<Answered | void>, code: string, status: number) => {
	await expect(answer, code).rejects.toBeInstanceOf(MessagesRefused);
	await expect(answer, code).rejects.toBeInstanceOf(Error);
	await expect(answer, code).rejects.toMatchObject(refusal(code, status));
};

/** What `use` of the Effect service, for `token`, comes to. */
const served = <A, E>(token: string, use: (messages: MessagesApi) => Effect.Effect<A, E>) =>
	Effect.flatMap(Messages, use).pipe(Effect.provide(Messages.layer(optionsFor(token))));

/** What `use` of the Effect service, for `token`, fails with, failing the test when it succeeds. */
const failureOf = async <A>(
	token: string,
	use: (messages: MessagesApi) => Effect.Effect<A, MessagesRefused>,
) => Effect.runPromise(Effect.flip(served(token, use)));

describe("the Messages client", () => {
	it("reads and watches a board with a person's token", async () => {
		const board = freshBoard();
		const writer = await holderToken(TOKENS.ada.agents, board, "writer");

		const first = await posted(TOKENS.ada.agents, {
			as: writer,
			text: "Hello, board.",
			labels: { team: "日本" },
		});

		const other = await posted(TOKENS.ada.agents, {
			as: writer,
			text: "Elsewhere.",
			labels: { team: "other" },
		});

		const person = clientFor(TOKENS.ada.inbox);

		expect((await person.boards()).boards).toContainEqual(expect.objectContaining({ name: board }));

		const page = await person.read(board);
		expect(seqs(page.entries)).toEqual(expect.arrayContaining([first.seq, other.seq]));
		expect(page).toMatchObject({ head: page.entries.at(-1)?.seq, more: false });
		expect(page.threads).toContainEqual(
			expect.objectContaining({
				id: first.thread,
				title: "Hello, board.",
				labels: { team: "日本" },
			}),
		);
		expect(seqs((await person.read(board, { after: first.seq })).entries)).toEqual(
			seqs(page.entries).filter((seq) => seq > first.seq),
		);
		expect(await person.read(board, { limit: 1 })).toMatchObject({ more: true });

		// The backlog after the cursor, then each entry as it is written.
		const frames: Array<LiveFrame> = [];
		const live = followed(person.live(board, 0, (frame) => frames.push(frame)));
		await vi.waitFor(() => expect(seqs(entriesOf(frames))).toContain(other.seq), HEARD_WITHIN_MS);

		const reply = await posted(TOKENS.ada.agents, {
			as: writer,
			thread: first.thread,
			text: "A reply.",
		});

		await vi.waitFor(() => expect(seqs(entriesOf(frames))).toContain(reply.seq), HEARD_WITHIN_MS);
		expect(seqs(entriesOf(frames))).toEqual(seqs((await person.read(board)).entries));

		// A label of any text, in its header, keeps what a read with the same label keeps.
		const labelled: Array<LiveFrame> = [];
		followed(person.live(board, 0, (frame) => labelled.push(frame), { label: "team=日本" }));

		const read = await pageOf(TOKENS.ada.inbox, { board, label: "team=日本" });
		expect(seqs(read.entries)).toEqual(expect.arrayContaining([first.seq, reply.seq]));
		expect(seqs(read.entries)).not.toContain(other.seq);
		await vi.waitFor(
			() => expect(seqs(entriesOf(labelled))).toEqual(seqs(read.entries)),
			HEARD_WITHIN_MS,
		);

		// Closing it settles `closed`, and nothing written after reaches it.
		live.close();
		await live.closed;
		const heard = frames.length;

		const after = await posted(TOKENS.ada.agents, {
			as: writer,
			thread: first.thread,
			text: "After.",
		});

		await vi.waitFor(() => expect(seqs(entriesOf(labelled))).toContain(after.seq), HEARD_WITHIN_MS);
		expect(frames).toHaveLength(heard);
	});

	it("passes on a frame of a type it doesn't know, and drops one that isn't a frame", async () => {
		// A board end that sends what a later revision might, through a fetch that answers its upgrade.
		const pair = new WebSocketPair();
		const boardEnd = accepted(pair[1]);

		const client = new MessagesClient({
			baseUrl: ORIGIN,
			token: TOKENS.ada.inbox,
			fetch: async () => new Response(null, { status: 101, webSocket: pair[0] }),
		});

		const frames: Array<LiveFrame> = [];
		const live = followed(client.live("any-board", 0, (frame) => frames.push(frame)));

		boardEnd.send(JSON.stringify({ type: "presence", names: ["reviewer"] }));
		boardEnd.send("Not a frame.");
		boardEnd.send(JSON.stringify({ type: "entries", entries: [], head: 3 }));

		await vi.waitFor(
			() =>
				expect(frames).toEqual([
					{ type: "unknown", was: "presence" },
					{ type: "entries", entries: [], head: 3 },
				]),
			HEARD_WITHIN_MS,
		);

		// The board closing it, as at the credential's end, settles `closed` too.
		boardEnd.close(4001, "The credential ran out.");
		await expect(live.closed).resolves.toBeUndefined();
	});

	it("claims, posts and waits with an agent's token", async () => {
		const board = freshBoard();
		const ada = clientFor(TOKENS.ada.agents);
		const bo = clientFor(TOKENS.bo.agents);

		const reviewer = await ada.claim({ board, name: "reviewer" });
		expect(reviewer).toMatchObject({ board, name: "reviewer", waiting: 0, threads: [] });
		expect(reviewer.token.startsWith(`${board}.`)).toBe(true);
		expect(reviewer.leaseMs).toBeGreaterThan(0);

		const author = await bo.claim({ board, name: "author" });

		// Following its own name, by its holder token, which goes in a header, never the address.
		const mine: Array<LiveFrame> = [];
		followed(ada.live(board, 0, (frame) => mine.push(frame), { for: reviewer.token }));

		const asked = await bo.post({
			as: author.token,
			text: "Token refresh race\nCan you review the lock?",
			to: ["reviewer"],
			labels: { state: "open" },
		});

		const waited = await ada.wait({ as: reviewer.token });
		expect(waited.entries).toContainEqual(
			expect.objectContaining({ kind: "post", seq: asked.seq, author: "author" }),
		);
		expect(waited.threads).toContainEqual(
			expect.objectContaining({ id: asked.thread, title: "Token refresh race" }),
		);

		expect(await ada.claimThread({ as: reviewer.token, thread: asked.thread })).toEqual({
			thread: asked.thread,
			epoch: expect.any(Number),
		});

		const replied = await ada.post({
			as: reviewer.token,
			thread: asked.thread,
			text: "Reproduced it.",
		});

		await expect(
			ada.release({ as: reviewer.token, thread: asked.thread, text: "Fixed in the lock." }),
		).resolves.toBeUndefined();

		// The author hears the replies in the thread it started.
		const heard = await bo.wait({ as: author.token });
		expect(seqs(heard.entries)).toContain(replied.seq);
		expect(heard.entries).toContainEqual(
			expect.objectContaining({ kind: "reply", author: "reviewer", text: "Fixed in the lock." }),
		);

		// The socket following the name heard what reached it, and none of the name's own entries.
		await vi.waitFor(() => expect(seqs(entriesOf(mine))).toContain(asked.seq), HEARD_WITHIN_MS);
		expect(seqs(entriesOf(mine))).not.toContain(replied.seq);

		await expect(ada.release({ as: reviewer.token })).resolves.toBeUndefined();
	});

	it("rejects with MessagesRefused carrying the code and the edge's message, through both the promise client and the Effect service", async () => {
		const board = freshBoard();
		const ada = clientFor(TOKENS.ada.agents);
		const person = clientFor(TOKENS.ada.inbox);
		const reviewer = await ada.claim({ board, name: "reviewer" });
		await ada.post({ as: reviewer.token, text: "A thread." });

		// Through the promise client, each refusal at its status, with its code.
		const lost = await ada.claim({ board, name: "lapsing" });
		await ada.claim({ board, name: "lapsing", take: true });

		const cases: ReadonlyArray<readonly [string, number, () => Promise<Answered>]> = [
			["request.invalid", 400, async () => ada.read("Not A Board")],
			["auth.unauthorized", 401, async () => clientFor("nobody-0123456789abcdef").boards()],
			[
				"name.watch_only",
				403,
				async () => person.post({ as: reviewer.token, text: "As the person." }),
			],
			[
				"name.owned",
				403,
				async () => clientFor(TOKENS.bo.agents).claim({ board, name: "reviewer" }),
			],
			[
				"thread.not_found",
				404,
				async () => ada.claimThread({ as: reviewer.token, thread: "t999999" }),
			],
			["cursor.ahead", 409, async () => person.read(board, { after: 999_999 })],
			["name.held", 409, async () => ada.claim({ board, name: "reviewer" })],
			["claim.lost", 409, async () => ada.post({ as: lost.token, text: "Still mine?" })],
			["post.too_large", 422, async () => ada.post({ as: reviewer.token, text: "é".repeat(8193) })],
		];

		for (const [code, status, call] of cases) {
			// oxlint-disable-next-line no-await-in-loop -- one refusal after another, so each is read on its own
			await expectRefused(call(), code, status);
		}

		// A cursor beyond the head is refused with the head, so the caller can read from it.
		const head = await headOf(person, board);
		await expect(person.read(board, { after: 999_999 })).rejects.toMatchObject(ahead(head));

		// A live socket's refusal rejects its `closed`, and never reaches `onFrame`.
		const frames: Array<LiveFrame> = [];
		const beyond = followed(person.live(board, 999_999, (frame) => frames.push(frame)));
		await expect(beyond.closed).rejects.toMatchObject(ahead(head));

		const asPerson = followed(
			person.live(board, 0, (frame) => frames.push(frame), { for: reviewer.token }),
		);

		await expectRefused(asPerson.closed, "name.watch_only", 403);
		expect(frames).toEqual([]);

		// Too many writes from one name: how long to wait comes with it.
		const fast = await ada.claim({ board, name: "fast" });

		await Promise.all(
			Array.from({ length: 59 }, async (_, at) =>
				ada.post({ as: fast.token, text: `Post ${at}.` }),
			),
		);

		const limited = ada.post({ as: fast.token, text: "One too many." });
		await expectRefused(limited, "rate.limited", 429);
		await expect(limited).rejects.toMatchObject({ retryAfterSeconds: expect.any(Number) });

		// Through the Effect service, the same answers, and the same refusals as its failures.
		const listed = await Effect.runPromise(served(TOKENS.ada.inbox, (messages) => messages.boards));

		expect(listed.boards).toContainEqual(expect.objectContaining({ name: board }));

		const headNow = await headOf(person, board);

		const failures = await Promise.all([
			failureOf(TOKENS.ada.inbox, (messages) => messages.read(board, { after: 999_999 })),
			failureOf(TOKENS.ada.inbox, (messages) => messages.claim({ board, name: "watcher" })),
			failureOf(TOKENS.bo.agents, (messages) => messages.claim({ board, name: "reviewer" })),
			failureOf(TOKENS.ada.inbox, (messages) => Stream.runDrain(messages.live(board, 999_999))),
			failureOf(TOKENS.ada.agents, (messages) =>
				messages.post({ as: lost.token, text: "Still mine?" }),
			),
		]);

		for (const failure of failures) {
			expect(failure).toBeInstanceOf(MessagesRefused);
		}

		expect(failures).toMatchObject([
			ahead(headNow),
			refusal("name.watch_only", 403),
			refusal("name.owned", 403),
			ahead(headNow),
			refusal("claim.lost", 409),
		]);
	});

	it("says its own fixed text for an answer that is no refusal, and for a request that never arrived", async () => {
		// A proxy's error page, in place of the deployment's answer.
		const proxied = new MessagesClient({
			baseUrl: ORIGIN,
			token: TOKENS.ada.inbox,
			fetch: async () => new Response("Bad gateway", { status: 502 }),
		});

		const unread = proxied.boards();
		await expect(unread).rejects.toBeInstanceOf(MessagesRefused);
		await expect(unread).rejects.toMatchObject({ code: "unknown", status: 502, message: REFUSED });

		const unreachable = new MessagesClient({
			baseUrl: ORIGIN,
			token: TOKENS.ada.inbox,
			fetch: async () => {
				throw new TypeError("Network connection lost.");
			},
		});

		const unsent = unreachable.boards();
		await expect(unsent).rejects.toBeInstanceOf(MessagesRefused);
		await expect(unsent).rejects.toMatchObject({ code: "network", status: 0, message: REFUSED });
	});
});
