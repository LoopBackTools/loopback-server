import { Effect } from "effect";
import { NotConfigured } from "../problems.ts";
import { type Gate, Unauthorized } from "../ports.ts";

/**
 * What the token gate's setting must be: `LOOPBACK_TOKENS`, a JSON object from each person's id to
 * their token. A deployment reads it on every isolate, and may check it before it deploys anything,
 * so both refuse with the same words, which name a person and never a token.
 */

/** The shortest token accepted: long enough that guessing it is hopeless. */
export const MIN_TOKEN_LENGTH = 32;

const MAKE_ONE = "Generate one with `openssl rand -hex 32`.";

/** The people a map lets in, each with their token, or why the map can't be trusted. */
export type Tokens =
	| { readonly people: ReadonlyArray<{ readonly id: string; readonly token: string }> }
	| { readonly problem: string };

/**
 * The people `LOOPBACK_TOKENS` names. A map that can't be trusted is refused outright: one that isn't
 * a JSON object or is empty, a person with no name, and a token that is short, one character
 * repeated, or another person's too.
 */
export const readTokens = (setting: string): Tokens => {
	const notAMap = `LOOPBACK_TOKENS must be a JSON object from each person to their token, such as {"owner": "<token>"}. ${MAKE_ONE}`;
	let parsed: unknown;
	try {
		parsed = JSON.parse(setting);
	} catch {
		return { problem: notAMap };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return { problem: notAMap };
	}
	const entries = Object.entries(parsed);
	if (entries.length === 0) {
		return {
			problem: `LOOPBACK_TOKENS has no one in it: put each person's token in it, as {"owner": "<token>"}. ${MAKE_ONE}`,
		};
	}
	const holders = new Map<string, string>();
	const people: { readonly id: string; readonly token: string }[] = [];
	for (const [id, token] of entries) {
		// A name as long as a token is most likely one, the map written the wrong way round: it is
		// refused without being repeated, since every other refusal names the person.
		if (id.length >= MIN_TOKEN_LENGTH) {
			return {
				problem: `LOOPBACK_TOKENS names someone with ${id.length} characters, as long as a token: put each person's name first, as {"owner": "<token>"}.`,
			};
		}
		if (id.trim() === "") {
			return {
				problem:
					'LOOPBACK_TOKENS has a person with no name: give each person a name, as in {"owner": "<token>"}.',
			};
		}
		if (typeof token !== "string") {
			return { problem: `The token for "${id}" in LOOPBACK_TOKENS must be a string. ${MAKE_ONE}` };
		}
		if (token.length < MIN_TOKEN_LENGTH) {
			return {
				problem: `The token for "${id}" in LOOPBACK_TOKENS is shorter than ${MIN_TOKEN_LENGTH} characters. ${MAKE_ONE}`,
			};
		}
		if (new Set(token).size === 1) {
			return {
				problem: `The token for "${id}" in LOOPBACK_TOKENS is one character repeated, which anyone could guess. ${MAKE_ONE}`,
			};
		}
		const holder = holders.get(token);
		if (holder !== undefined) {
			return {
				problem: `"${holder}" and "${id}" have the same token in LOOPBACK_TOKENS: give each person their own. ${MAKE_ONE}`,
			};
		}
		holders.set(token, id);
		people.push({ id, token });
	}
	return { people };
};

/**
 * The bearer token a request presents. Only ever a header: Cloudflare redacts `Authorization` from
 * its logs, while a token sent any other way (a WebSocket subprotocol, say) would be logged in full.
 * Browsers open the event socket with a one-time ticket instead.
 */
export const credentialOf = (request: Request): string | undefined =>
	/^Bearer\s+(\S+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];

/** The space a token-gated deployment serves. */
export const DEFAULT_SPACE = "default";

const digest = (text: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));

/** Someone a deployment's tokens let in, with their token's digest. */
interface Person {
	readonly id: string;
	readonly digest: ArrayBuffer;
}

/** The people a setting lets in, digested, or the deployment refused for a map it can't trust. */
const peopleIn = (setting: string): Effect.Effect<ReadonlyArray<Person>> => {
	const tokens = readTokens(setting);
	if ("problem" in tokens) return Effect.die(new NotConfigured(tokens.problem));
	return Effect.promise(() =>
		Promise.all(tokens.people.map(async ({ id, token }) => ({ id, digest: await digest(token) }))),
	);
};

/**
 * A gate that opens a deployment's one space to each person its `LOOPBACK_TOKENS` setting names, as
 * that person: a friend given a token of their own is someone else in the same inbox. A presented
 * token is digested and compared in constant time with every person's, all of them every time, so
 * neither whose it is nor how many there are leaks through timing. The setting is checked once, on
 * first use; one that can't be trusted answers every request with `NotConfigured`. A token never
 * expires, carries no claims, and the workspace is the space.
 */
export const tokensGate = (setting: string): Gate => {
	const people = Effect.runSync(Effect.cached(peopleIn(setting)));
	return {
		authenticate: (request) =>
			Effect.gen(function* () {
				const everyone = yield* people;
				const presented = credentialOf(request);
				if (presented === undefined) {
					return yield* new Unauthorized({ reason: "A bearer token is required." });
				}
				const actual = yield* Effect.promise(() => digest(presented));
				// Every person's digest is compared, the match included: `find` would stop at the match, and
				// how long that takes would say whose token it is.
				// oxlint-disable-next-line unicorn/prefer-array-find
				const [person] = everyone.filter((candidate) =>
					crypto.subtle.timingSafeEqual(candidate.digest, actual),
				);
				if (person === undefined) {
					return yield* new Unauthorized({ reason: "The token is not valid." });
				}
				return {
					access: {
						workspace: DEFAULT_SPACE,
						space: DEFAULT_SPACE,
						actor: { id: person.id, name: person.id },
						role: "owner",
					},
					expiresAt: Number.POSITIVE_INFINITY,
					claims: {},
				};
			}),
		authorizationServers: Effect.succeed([]),
	};
};
