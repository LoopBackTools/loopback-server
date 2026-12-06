import { env, exports } from "cloudflare:workers";
import { Schema } from "effect";
import { Claimed, LiveFrame, Page, Posted } from "../../src/contract/schema.ts";
import type {
	ClaimInput,
	PostInput,
	ReadInput,
	ReleaseInput,
	WaitInput,
} from "../../src/contract/index.ts";
import type { Entry } from "../../src/contract/schema.ts";

/** Where the development edge serves Messages' HTTP API. */
export const BASE = "https://messages.test/messages/v1";

/** A person's two tokens: their own credential's, which only reads and watches, and their agents'. */
interface Tokens {
	readonly inbox: string;
	readonly agents: string;
}

/**
 * The two people the test Worker's `LOOPBACK_TOKENS` lets in, by their tokens.
 *
 * SAFETY: the test project's config sets LOOPBACK_TOKENS to the JSON of these two people's tokens.
 */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the setting is read as the test's config writes it: checking it would add a refusal no test makes
export const TOKENS = JSON.parse(env.LOOPBACK_TOKENS) as {
	readonly ada: Tokens;
	readonly bo: Tokens;
};

/** A board no test has touched, in the one workspace the token gate opens. */
export const freshBoard = () => `board-${crypto.randomUUID().slice(0, 8)}`;

/** An answer, its whole body read: as JSON when it is JSON, and otherwise as text. */
export interface Answer {
	readonly status: number;
	readonly headers: Headers;
	readonly body: Schema.Json;
}

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

/** A body read as JSON, or as the text it is when it isn't JSON. */
const parsed = (text: string): Schema.Json => {
	try {
		return decodeJson(text);
	} catch {
		return text;
	}
};

/** Sends a request to the development edge, as a client does, with `token` as its bearer token. */
export const send = async (
	path: string,
	{ token, ...init }: RequestInit & { readonly token?: string } = {},
): Promise<Answer> => {
	const headers = new Headers(init.headers);

	if (token !== undefined) {
		headers.set("Authorization", `Bearer ${token}`);
	}

	const response = await exports.default.fetch(new Request(`${BASE}${path}`, { ...init, headers }));

	return {
		status: response.status,
		headers: response.headers,
		body: parsed(await response.text()),
	};
};

/** What a test POSTs: one of the contract's inputs, or a near miss of one, which it refuses. */
type Input = ClaimInput | ReleaseInput | PostInput | ReadInput | WaitInput;

/** POSTs `body` to `path`, as JSON, with `token`. */
export const post = (path: string, token: string, body: Input) =>
	send(path, {
		method: "POST",
		token,
		body: JSON.stringify(body),
		headers: { "Content-Type": "application/json" },
	});

/** What an answer that succeeded holds, read by `schema`: one that didn't fails the test, saying so. */
export const ok = <A>(answer: Answer, schema: Schema.Codec<A, unknown>): A => {
	if (answer.status !== 200) {
		throw new Error(`Expected 200, got ${answer.status}: ${JSON.stringify(answer.body)}`);
	}

	return Schema.decodeUnknownSync(schema)(answer.body);
};

/** Takes `name` on `board` for one of the person's agents, `agents` its token, and answers the holder token. */
export const holderToken = async (agents: string, board: string, name: string) =>
	ok(await post("/claim", agents, { board, name }), Claimed).token;

/** A post or a reply as the name `as` holds, through one of its person's agents, `agents`. */
export const posted = async (agents: string, body: PostInput) =>
	ok(await post("/post", agents, body), Posted);

/** A read through `token`, answering its page. */
export const pageOf = async (token: string, body: ReadInput) =>
	ok(await post("/read", token, body), Page);

/** The seq of each entry. */
export const seqs = (entries: ReadonlyArray<Entry>) => entries.map(({ seq }) => seq);

/** The sockets the tests opened, for `closeAll` to close after each test. */
const opened = new Set<WebSocket>();

/** A live socket a test opened: the frames it has received, and how it closed, once it has. */
export interface Live {
	readonly socket: WebSocket;
	readonly frames: Array<LiveFrame>;
	/** Every entry received, in the order it came. */
	readonly entries: () => ReadonlyArray<Entry>;
	/** Waits until `check` holds of what has come, failing after `ms`. */
	readonly until: (check: (live: Live) => boolean, ms?: number) => Promise<void>;
	readonly closed: Promise<CloseEvent>;
}

/** What opening a live socket came to: the socket, or the answer it was refused with. */
export type Opened = { readonly live: Live } | { readonly refused: Answer };

const decodeFrame = Schema.decodeUnknownSync(Schema.fromJsonString(LiveFrame));

/**
 * Opens `board`'s live socket with `token`, its query `query`, its label filter `label`, and for a
 * name's token `holder`, as a client does: a WebSocket upgrade, unless `upgrade` is false, with the
 * label percent-encoded in its header, as a header value carries bytes, not text.
 */
export const openLive = async (
	board: string,
	token: string | undefined,
	{
		query = {},
		label,
		holder,
		upgrade = true,
	}: {
		readonly query?: Readonly<Record<string, string>>;
		readonly label?: string | undefined;
		readonly holder?: string | undefined;
		readonly upgrade?: boolean;
	} = {},
): Promise<Opened> => {
	const url = new URL(`${BASE}/boards/${board}/live`);

	for (const [key, value] of Object.entries(query)) {
		url.searchParams.set(key, value);
	}

	const headers = new Headers();

	if (upgrade) {
		headers.set("Upgrade", "websocket");
	}

	if (token !== undefined) {
		headers.set("Authorization", `Bearer ${token}`);
	}

	if (label !== undefined) {
		headers.set("Loopback-Messages-Label", encodeURIComponent(label));
	}

	if (holder !== undefined) {
		headers.set("Loopback-Messages-For", holder);
	}

	const response = await exports.default.fetch(new Request(url, { headers }));
	const socket = response.webSocket;

	if (socket === null) {
		return {
			refused: {
				status: response.status,
				headers: response.headers,
				body: parsed(await response.text()),
			},
		};
	}

	accepted(socket);

	const frames: Array<LiveFrame> = [];
	const heard = new Set<() => void>();

	socket.addEventListener("message", ({ data }) => {
		frames.push(decodeFrame(data));

		for (const hear of heard) {
			hear();
		}
	});

	const closed = new Promise<CloseEvent>((resolve) => {
		socket.addEventListener("close", (event) => {
			resolve(event);

			for (const hear of heard) {
				hear();
			}
		});
	});

	const live: Live = {
		socket,
		frames,
		entries: () => frames.flatMap((frame) => (frame.type === "entries" ? frame.entries : [])),
		until: (check, ms = 5000) =>
			new Promise<void>((resolve, reject) => {
				const hear = () => {
					if (check(live)) {
						clearTimeout(timer);
						heard.delete(hear);
						resolve();
					}
				};

				const timer = setTimeout(() => {
					heard.delete(hear);
					reject(new Error(`Not heard in ${ms} ms: ${JSON.stringify(frames)}`));
				}, ms);

				heard.add(hear);
				hear();
			}),
		closed,
	};

	return { live };
};

/** The live socket `opening` opened, failing the test with its refusal when it was refused. */
export const liveOf = (opening: Opened): Live => {
	if ("refused" in opening) {
		throw new Error(`The live socket was refused: ${JSON.stringify(opening.refused)}`);
	}

	return opening.live;
};

/** Accepts a socket a test opened itself, keeping it for `closeAll`. */
export const accepted = (socket: WebSocket): WebSocket => {
	socket.accept();
	opened.add(socket);

	return socket;
};

/** Closes every socket a test opened. */
export const closeAll = () => {
	for (const socket of opened) {
		try {
			socket.close(1000, "The test is done.");
		} catch {
			// Closed already, as the board closes a socket it ends.
		}
	}

	opened.clear();
};
