import { describe, expect, it } from "@effect/vitest";
import { budgetsFor } from "@loopbacktools/server/edge";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Schema } from "effect";
import { afterEach, vi } from "vitest";
import { Claimed } from "../../src/contract/schema.ts";
import type { ReadInput } from "../../src/contract/index.ts";
import type { Entry } from "../../src/contract/schema.ts";
import { messagesCoreOf } from "../../src/edge/index.ts";
import { liveUpgrade, messagesCalls } from "../../src/rpc/index.ts";
import { boardName } from "../../src/core/rpc.ts";
import type { MessagesCaller } from "../../src/rpc/index.ts";
import type { MessagesCoreRpc } from "../../src/rpc/wire.ts";
import {
	accepted,
	BASE,
	closeAll,
	freshBoard,
	holderToken,
	liveOf,
	openLive,
	pageOf,
	post,
	posted,
	seqs,
	TOKENS,
} from "./requests.ts";
import { edgeWith } from "./mcp-calls.ts";

afterEach(closeAll);

/** The core the development edge reaches, for what no route does yet: a removal. */
const core = () =>
	messagesCalls(messagesCoreOf(env.MESSAGES_CORE), {
		service: { name: "loopback-messages-test" },
		event: "test.core_failed",
	});

/** The code a board closes a socket with whose claim, or person, has gone. */
const ENDED = 4001;

/** A refusal as the edge answers it. */
const refused = (code: string) => ({ code, message: expect.any(String) });

/** An entry as a watch shows it: without why it reached a name, which only an answer for the name says. */
const watched = (entry: Entry): Entry => {
	if (entry.kind !== "post" && entry.kind !== "reply") {
		return entry;
	}

	const { reached: _reached, ...shown } = entry;

	return shown;
};

/** Each post or reply of an answer for a name, by its seq, with whom it was shown to before. */
const marks = (entries: ReadonlyArray<Entry>) =>
	entries.flatMap((entry) =>
		entry.kind === "post" || entry.kind === "reply"
			? [[entry.seq, entry.reached?.shownBefore] as const]
			: [],
	);

describe("the live socket", () => {
	it("streams the backlog, then each new entry, on the live socket", async () => {
		const board = freshBoard();
		const writer = await holderToken(TOKENS.ada.agents, board, "writer");
		const one = await posted(TOKENS.ada.agents, { as: writer, text: "One." });
		const two = await posted(TOKENS.ada.agents, { as: writer, text: "Two." });
		const head = two.seq;

		const everything = liveOf(await openLive(board, TOKENS.bo.inbox));
		await everything.until(({ entries }) => seqs(entries()).includes(head));
		const backlog = (await pageOf(TOKENS.bo.inbox, { board, after: 0 })).entries;
		expect(everything.entries()).toEqual(backlog);
		expect(everything.frames.at(-1)).toMatchObject({ type: "entries", head });

		const after = liveOf(
			await openLive(board, TOKENS.bo.agents, { query: { after: String(one.seq) } }),
		);

		await after.until(({ entries }) => entries().length > 0);
		expect(seqs(after.entries())).toEqual([two.seq]);

		// Each write after reaches every socket open, as it is written.
		const three = await posted(TOKENS.ada.agents, {
			as: writer,
			thread: one.thread,
			text: "Three.",
		});

		for (const live of [everything, after]) {
			// oxlint-disable-next-line no-await-in-loop -- one socket after another
			await live.until(({ entries }) => seqs(entries()).includes(three.seq));
			expect(live.entries().at(-1)).toMatchObject({
				kind: "reply",
				seq: three.seq,
				text: "Three.",
			});
			expect(live.frames.at(-1)).toMatchObject({ type: "entries", head: three.seq });
		}

		expect(seqs(everything.entries())).toEqual(seqs(backlog).concat(three.seq));

		// A cursor beyond the head is refused, saying where the board is.
		expect(
			await openLive(board, TOKENS.bo.inbox, { query: { after: String(three.seq + 1) } }),
		).toMatchObject({ refused: { status: 409, body: refused("cursor.ahead") } });
	});

	it("sends a backlog of more than 500 entries in frames of 500 at most, then what is written", async () => {
		const board = freshBoard();

		// 46 posts from each of 11 names, within each name's 60 writes a minute, every name at once.
		await Promise.all(
			Array.from({ length: 11 }, async (_, name) => {
				const as = await holderToken(TOKENS.ada.agents, board, `writer-${name}`);

				for (let at = 0; at < 46; at += 1) {
					// oxlint-disable-next-line no-await-in-loop -- each name's posts one after another
					await posted(TOKENS.ada.agents, { as, text: `Post ${at}.` });
				}
			}),
		);

		const { head } = await pageOf(TOKENS.ada.inbox, { board, limit: 1 });
		expect(head).toBe(11 + 1 + 11 * 46);

		// A write as soon as the socket is open, while its backlog is being sent.
		const live = liveOf(await openLive(board, TOKENS.ada.inbox));
		const as = await holderToken(TOKENS.ada.agents, board, "latecomer");
		const after = await posted(TOKENS.ada.agents, { as, text: "Written as it opened." });
		await live.until(({ entries }) => seqs(entries()).includes(after.seq));

		// Every entry once, in order, the backlog's in frames of 500 at most, then what was written.
		expect(seqs(live.entries())).toEqual(Array.from({ length: after.seq }, (_, at) => at + 1));
		expect(
			live.frames.every((frame) => frame.type === "entries" && frame.entries.length <= 500),
		).toBe(true);
		expect(live.frames[0]).toMatchObject({ type: "entries", entries: { length: 500 } });
	}, 60_000);

	it("applies read's filters to the live socket", async () => {
		const board = freshBoard();
		const reviewer = await holderToken(TOKENS.ada.agents, board, "reviewer");
		const author = await holderToken(TOKENS.bo.agents, board, "author");
		const bystander = await holderToken(TOKENS.bo.agents, board, "bystander");

		const asked = await posted(TOKENS.bo.agents, {
			as: author,
			text: "For the reviewer.",
			to: ["reviewer"],
			labels: { state: "open" },
		});

		const aside = await posted(TOKENS.bo.agents, {
			as: bystander,
			text: "For no one.",
			labels: { state: "done" },
		});

		await posted(TOKENS.bo.agents, { as: author, text: "For the bystander.", to: ["bystander"] });

		/**
		 * A filter as the live socket's query, and as a read's body, through one of Ada's agents. The
		 * socket for the reviewer's name starts just before its oldest owed entry, as its read shows
		 * from there.
		 */
		const filters: ReadonlyArray<{
			readonly query: Readonly<Record<string, string>>;
			readonly label?: string;
			readonly holder?: string;
			readonly read: ReadInput;
		}> = [
			{ query: {}, holder: reviewer, read: { for: reviewer } },
			{ query: {}, label: "state=open", read: { label: "state=open" } },
			{ query: {}, label: "state", read: { label: "state" } },
			{ query: { thread: aside.thread }, read: { thread: aside.thread } },
			{ query: { author: "bystander" }, read: { author: "bystander" } },
		];

		// Each socket opens before its read, and sent its backlog as it opened.
		const sockets = await Promise.all(
			filters.map(async ({ query, label, holder, read }) => {
				const live = liveOf(await openLive(board, TOKENS.ada.agents, { query, label, holder }));
				const expected = (await pageOf(TOKENS.ada.agents, { board, ...read, limit: 500 })).entries;
				const last = expected.at(-1)?.seq;
				await live.until(({ entries }) => last !== undefined && seqs(entries()).includes(last));

				return { live, expected };
			}),
		);

		for (const [at, { live, expected }] of sockets.entries()) {
			expect(expected.length, JSON.stringify(filters[at])).toBeGreaterThan(0);
			expect(live.entries(), JSON.stringify(filters[at])).toEqual(expected.map(watched));
		}

		// What is written next reaches the sockets whose filters keep it, and only those.
		const replied = await posted(TOKENS.bo.agents, {
			as: author,
			thread: asked.thread,
			text: "Any news?",
		});

		const noted = await posted(TOKENS.bo.agents, {
			as: bystander,
			thread: aside.thread,
			text: "Noted.",
		});

		const [forName, open, labelled, thread, byBystander] = sockets.map(({ live }) => live);

		const heard = (live: typeof forName, entry: { readonly seq: number }) =>
			live?.until(({ entries }) => seqs(entries()).includes(entry.seq));

		await Promise.all([
			heard(forName, replied),
			heard(open, replied),
			heard(labelled, replied),
			heard(labelled, noted),
			heard(thread, noted),
			heard(byBystander, noted),
		]);

		const latest = (live: typeof forName) =>
			seqs(live?.entries() ?? []).filter((seq) => seq >= replied.seq);

		expect(latest(forName)).toEqual([replied.seq]);
		expect(latest(open)).toEqual([replied.seq]);
		expect(latest(labelled)).toEqual([replied.seq, noted.seq]);
		expect(latest(thread)).toEqual([noted.seq]);
		expect(latest(byBystander)).toEqual([noted.seq]);

		// Following a name acknowledged nothing: the name's read shows again what its first read
		// showed, marked, and what came since.
		expect(marks((await pageOf(TOKENS.ada.agents, { for: reviewer })).entries)).toEqual([
			[asked.seq, "this_holder"],
			[replied.seq, undefined],
		]);

		// A thread the board doesn't have is refused, as a read of it is.
		expect(
			await openLive(board, TOKENS.ada.agents, { query: { thread: "t999999" } }),
		).toMatchObject({ refused: { status: 404, body: refused("thread.not_found") } });

		// A label in the address is refused, never passed over: the socket would send everything.
		expect(
			await openLive(board, TOKENS.ada.agents, { query: { label: "state=open" } }),
		).toMatchObject({
			refused: {
				status: 400,
				body: {
					code: "request.invalid",
					message:
						"A label filter is a header, Loopback-Messages-Label, so no address holds its value.",
				},
			},
		});
	});

	it("filters on a label of any text, percent-encoded in its header", async () => {
		const board = freshBoard();
		const author = await holderToken(TOKENS.bo.agents, board, "author");
		await posted(TOKENS.bo.agents, { as: author, text: "Tokyo.", labels: { team: "日本" } });
		await posted(TOKENS.bo.agents, { as: author, text: "Owned.", labels: { owner: "José" } });
		await posted(TOKENS.bo.agents, { as: author, text: "Elsewhere.", labels: { team: "other" } });

		// Each is set through a client's Headers percent-encoded (`openLive`): as it is, Node's Headers
		// refuses a character past 255, and sends one up to it as a byte that isn't UTF-8.
		for (const label of ["team=日本", "owner=José"]) {
			// oxlint-disable-next-line no-await-in-loop -- one filter after another
			const live = liveOf(await openLive(board, TOKENS.ada.agents, { label }));
			// oxlint-disable-next-line no-await-in-loop -- one filter after another
			const expected = (await pageOf(TOKENS.ada.agents, { board, label })).entries;
			const last = expected.at(-1)?.seq;
			// oxlint-disable-next-line no-await-in-loop -- one filter after another
			await live.until(({ entries }) => last !== undefined && seqs(entries()).includes(last));

			expect(expected.length, label).toBeGreaterThan(0);
			expect(live.entries(), label).toEqual(expected);
		}

		// A label that doesn't decode is refused, and so is one that decodes to no label a thread may
		// carry, as a read of it is.
		for (const [sent, status, code] of [
			["%E0%A4%A", 400, "request.invalid"],
			["team%3D%C3", 400, "request.invalid"],
			[encodeURIComponent("team=a\nb"), 422, "label.invalid"],
			[encodeURIComponent("Team=x"), 422, "label.invalid"],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one header after another
			const answer = await exports.default.fetch(
				new Request(`${BASE}/boards/${board}/live`, {
					headers: {
						Upgrade: "websocket",
						Authorization: `Bearer ${TOKENS.ada.agents}`,
						"Loopback-Messages-Label": sent,
					},
				}),
			);

			expect(answer.webSocket, sent).toBeNull();
			expect(answer.status, sent).toBe(status);
			// oxlint-disable-next-line no-await-in-loop -- one header after another
			expect(await answer.json(), sent).toEqual(refused(code));
		}
	});

	it("sends a removed entry on the live socket with none of its text", async () => {
		const board = freshBoard();
		const secret = `The deploy key is ${crypto.randomUUID()}`;
		const writer = await holderToken(TOKENS.ada.agents, board, "writer");
		const leaked = await posted(TOKENS.ada.agents, { as: writer, text: secret });
		const watching = liveOf(await openLive(board, TOKENS.bo.inbox));
		await watching.until(({ entries }) => seqs(entries()).includes(leaked.seq));
		const sent = watching.frames.length;

		// Ada removes it herself, as she will through the view.
		const ada: MessagesCaller = { space: "default", person: { id: "ada", name: "ada" } };

		expect(await core().removeEntry(ada, board, leaked.seq)).toEqual({ status: 200, body: null });

		const removed = (entry: Entry) => entry.kind === "removed" && entry.removedSeq === leaked.seq;
		await watching.until(({ entries }) => entries().some(removed));

		const after = watching.frames.slice(sent);
		expect(after.flatMap((frame) => (frame.type === "entries" ? frame.entries : []))).toEqual([
			expect.objectContaining({ kind: "removed", removedSeq: leaked.seq, reason: "entry_removed" }),
		]);
		expect(JSON.stringify(after)).not.toContain(secret);

		// A socket opened since never sees it.
		const later = liveOf(await openLive(board, TOKENS.bo.inbox));
		await later.until(({ entries }) => entries().some(removed));
		expect(JSON.stringify(later.frames)).not.toContain(secret);
		expect(seqs(later.entries())).not.toContain(leaked.seq);
	});

	it("closes a socket that follows a name once the name's claim ends", async () => {
		const board = freshBoard();
		const reviewer = await holderToken(TOKENS.ada.agents, board, "reviewer");
		const following = liveOf(await openLive(board, TOKENS.ada.agents, { holder: reviewer }));
		const watching = liveOf(await openLive(board, TOKENS.ada.agents));

		// Another of Ada's agents takes the name over.
		Schema.decodeUnknownSync(Claimed)(
			(await post("/claim", TOKENS.ada.agents, { board, name: "reviewer", take: true })).body,
		);

		expect((await following.closed).code).toBe(ENDED);
		await watching.until(({ entries }) => entries().some((entry) => entry.kind === "taken_over"));
		expect(watching.socket.readyState).toBe(WebSocket.READY_STATE_OPEN);

		// Its token follows nothing now.
		expect(await openLive(board, TOKENS.ada.agents, { holder: reviewer })).toMatchObject({
			refused: { status: 409, body: refused("claim.lost") },
		});
	});

	it("closes every socket of a person's as they are removed", async () => {
		const space = `space-${crypto.randomUUID()}`;
		const board = freshBoard();
		const person: MessagesCaller = { space, person: { id: "cy" } };
		const other: MessagesCaller = { space, person: { id: "di" } };

		const claimed = await core().claim(person, { board, name: "writer" });
		expect(claimed.status).toBe(200);

		const open = async (caller: MessagesCaller) => {
			const response = await core().fetch(
				liveUpgrade({ caller, input: { board }, until: Infinity }, { Upgrade: "websocket" }),
			);

			if (response.webSocket === null) {
				throw new Error(`Not opened: ${response.status} ${await response.text()}`);
			}

			const socket = accepted(response.webSocket);

			return {
				socket,
				closed: new Promise<CloseEvent>((resolve) => {
					socket.addEventListener("close", resolve);
				}),
			};
		};

		const theirs = await open(person);
		const others = await open(other);

		await core().removePerson(space, "cy");

		expect((await theirs.closed).code).toBe(ENDED);
		expect(others.socket.readyState).toBe(WebSocket.READY_STATE_OPEN);
	});

	it("closes a socket once the credential it was opened with runs out", async () => {
		const board = freshBoard();
		const writer = await holderToken(TOKENS.ada.agents, board, "writer");
		const first = await posted(TOKENS.ada.agents, { as: writer, text: "Before." });

		/**
		 * Opens the board's live socket through a deployment whose gate lets Ada in with a credential
		 * that runs out at `expiresAt`, and keeps every frame it is sent.
		 */
		const openUntil = async (expiresAt: number) => {
			const response = await edgeWith(budgetsFor("free"), { until: expiresAt })(
				new Request(`${BASE}/boards/${board}/live`, {
					headers: { Upgrade: "websocket", Authorization: "Bearer short-lived" },
				}),
			);

			if (response.webSocket === null) {
				throw new Error(`Not opened: ${response.status} ${await response.text()}`);
			}

			const socket = accepted(response.webSocket);
			const frames: Array<string> = [];

			socket.addEventListener("message", ({ data }) => {
				frames.push(String(data));
			});

			const closed = new Promise<CloseEvent>((resolve) => {
				socket.addEventListener("close", resolve);
			});

			return { socket, frames, closed };
		};

		// The board's alarm closes it as its credential runs out, in a second and a half.
		const expiresAt = Date.now() + 1500;
		const short = await openUntil(expiresAt);
		const event = await short.closed;

		expect(event.code).toBe(ENDED);
		expect(Date.now()).toBeGreaterThanOrEqual(expiresAt);
		expect(short.frames.join("")).toContain(`"seq":${first.seq}`);

		// With the alarm held back, a socket whose credential has run out is still open when a write
		// lands: the write's push closes it, and sends it nothing the write added.
		const lapsing = Date.now() + 500;
		const held = await openUntil(lapsing);

		await runInDurableObject(
			exports.Board.getByName(boardName("default", board)),
			async (_board, state) => {
				await state.storage.deleteAlarm();
			},
		);

		await new Promise((resolve) => {
			setTimeout(resolve, lapsing + 100 - Date.now());
		});

		expect(held.socket.readyState).toBe(WebSocket.READY_STATE_OPEN);
		const after = await posted(TOKENS.ada.agents, { as: writer, text: "After." });

		const ended = await Promise.race([
			held.closed,
			new Promise<null>((resolve) => {
				setTimeout(() => resolve(null), 2000);
			}),
		]);

		expect(held.frames.join("")).not.toContain(`"seq":${after.seq}`);
		expect(ended?.code).toBe(ENDED);
	});
});

/**
 * A stand-in for a core that speaks this edge's revision of Messages' contract and answers a socket's
 * upgrade as `upgrade` does.
 */
const coreAnsweringSockets = (upgrade: () => Promise<Response>): MessagesCoreRpc =>
	// SAFETY: a stand-in answering every name, as a binding's stub does, which the adapter reads as one.
	// oxlint-disable-next-line anti-slop/no-chained-type-assertions, quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- a stub answers any name, which no typed object literal can name one by one
	new Proxy(
		{},
		{
			// No `then`, as a stub has none, so the mount's async `core` hands it back as itself.
			get: (_target, method) =>
				method === "then" ? undefined : async () => (method === "revision" ? 2 : upgrade()),
		},
	) as unknown as MessagesCoreRpc;

/** A core whose call died opening a socket: 500 `server.defect`, naming its incident. */
const coreFailingSockets = () =>
	coreAnsweringSockets(async () =>
		Response.json(
			{
				code: "server.defect",
				message: "Something went wrong in Loopback. Incident core-incident-9.",
			},
			{ status: 500 },
		),
	);

/** A live socket opened through `edge` for Ada's agents, and every line written meanwhile. */
const openedThrough = async (edge: (request: Request) => Promise<Response>) => {
	const lines: Array<{ readonly method: string; readonly line: string }> = [];

	const spies = (["debug", "info", "log", "warn", "error"] as const).map((method) =>
		vi.spyOn(console, method).mockImplementation((...written: Array<unknown>) => {
			lines.push({ method, line: JSON.stringify(written) });
		}),
	);

	const response = await edge(
		new Request(`${BASE}/boards/${freshBoard()}/live`, {
			headers: { Upgrade: "websocket", Authorization: `Bearer ${TOKENS.ada.agents}` },
		}),
	);

	for (const spy of spies) {
		spy.mockRestore();
	}

	return { response, lines };
};

describe("a live socket whose store didn't answer", () => {
	it.each([
		[
			"answered it 503, as this code's core does",
			async () =>
				Response.json(
					{ code: "core.retry_later", message: "A store didn't answer. Try again." },
					{ status: 503, headers: { "Retry-After": "5" } },
				),
		],
		[
			"threw it, as a 0.10.0 core does",
			async () => {
				throw Object.assign(new Error("A store didn't answer. The core logged why."), {
					name: "StoreUnreachable",
					remote: true,
				});
			},
		],
	])(
		"is answered 503 core.retry_later, as the inbox's event socket is, when its core %s",
		async (_how, upgrade: () => Promise<Response>) => {
			const { response, lines } = await openedThrough(
				edgeWith(budgetsFor("free"), { core: () => coreAnsweringSockets(upgrade) }),
			);

			expect(response.status).toBe(503);
			expect(response.headers.get("Retry-After")).toBe("5");
			expect(await response.json()).toEqual({
				code: "core.retry_later",
				message: "A store didn't answer. Try again.",
			});
			// Paged once, a warning, by the adapter that read it; nothing more, and no error.
			expect(
				lines
					.filter(({ line }) => line.includes("messages.core_failed"))
					.map(({ method }) => method),
			).toEqual(["warn"]);
			expect(lines.filter(({ method }) => method === "error")).toEqual([]);
		},
	);
});

describe("a live socket the core couldn't open", () => {
	it("is answered as the core's defect, paged once with the core's incident, and written no more", async () => {
		const failing = edgeWith(budgetsFor("free"), { core: () => coreFailingSockets() });

		const lines: Array<string> = [];

		const spies = (["debug", "info", "log", "warn", "error"] as const).map((method) =>
			vi.spyOn(console, method).mockImplementation((...written: Array<unknown>) => {
				lines.push(JSON.stringify(written));
			}),
		);

		const response = await failing(
			new Request(`${BASE}/boards/${freshBoard()}/live`, {
				headers: { Upgrade: "websocket", Authorization: `Bearer ${TOKENS.ada.agents}` },
			}),
		);

		for (const spy of spies) {
			spy.mockRestore();
		}

		expect(response.status).toBe(500);
		expect(await response.json()).toMatchObject({ code: "server.defect" });

		const paged = lines.filter((line) => line.includes("messages.core_failed"));
		expect(paged).toHaveLength(1);
		expect(paged[0]).toContain('"loopback.incident.id":"core-incident-9"');
		expect(lines.filter((line) => line.includes("edge.remote_failed"))).toEqual([]);
		expect(lines.filter((line) => line.includes("edge.request_died"))).toEqual([]);
	});
});
