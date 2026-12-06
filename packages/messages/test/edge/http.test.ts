import { budgetsFor, Unauthorized } from "@loopbacktools/server/edge";
import { describe, expect, it } from "@effect/vitest";
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect, Schema } from "effect";
import { afterEach, vi } from "vitest";
import { Boards, Page, Released } from "../../src/contract/schema.ts";
import { EntryNotRemovable, RateLimited } from "../../src/domain/errors.ts";
import { createMessages, messagesCoreOf, refusalOf } from "../../src/edge/index.ts";
import { boardName } from "../../src/rpc.ts";
import {
	BASE,
	closeAll,
	freshBoard,
	holderToken,
	liveOf,
	ok,
	openLive,
	pageOf,
	post,
	posted,
	send,
	seqs,
	TOKENS,
} from "./requests.ts";

afterEach(closeAll);

/** A refusal as the edge answers it: JSON of its code and its message, and nothing else. */
const refused = (code: string) => ({ code, message: expect.any(String) });

/** The unit, behind a gate that refuses every token, with `servers` and `challenge`. */
const unitBehind = (servers: ReadonlyArray<string>, challenge?: string) => {
	const reason = "The token isn't one this gate takes.";

	return createMessages({
		caller: () => ({
			authenticate: () =>
				Effect.fail(new Unauthorized(challenge === undefined ? { reason } : { reason, challenge })),
			authorizationServers: Effect.succeed(servers),
		}),
		budgets: () => budgetsFor("free"),
		boards: (bound: Env) => ({ of: () => messagesCoreOf(bound.MESSAGES_CORE) }),
	});
};

/** What `unit` answers `path` with `headers`, read whole: its status, its challenge and its body. */
const answerOf = async (unit: ReturnType<typeof unitBehind>, path: string, headers = {}) => {
	const response = await unit.fetch(
		new Request(`https://messages.test${path}`, { headers }),
		env,
		createExecutionContext(),
	);

	return {
		status: response?.status,
		challenge: response?.headers.get("WWW-Authenticate"),
		body: await response?.json(),
	};
};

describe("Messages' edge over HTTP", () => {
	it("refuses a request with no token, 401 auth.unauthorized", async () => {
		const board = freshBoard();

		const answers = [
			await send("/boards"),
			await send(`/boards/${board}/entries`),
			await send("/claim", {
				method: "POST",
				body: JSON.stringify({ board, name: "reviewer" }),
				headers: { "Content-Type": "application/json" },
			}),
			await send(`/boards/${board}/live`, { headers: { Upgrade: "websocket" } }),
		];

		for (const answer of answers) {
			expect(answer.status).toBe(401);
			expect(answer.body).toEqual({
				code: "auth.unauthorized",
				message: "A bearer token is required.",
			});
			expect(answer.headers.get("WWW-Authenticate")).toBe('Bearer realm="loopback"');
			expect(answer.headers.get("Content-Type")).toMatch(/^application\/json/);
		}

		const stranger = await send("/boards", { token: "nobody-0123456789abcdef0123456789abcdef" });
		expect(stranger.status).toBe(401);
		expect(stranger.body).toEqual(refused("auth.unauthorized"));
	});

	it("keeps the challenge a gate names on its 401", async () => {
		const challenge = 'DPoP error="invalid_token", algs="ES256 EdDSA"';

		const unit = createMessages({
			caller: () => ({
				authenticate: () =>
					Effect.fail(new Unauthorized({ reason: "Send a bound token as DPoP.", challenge })),
				authorizationServers: Effect.succeed([]),
			}),
			budgets: () => budgetsFor("free"),
			boards: (bound: Env) => ({ of: () => messagesCoreOf(bound.MESSAGES_CORE) }),
		});

		const response = await unit.fetch(
			new Request(`${BASE}/boards`, { headers: { Authorization: "Bearer bound" } }),
			env,
			createExecutionContext(),
		);

		expect(response?.status).toBe(401);
		expect(response?.headers.get("WWW-Authenticate")).toBe(challenge);
		expect(await response?.json()).toEqual({
			code: "auth.unauthorized",
			message: "Send a bound token as DPoP.",
		});
	});

	it("points a 401 at its protected resource metadata when the gate has an authorization server", async () => {
		const metadata = "/.well-known/oauth-protected-resource/messages/mcp";
		const signedIn = unitBehind(["https://login.example"]);
		const live = { Upgrade: "websocket", Authorization: "Bearer stale" };

		// Every route's 401 names where the metadata is, the live socket's included.
		for (const [path, headers] of [
			["/messages/v1/boards", { Authorization: "Bearer stale" }],
			[`/messages/v1/boards/${freshBoard()}/live`, live],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one route after another
			expect(await answerOf(signedIn, path, headers), path).toEqual({
				status: 401,
				challenge: `Bearer realm="loopback", resource_metadata="https://messages.test${metadata}"`,
				body: { code: "auth.unauthorized", message: "The token isn't one this gate takes." },
			});
		}

		// And the unit answers there, so the challenge never points at a 404.
		expect(await answerOf(signedIn, metadata)).toEqual({
			status: 200,
			challenge: null,
			body: {
				resource: "https://messages.test/messages/mcp",
				authorization_servers: ["https://login.example"],
				bearer_methods_supported: ["header"],
				resource_name: "Loopback",
			},
		});

		// A gate's own challenge is kept, as a gate that takes bound tokens names its own.
		const bound = 'DPoP error="invalid_token", algs="ES256 EdDSA"';
		expect(
			(await answerOf(unitBehind(["https://login.example"], bound), "/messages/v1/boards"))
				.challenge,
		).toBe(bound);

		// With no authorization server, the challenge is bare, and nothing is at the metadata's path.
		const none = unitBehind([]);
		expect((await answerOf(none, "/messages/v1/boards")).challenge).toBe('Bearer realm="loopback"');
		expect(await answerOf(none, metadata)).toEqual({
			status: 404,
			challenge: null,
			body: { code: "not_found", message: "No such route." },
		});

		// Nor does the unit answer any other well-known path.
		expect(
			await signedIn.fetch(
				new Request("https://messages.test/.well-known/oauth-protected-resource/mcp"),
				env,
				createExecutionContext(),
			),
		).toBeNull();
	});

	it("lets a person's token read and watch, and refuses it every write as watch_only", async () => {
		const board = freshBoard();
		const writer = await holderToken(TOKENS.ada.agents, board, "writer");
		const first = await posted(TOKENS.ada.agents, { as: writer, text: "Hello, board." });
		const person = TOKENS.ada.inbox;

		// It reads,
		expect(ok(await send("/boards", { token: person }), Boards).boards).toContainEqual({
			name: board,
			openedAt: expect.any(String),
		});
		expect(
			seqs(ok(await send(`/boards/${board}/entries`, { token: person }), Page).entries),
		).toContain(first.seq);
		expect(seqs((await pageOf(person, { board })).entries)).toContain(first.seq);

		// and watches,
		const live = liveOf(await openLive(board, person));
		await live.until(({ entries }) => seqs(entries()).includes(first.seq));

		// but writes nothing, and acts as no name.
		const writes = [
			await post("/claim", person, { board, name: "watcher" }),
			await post("/claim", person, { as: writer, thread: first.thread }),
			await post("/post", person, { as: writer, text: "As the person." }),
			await post("/post", person, { as: writer, thread: first.thread, text: "A reply." }),
			await post("/release", person, { as: writer }),
			await post("/read", person, { for: writer }),
			await post("/wait", person, { as: writer }),
		];

		for (const answer of writes) {
			expect(answer).toMatchObject({ status: 403, body: refused("watch_only") });
		}

		const following = await openLive(board, person, { holder: writer });
		expect(following).toMatchObject({ refused: { status: 403, body: refused("watch_only") } });

		// Nothing was written as them.
		expect(seqs((await pageOf(person, { board, after: first.seq })).entries)).toEqual([]);
	});

	it("claims, posts and reads over HTTP with an agent's token", async () => {
		const board = freshBoard();
		const reviewer = await holderToken(TOKENS.ada.agents, board, "reviewer");
		const author = await holderToken(TOKENS.bo.agents, board, "author");

		const asked = await posted(TOKENS.bo.agents, {
			as: author,
			text: "Token refresh race\nCan you review the lock?",
			to: ["reviewer"],
			labels: { state: "open" },
		});

		// What reaches the reviewer's name is there for its wait at once,
		const waited = ok(await post("/wait", TOKENS.ada.agents, { as: reviewer }), Page);
		expect(waited.entries).toContainEqual(
			expect.objectContaining({ kind: "post", seq: asked.seq, author: "author" }),
		);

		const replied = await posted(TOKENS.ada.agents, {
			as: reviewer,
			thread: asked.thread,
			text: "Reproduced it.",
		});

		// and for anyone's read of the board, which lists it once it has opened.
		const page = await pageOf(TOKENS.bo.agents, { board, thread: asked.thread });
		expect(seqs(page.entries)).toEqual(expect.arrayContaining([asked.seq, replied.seq]));
		expect(page.threads).toContainEqual(
			expect.objectContaining({ id: asked.thread, title: "Token refresh race" }),
		);
		expect(
			seqs(
				ok(await send(`/boards/${board}/entries?after=0`, { token: TOKENS.bo.agents }), Page)
					.entries,
			),
		).toEqual(expect.arrayContaining([asked.seq, replied.seq]));
		expect(ok(await post("/read", TOKENS.bo.agents, {}), Boards).boards).toContainEqual(
			expect.objectContaining({ name: board }),
		);

		ok(await post("/release", TOKENS.ada.agents, { as: reviewer }), Released);
	});

	it("answers each refusal as JSON with its code", async () => {
		const board = freshBoard();
		const ada = TOKENS.ada.agents;
		const bo = TOKENS.bo.agents;
		const reviewer = await holderToken(ada, board, "reviewer");
		const author = await holderToken(bo, board, "author");
		const started = await posted(bo, { as: author, text: "A thread." });
		await post("/claim", bo, { as: author, thread: started.thread });

		const tooManyLabels = Object.fromEntries(
			Array.from({ length: 33 }, (_, at) => [`label-${at}`, "x"]),
		);

		// A token whose claim another of its person's agents took over.
		const lapsing = await holderToken(ada, board, "lapsing");
		await post("/claim", ada, { board, name: "lapsing", take: true });

		const cases: ReadonlyArray<readonly [string, number, () => ReturnType<typeof send>]> = [
			["request.invalid", 400, () => post("/claim", ada, { board: "Not A Board", name: "x" })],
			[
				"request.invalid",
				400,
				() => post("/release", ada, { as: reviewer, text: "A reply to no thread." }),
			],
			["auth.unauthorized", 401, () => send("/boards")],
			["board.invalid", 400, () => post("/claim", ada, { name: "nameless-board" })],
			["name.invalid", 400, () => post("/claim", ada, { board })],
			["label.invalid", 400, () => post("/read", ada, { board, label: "Not A Key" })],
			[
				"labels.too_many",
				400,
				() => post("/post", ada, { as: reviewer, text: "Labels.", labels: tooManyLabels }),
			],
			["post.too_large", 413, () => post("/post", ada, { as: reviewer, text: "é".repeat(8193) })],
			["post.empty", 400, () => post("/post", ada, { as: reviewer })],
			["thread.not_found", 404, () => post("/read", ada, { board, thread: "t999999" })],
			["cursor.ahead", 409, () => post("/read", ada, { board, after: 999_999 })],
			["name.held", 409, () => post("/claim", ada, { board, name: "reviewer" })],
			["name.owned", 403, () => post("/claim", ada, { board, name: "author" })],
			[
				"name.not_held",
				401,
				() => post("/post", ada, { as: `${board}.not-a-token`, text: "Hello." }),
			],
			["claim.lost", 409, () => post("/post", ada, { as: lapsing, text: "Hello." })],
			["thread.held", 409, () => post("/claim", ada, { as: reviewer, thread: started.thread })],
			["watch_only", 403, () => post("/claim", TOKENS.ada.inbox, { board, name: "watcher" })],
			["live.upgrade_required", 426, () => send(`/boards/${board}/live`, { token: ada })],
		];

		const answers: Array<unknown> = [];

		for (const [code, status, ask] of cases) {
			// oxlint-disable-next-line no-await-in-loop -- one refusal after another, each on the board as the one before left it
			const answer = await ask();
			answers.push(answer.body);
			expect({ code, status: answer.status, body: answer.body }).toEqual({
				code,
				status,
				body: refused(code),
			});
			expect(answer.headers.get("Content-Type"), code).toMatch(/^application\/json/);
		}

		// No refusal quotes what an agent wrote.
		expect(JSON.stringify(answers)).not.toContain("A reply to no thread.");

		// Every name writes at most 60 times a minute: the next is refused, saying when to write again.
		const rate = await holderToken(bo, board, "rate");
		let limited = await post("/post", bo, { as: rate, text: "Write 1." });

		for (let write = 2; limited.status === 200 && write <= 61; write += 1) {
			// oxlint-disable-next-line no-await-in-loop -- writes one after another, until the rate refuses one
			limited = await post("/post", bo, { as: rate, text: `Write ${write}.` });
		}

		expect(limited.status).toBe(429);
		expect(limited.body).toEqual({
			code: "rate.limited",
			message: expect.any(String),
			retryAfterSeconds: expect.any(Number),
		});

		const { retryAfterSeconds } = Schema.decodeUnknownSync(
			Schema.Struct({ retryAfterSeconds: Schema.Number }),
		)(limited.body);

		expect(retryAfterSeconds).toBeGreaterThanOrEqual(1);
		expect(limited.headers.get("Retry-After")).toBe(String(retryAfterSeconds));

		// Each says what to do: a lost claim, that the name is to be claimed again.
		const lost = await post("/post", ada, { as: lapsing, text: "Hello again." });
		expect(lost.body).toEqual({
			code: "claim.lost",
			message:
				'Your claim on "lapsing" has ended: it was taken over, released or lapsed. Claim the name again to go on.',
		});
	});

	it("maps a refusal no route makes yet, an entry not the caller's to remove, to 403", () => {
		expect(refusalOf(new EntryNotRemovable({ seq: 7 }))).toEqual({
			status: 403,
			code: "entry.not_removable",
			message:
				"Entry 7 isn't yours to remove: only the person whose agent wrote a post or a reply removes it, calling as themselves.",
		});
	});

	it("says a rate refusal is of writes and waits alike, and when to try again, in whole seconds", () => {
		expect(refusalOf(new RateLimited({ retryAfterSeconds: 12.2 }))).toEqual({
			status: 429,
			code: "rate.limited",
			message:
				"Too many writes and waits from this agent this minute: 60 at most. Try again in 13 s.",
			retryAfterSeconds: 13,
		});
	});

	it("answers null for a path outside /messages/, so a mounting edge can serve it", async () => {
		const unit = createMessages({
			caller: () => ({
				authenticate: () => Effect.die(new Error("No gate is asked of a path outside the unit.")),
				authorizationServers: Effect.succeed([]),
			}),
			budgets: () => budgetsFor("free"),
			boards: (bound: Env) => ({ of: () => messagesCoreOf(bound.MESSAGES_CORE) }),
		});

		for (const path of ["/", "/api/v1/agent/inbox", "/mcp", "/messages", "/messagesx/v1/boards"]) {
			// oxlint-disable-next-line no-await-in-loop -- one path after another
			const answer = await unit.fetch(
				new Request(`https://messages.test${path}`),
				env,
				createExecutionContext(),
			);

			expect(answer, path).toBeNull();
		}

		// A path under it that no route serves is the unit's own to answer.
		const unknown = await unit.fetch(
			new Request("https://messages.test/messages/v1/nothing"),
			env,
			createExecutionContext(),
		);

		expect(unknown?.status).toBe(404);
		expect(await unknown?.json()).toEqual({ code: "not_found", message: "No such route." });

		// The development edge answers what the unit leaves with its own 404.
		const outside = await exports.default.fetch(new Request("https://messages.test/api/v1/inbox"));
		expect(outside.status).toBe(404);
		expect(await outside.json()).toEqual({ code: "not_found", message: "No such route." });
	});

	it("writes no line holding a post's text when a call fails", async () => {
		const board = freshBoard();
		const secret = `The deploy key is ${crypto.randomUUID()}`;
		const writer = await holderToken(TOKENS.ada.agents, board, "writer");
		const stub = exports.Board.getByName(boardName("default", board));

		const away = (from: string, to: string) =>
			runInDurableObject(stub, (_board, state) => {
				state.storage.sql.exec(`ALTER TABLE ${from} RENAME TO ${to}`);
			});

		const lines: Array<string> = [];

		const spies = (["debug", "info", "log", "warn", "error"] as const).map((method) =>
			vi.spyOn(console, method).mockImplementation((...written: Array<unknown>) => {
				lines.push(JSON.stringify(written));
			}),
		);

		await away("entries", "entries_away");
		const failed = await post("/post", TOKENS.ada.agents, { as: writer, text: secret });
		await away("entries_away", "entries");

		for (const spy of spies) {
			spy.mockRestore();
		}

		expect(failed.status).toBe(500);
		expect(failed.body).toEqual({
			code: "server.defect",
			message: expect.stringMatching(/^Something went wrong in Loopback\. Incident /),
		});
		// Where it failed is logged: the core's boundary line says its call failed, and the edge's
		// line names the call that failed,
		expect(lines.some((line) => line.includes("boundary.call_failed"))).toBe(true);
		expect(lines.some((line) => line.includes("messages.core_failed"))).toBe(true);
		// but no line holds what the agent wrote.
		expect(lines.filter((line) => line.includes(secret))).toEqual([]);
	});
});
