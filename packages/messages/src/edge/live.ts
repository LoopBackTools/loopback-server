import { RETRY_AFTER_SECONDS } from "@loopbacktools/server/edge";
import { isCallFailed } from "@loopbacktools/server/log";
import { Option, Result } from "effect";
import { FOR_HEADER, LABEL_HEADER, problem } from "../contract/index.ts";
import { WatchOnly } from "../domain/errors.ts";
import { refusalOf } from "../domain/refusals.ts";
import type { RefusalStatus } from "../domain/refusals.ts";
import { liveUpgrade, percentDecoded } from "../rpc/types.ts";
import type { LiveInput, Refusal } from "../rpc/types.ts";
import { Board_livePath, Board_liveQuery } from "./generated/schemas.gen.ts";
import { liveRefusal, UndeclaredRefusal } from "./handlers.ts";
import type { MessagesCall } from "./handlers.ts";

/**
 * A board's live socket, over HTTP (docs/messages.md, "Following a board over MCP Events"): a
 * WebSocket upgrade to `/messages/v1/boards/{board}/live`, which the core hands on to the board,
 * whose socket comes back through it. Its query takes `read`'s filters `after`, `thread` and
 * `author`; its `Loopback-Messages-Label` header the label filter, and its `Loopback-Messages-For`
 * header a holder token, for what reaches the name: headers, so no address holds a label's value or
 * a token. A label in the query is refused, never passed over: a socket that ignored it would send
 * more than its client asked for. The label is percent-encoded UTF-8, as `encodeURIComponent` writes
 * it, since a label's value may be any text and a header's value is bytes, which a client refuses or
 * mangles past ASCII (`labelIn`); a holder token is ASCII already, a board's name (`NAME_PATTERN`), a
 * dot and base64url, and goes as it is. The board refuses what a read of the same would be refused,
 * and the refusal is answered here as every route answers one. A socket for a name,
 * which acts as the name, is refused a person's own credential before the core, as every call for a
 * name is (`asName`). The socket closes once the credential it was opened with runs out.
 *
 * The mount's own route, before the generated ones (index.ts): a generated route answers a 101 with
 * no socket, so it can't hand one back.
 */

/**
 * The label filter a socket's `Loopback-Messages-Label` header percent-encodes, `encoded`, or why
 * it is refused: it doesn't decode (`percentDecoded`). One that decodes to a filter no label may be
 * is the board's to refuse, as a read's is, `label.invalid`.
 */
const labelIn = (encoded: string): Result.Result<string, string> =>
	Option.match(percentDecoded(encoded), {
		onNone: () =>
			Result.fail(
				`The ${LABEL_HEADER} header is the label filter percent-encoded, as encodeURIComponent writes it.`,
			),
		onSome: Result.succeed,
	});

/** Every status the live socket's refusals are at, as the contract declares them. */
const LIVE_REFUSALS: ReadonlySet<number> = new Set([403, 404, 409, 422]);

/** The headers of an upgrade the core and the board are handed: the upgrade's own, never a credential. */
const upgradeHeaders = (request: Request): Headers => {
	const headers = new Headers();

	for (const [name, value] of request.headers) {
		if (name === "upgrade" || name === "connection" || name.startsWith("sec-websocket-")) {
			headers.set(name, value);
		}
	}

	return headers;
};

/** A request that doesn't match the contract, as every route refuses one, or as `message` says. */
const invalid = (message = "The request does not match the API contract.") =>
	Response.json(problem("request.invalid", message), { status: 400 });

/** A refusal of the live socket's, at its status, as every route answers one. */
const refused = ({ status, body }: Refusal<RefusalStatus>): Response => {
	if (!LIVE_REFUSALS.has(status)) {
		throw new UndeclaredRefusal("Board_live", body.code);
	}

	return Response.json({ code: body.code, message: body.message }, { status });
};

/**
 * A live socket whose store didn't answer, as the inbox's event socket answers one: 503
 * `core.retry_later`, with `Retry-After`, so a client tries again whichever core it reached. Its
 * adapter paged it as it read it.
 */
const storeUnreached = () =>
	Response.json(problem("core.retry_later", "A store didn't answer. Try again."), {
		status: 503,
		headers: { "Retry-After": String(RETRY_AFTER_SECONDS) },
	});

/** Whether a failure is the core's adapter's word that a store didn't answer. */
const unreached = (cause: unknown) => isCallFailed(cause) && cause.code === "StoreUnreachable";

/**
 * Opens the live socket `request` asks for on `board`, for the call's caller: the board's 101, with
 * the socket, or its refusal. A store that didn't answer is answered 503 `core.retry_later`, whether
 * the core answered it so or, as a 0.10.0 core does, threw it (`storeUnreached`); any other socket it
 * couldn't open is thrown as its adapter raised it (`CallFailed`).
 */
export const openLive = async (
	request: Request,
	board: string | undefined,
	call: MessagesCall,
): Promise<Response> => {
	const { searchParams } = new URL(request.url);
	const path = Board_livePath.safeParse({ board });
	const query = Board_liveQuery.safeParse(Object.fromEntries(searchParams));
	const encoded = request.headers.get(LABEL_HEADER);
	const label = encoded === null ? undefined : labelIn(encoded);
	const held = request.headers.get(FOR_HEADER);

	if (searchParams.has("label")) {
		return invalid(`A label filter is a header, ${LABEL_HEADER}, so no address holds its value.`);
	}

	if (!path.success || !query.success) {
		return invalid();
	}

	if (label !== undefined && Result.isFailure(label)) {
		return invalid(label.failure);
	}

	const filters: LiveInput = { board: path.data.board, ...query.data };
	const labelled: LiveInput = label === undefined ? filters : { ...filters, label: label.success };
	const input: LiveInput = held === null ? labelled : { ...labelled, for: held };

	if (held !== null && call.as !== "agent") {
		return refused(refusalOf(new WatchOnly()));
	}

	const core = await call.core();
	let answer: Response;

	try {
		answer = await core.fetch(
			liveUpgrade({ caller: call.caller, input, until: call.expiresAt }, upgradeHeaders(request)),
		);
	} catch (error) {
		if (unreached(error)) {
			return storeUnreached();
		}

		throw error;
	}

	if (answer.status === 101) {
		return answer;
	}

	try {
		return refused(await liveRefusal(answer));
	} catch (error) {
		if (unreached(error)) {
			return storeUnreached();
		}

		throw error;
	}
};
