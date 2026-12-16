import { budgetsFor, createEdge, RetryLater, Unauthorized } from "@loopbacktools/server/edge";
import { describe, expect, it } from "@effect/vitest";
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect, Schema } from "effect";
import { afterEach, vi } from "vitest";
import { DEV_MESSAGES, DEV_PORTS } from "../../dev/edge.ts";
import type { DevEnv } from "../../dev/edge.ts";
import { CODES, REVISION_HEADER } from "../../src/contract/index.ts";
import { Boards, Page, Released, REVISION } from "../../src/contract/schema.ts";
import { MessagesCore } from "../../src/core/index.ts";
import {
	BoardInvalid,
	ClaimLost,
	CursorAhead,
	EntryNotRemovable,
	LabelInvalid,
	NameHeld,
	NameInvalid,
	NameNotHeld,
	NameOwned,
	PostEmpty,
	PostToWithoutText,
	PostTooLarge,
	RateLimited,
	ThreadHeld,
	ThreadNotFound,
	TooManyAddressees,
	TooManyLabels,
	WatchOnly,
} from "../../src/domain/errors.ts";
import type { Refusal } from "../../src/domain/errors.ts";
import { refusalOf } from "../../src/domain/refusals.ts";
import { messagesMount } from "../../src/edge/index.ts";
import { boardName } from "../../src/core/rpc.ts";
import { edgeWith } from "./mcp-calls.ts";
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

/** The development edge, as `edgeWith` makes it, with a core port that throws `thrown` for every call. */
const failing = (thrown: Error) =>
	edgeWith(budgetsFor("free"), {
		core: () => {
			throw thrown;
		},
	});

/** A request for a person's agent's boards, as `edgeWith`'s edges take it. */
const boards = () =>
	new Request(`${BASE}/boards`, { headers: { Authorization: `Bearer ${TOKENS.ada.agents}` } });

/** What `response` answered, read whole: its status and its body. */
const statusAndBody = async (response: Response) => ({
	status: response.status,
	body: Schema.decodeUnknownSync(Schema.Json)(await response.json()),
});

/** A refusal as the edge answers it: JSON of its code and its message, and nothing else. */
const refused = (code: string) => ({ code, message: expect.any(String) });

/**
 * The development edge, with Messages mounted as it mounts it, behind a gate that refuses every
 * token, with `servers` and `challenge`.
 */
const edgeBehind = (servers: ReadonlyArray<string>, challenge?: string) => {
	const reason = "The token isn't one this gate takes.";

	return createEdge(
		{
			...DEV_PORTS,
			gate: () => ({
				authenticate: () =>
					Effect.fail(
						new Unauthorized(challenge === undefined ? { reason } : { reason, challenge }),
					),
				authorizationServers: Effect.succeed(servers),
			}),
		},
		[messagesMount(DEV_MESSAGES)],
	);
};

/** What `edge` answers `path` with `headers`, read whole: its status, its challenge and its body. */
const answerOf = async (edge: ReturnType<typeof edgeBehind>, path: string, headers = {}) => {
	const response = await edge.fetch(
		new Request(`https://messages.test${path}`, { headers }),
		env,
		createExecutionContext(),
	);

	return {
		status: response.status,
		challenge: response.headers.get("WWW-Authenticate"),
		body: await response.json(),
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

		const edge = createEdge(
			{
				...DEV_PORTS,
				gate: () => ({
					authenticate: () =>
						Effect.fail(new Unauthorized({ reason: "Send a bound token as DPoP.", challenge })),
					authorizationServers: Effect.succeed([]),
				}),
			},
			[messagesMount(DEV_MESSAGES)],
		);

		const response = await edge.fetch(
			new Request(`${BASE}/boards`, { headers: { Authorization: "Bearer bound" } }),
			env,
			createExecutionContext(),
		);

		expect(response.status).toBe(401);
		expect(response.headers.get("WWW-Authenticate")).toBe(challenge);
		expect(await response.json()).toEqual({
			code: "auth.unauthorized",
			message: "Send a bound token as DPoP.",
		});
	});

	it("points a 401 at the edge's protected resource metadata when the gate has an authorization server", async () => {
		const metadata = "/.well-known/oauth-protected-resource/mcp";
		const signedIn = edgeBehind(["https://login.example"]);
		const live = { Upgrade: "websocket", Authorization: "Bearer stale" };

		// Every route's 401 names where the edge's metadata is, the live socket's included: Messages'
		// tools are on the edge's /mcp, which it describes.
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

		// And the edge answers there, so the challenge never points at a 404.
		expect(await answerOf(signedIn, metadata)).toMatchObject({
			status: 200,
			challenge: null,
			body: {
				resource: "https://messages.test/mcp",
				authorization_servers: ["https://login.example"],
			},
		});

		// A gate's own challenge is kept, as a gate that takes bound tokens names its own.
		const bound = 'DPoP error="invalid_token", algs="ES256 EdDSA"';
		expect(
			(await answerOf(edgeBehind(["https://login.example"], bound), "/messages/v1/boards"))
				.challenge,
		).toBe(bound);

		// With no authorization server, the challenge is bare.
		const none = edgeBehind([]);
		expect((await answerOf(none, "/messages/v1/boards")).challenge).toBe('Bearer realm="loopback"');

		// Messages has no metadata of its own, as it has no MCP server of its own.
		expect(
			(await answerOf(signedIn, "/.well-known/oauth-protected-resource/messages/mcp")).status,
		).toBe(404);
	});

	it("lets a person's token read and watch, and refuses it every write as name.watch_only", async () => {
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
			expect(answer).toMatchObject({ status: 403, body: refused("name.watch_only") });
		}

		const following = await openLive(board, person, { holder: writer });
		expect(following).toMatchObject({
			refused: { status: 403, body: refused("name.watch_only") },
		});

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
			["request.invalid", 400, () => post("/wait", ada, { board })],
			["auth.unauthorized", 401, () => send("/boards")],
			["board.invalid", 422, () => post("/claim", ada, { name: "nameless-board" })],
			["name.invalid", 422, () => post("/claim", ada, { board })],
			["label.invalid", 422, () => post("/read", ada, { board, label: "Not A Key" })],
			[
				"labels.too_many",
				422,
				() => post("/post", ada, { as: reviewer, text: "Labels.", labels: tooManyLabels }),
			],
			["post.too_large", 422, () => post("/post", ada, { as: reviewer, text: "é".repeat(8193) })],
			["post.empty", 422, () => post("/post", ada, { as: reviewer })],
			["thread.not_found", 404, () => post("/read", ada, { board, thread: "t999999" })],
			["cursor.ahead", 409, () => post("/read", ada, { board, after: 999_999 })],
			["name.held", 409, () => post("/claim", ada, { board, name: "reviewer" })],
			["name.owned", 403, () => post("/claim", ada, { board, name: "author" })],
			[
				"name.not_held",
				409,
				() => post("/post", ada, { as: `${board}.not-a-token`, text: "Hello." }),
			],
			["claim.lost", 409, () => post("/post", ada, { as: lapsing, text: "Hello." })],
			["thread.held", 409, () => post("/claim", ada, { as: reviewer, thread: started.thread })],
			["name.watch_only", 403, () => post("/claim", TOKENS.ada.inbox, { board, name: "watcher" })],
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

		// Each states what happened, and leaves the move to make to the code (`NEXT`): a lost claim, that
		// it ended, and never that the name is to be claimed again.
		const lost = await post("/post", ada, { as: lapsing, text: "Hello again." });
		expect(lost.body).toEqual({
			code: "claim.lost",
			message: 'Your claim on "lapsing" has ended: it was taken over, released or lapsed.',
		});

		// A thread id the board could never have written is named as no thread of its, as is the
		// empty one a claim with a token and no thread sends.
		for (const thread of ["17", ""]) {
			// oxlint-disable-next-line no-await-in-loop -- one id after another
			const missing = await post("/claim", ada, { as: reviewer, thread });
			expect(missing.body, thread).toEqual({
				code: "thread.not_found",
				message: "This board has no thread with that id.",
			});
		}

		const named = await post("/claim", ada, { as: reviewer });
		expect(named.body).toEqual({
			code: "thread.not_found",
			message: "This board has no thread with that id.",
		});
	});

	it("maps a refusal no route makes yet, an entry not the caller's to remove, to 403", () => {
		expect(refusalOf(new EntryNotRemovable({ seq: 7 }))).toEqual({
			status: 403,
			body: {
				code: "entry.not_removable",
				message:
					"Entry 7 isn't yours to remove: only the person whose agent wrote a post or a reply removes it, calling as themselves.",
			},
		});
	});

	it("says what a rate refusal counts, and when to call again in whole seconds, as its own field", () => {
		expect(refusalOf(new RateLimited({ retryAfterSeconds: 12.2 }))).toEqual({
			status: 429,
			body: {
				code: "rate.limited",
				message:
					"This name has made 60 writes this minute, the most a minute takes: posts, replies, label changes, claims, releases and wait tasks started each count, a wait task as no name against its person, and a held wait counts none.",
				retryAfterSeconds: 13,
			},
		});
	});

	it("names a thread by its id only when the board could have written it", () => {
		expect(refusalOf(new ThreadNotFound({ thread: "t17" })).body.message).toBe(
			"This board has no thread t17.",
		);

		for (const thread of ["17", "", "t0", "T17", "t17 "]) {
			expect(refusalOf(new ThreadNotFound({ thread })).body.message, thread).toBe(
				"This board has no thread with that id.",
			);
		}
	});

	it("answers only /messages/*, and a path under it no route serves with its own 404", async () => {
		// A path under it that no route serves is the mount's own to answer.
		const unknown = await send("/nothing", { token: TOKENS.ada.agents });
		expect(unknown.status).toBe(404);
		expect(unknown.body).toEqual({ code: "not_found", message: "No such route." });

		// A path outside it is the edge's, which serves no such path either.
		const outside = await Promise.all(
			["/messages", "/messagesx/v1/boards", "/messages-v1/boards"].map(async (path) => {
				const answer = await exports.default.fetch(
					new Request(`https://messages.test${path}`, {
						headers: { Authorization: `Bearer ${TOKENS.ada.agents}` },
					}),
				);

				await answer.body?.cancel();

				return [path, answer.status];
			}),
		);

		expect(outside).toEqual([
			["/messages", 404],
			["/messagesx/v1/boards", 404],
			["/messages-v1/boards", 404],
		]);
	});

	it("answers only the codes the contract declares, and each of them", async () => {
		// Every refusal the domain declares, one of each, as the edge's table answers it; but a pause's,
		// whose code is the host's.
		const refusals = {
			BoardInvalid: new BoardInvalid(),
			NameInvalid: new NameInvalid(),
			LabelInvalid: new LabelInvalid(),
			TooManyLabels: new TooManyLabels(),
			PostTooLarge: new PostTooLarge(),
			TooManyAddressees: new TooManyAddressees(),
			PostToWithoutText: new PostToWithoutText(),
			PostEmpty: new PostEmpty(),
			ThreadNotFound: new ThreadNotFound({ thread: "t1" }),
			CursorAhead: new CursorAhead({ head: 1 }),
			NameHeld: new NameHeld({ name: "reviewer" }),
			NameOwned: new NameOwned({ name: "reviewer" }),
			NameNotHeld: new NameNotHeld(),
			ClaimLost: new ClaimLost({ name: "reviewer" }),
			ThreadHeld: new ThreadHeld({ thread: "t1" }),
			WatchOnly: new WatchOnly(),
			RateLimited: new RateLimited({ retryAfterSeconds: 1 }),
			EntryNotRemovable: new EntryNotRemovable({ seq: 1 }),
		} satisfies {
			readonly [Tag in Exclude<Refusal["_tag"], "Paused">]: Extract<Refusal, { _tag: Tag }>;
		};

		const answered = new Set<string>(
			Object.values(refusals).map((refusal) => refusalOf(refusal).body.code),
		);

		// And what the edge answers on the mount's paths itself, as it answers its own routes: the
		// contract's validator and the gate, a path no route serves, the live socket asked for without
		// an upgrade, a request from another revision of the contract, and a call that failed, as a
		// setting the deployment lacks, a core being made, or a defect.
		const board = freshBoard();
		const keyless = new MessagesCore(createExecutionContext(), { ...env, MESSAGES_KEY: "" });

		const answers = [
			await post("/claim", TOKENS.ada.agents, { board: "Not A Board", name: "x" }),
			await send("/boards"),
			await send("/nothing", { token: TOKENS.ada.agents }),
			await send(`/boards/${board}/live`, { token: TOKENS.ada.agents }),
			await send("/boards", {
				token: TOKENS.ada.agents,
				headers: { [REVISION_HEADER]: String(REVISION + 1) },
			}),
			await statusAndBody(await edgeWith(budgetsFor("free"), { core: () => keyless })(boards())),
			await statusAndBody(
				await failing(new RetryLater("This workspace's core is being made."))(boards()),
			),
		];

		const lines: Array<string> = [];

		const spies = (["debug", "info", "log", "warn", "error"] as const).map((method) =>
			vi.spyOn(console, method).mockImplementation((...written: Array<unknown>) => {
				lines.push(JSON.stringify(written));
			}),
		);

		const defect = await statusAndBody(
			await failing(new Error("A core that can't be reached."))(boards()),
		);

		for (const spy of spies) {
			spy.mockRestore();
		}

		const read = [...answers, defect].map(({ status, body }) => ({ status, body }));

		expect(read).toEqual(
			[
				[400, "request.invalid"],
				[401, "auth.unauthorized"],
				[404, "not_found"],
				[426, "live.upgrade_required"],
				[409, "reload"],
				[500, "server.not_configured"],
				[503, "core.retry_later"],
				[500, "server.defect"],
			].map(([status, code]) => ({ status, body: expect.objectContaining({ code }) })),
		);

		expect(lines.some((line) => line.includes("edge.request_died"))).toBe(true);

		for (const { body } of read) {
			answered.add(Schema.decodeUnknownSync(Schema.Struct({ code: Schema.String }))(body).code);
		}

		const declared = new Set<string>(CODES);

		expect([...answered].filter((code) => !declared.has(code)).toSorted()).toEqual([]);

		// Each declared code is one of these but a 406's, `request.not_acceptable`, which only a route
		// that chooses its type by what its caller accepts answers (`RouteDeps.notAcceptable`), as the
		// server's routes do: every route here answers the type its handler chose.
		expect([...declared].filter((code) => !answered.has(code))).toEqual(["request.not_acceptable"]);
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
		// Where it failed is logged: the core's boundary line says its call failed, naming the call and
		// its incident, and the mount's adapter pages it as it reads the answer, an error naming the
		// same incident, the first alerted Worker to read it,
		const core = lines.filter((line) => line.includes("boundary.call_failed"));
		const paged = lines.filter((line) => line.includes("messages.core_failed"));
		expect(core).toHaveLength(1);
		expect(paged).toHaveLength(1);
		expect(paged[0]).toContain('"error.type":"CallDied"');
		const incident = /"loopback\.incident\.id":"([^"]+)"/.exec(core[0] ?? "")?.[1];
		expect(incident).toEqual(expect.any(String));
		expect(paged[0]).toContain(`"loopback.incident.id":"${incident}"`);

		// The page names the request too, whose id is the incident the client was told.
		const { message } = Schema.decodeUnknownSync(Schema.Struct({ message: Schema.String }))(
			failed.body,
		);

		const told = /Incident (\S+)\.$/.exec(message)?.[1];

		expect(told).toEqual(expect.any(String));
		expect(paged[0]).toContain(`"loopback.request.id":"${told}"`);
		// but no line holds what the agent wrote.
		expect(lines.filter((line) => line.includes(secret))).toEqual([]);
	});
});

// A deployment's own adapter over the binding `of` answers writes its lines with no sight of the
// mount's: so `of` is handed the request's id, the one the edge's lines and its incidents name, and
// an adapter's line for this request can name it too.
describe("Messages' cores, asked for a request's core", () => {
	it("are handed the request's id, the Ray it came with, for the lines an adapter writes of it", async () => {
		const ray = "8f1c2d3e4a5b6c7d-LHR";
		const requests: Array<string> = [];

		const edge = createEdge(DEV_PORTS, [
			messagesMount<DevEnv>({
				cores: (bound) => ({
					of: (workspace, access, requestId) => {
						requests.push(requestId);

						return DEV_MESSAGES.cores(bound).of(workspace, access, requestId);
					},
				}),
			}),
		]);

		const answer = await edge.fetch(
			new Request(`${BASE}/boards`, {
				headers: { Authorization: `Bearer ${TOKENS.ada.agents}`, "CF-Ray": ray },
			}),
			env,
			createExecutionContext(),
		);

		expect((await statusAndBody(answer)).status).toBe(200);
		expect(requests).toEqual([ray]);
	});
});
