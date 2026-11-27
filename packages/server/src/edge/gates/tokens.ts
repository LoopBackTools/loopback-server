import { Effect, Predicate } from "effect";
import type { Schema } from "effect";
import { NAME_MAX, nameProblem } from "../../names.ts";
import type { NameProblem } from "../../names.ts";
import { NotConfigured } from "../problems.ts";
import { Unauthorized } from "../ports.ts";
import type { Access, Gate, People } from "../ports.ts";

/**
 * What the token gate's setting must be: `LOOPBACK_TOKENS`, a JSON object from each person's id to
 * their two tokens, `inbox`, which their inbox holds, and `agents`, which their agents hold. Only the
 * inbox's answers an ask, so an agent can't answer its own. A deployment reads it on every isolate,
 * and may check it before it deploys anything, so both refuse with the same words, which name a
 * person and the setting's shape, and never a token.
 */

/** The shortest token accepted: long enough that guessing it is hopeless. */
const MIN_TOKEN_LENGTH = 32;

/** What every refusal ends with: the setting's shape, and how to make a token for it. */
const TOKENS_HELP =
	'LOOPBACK_TOKENS gives each person two tokens, one for their inbox and one for their agents, as {"owner": {"inbox": "<token>", "agents": "<token>"}}. Generate each with `openssl rand -hex 32`.';

/**
 * The people a map lets in, each with the token their inbox holds and the one their agents hold, or
 * why the map can't be trusted.
 */
export type Tokens =
	| {
			readonly people: ReadonlyArray<{
				readonly id: string;
				readonly inbox: string;
				readonly agents: string;
			}>;
	  }
	| { readonly problem: string };

const refused = (why: string): Tokens => ({ problem: `${why} ${TOKENS_HELP}` });

/**
 * Why a person's name breaks the rule every display name is held to (`nameProblem`), as the refusal
 * says it: the reason, never the name, which may hold what doesn't show.
 */
const NAME_REFUSALS: Readonly<Record<NameProblem, string>> = {
	blank: "LOOPBACK_TOKENS has a person with no name.",
	tooLong: `LOOPBACK_TOKENS names someone with more than ${NAME_MAX} characters in their name: shorten it.`,
	unshown:
		"LOOPBACK_TOKENS names someone with a character in their name that shows nothing, or a control character: take it out.",
};

/**
 * The people `LOOPBACK_TOKENS` names. A map that can't be trusted is refused outright: one that isn't
 * a JSON object or is empty; a person with no name, with space before or after it, with a name the
 * rule every display name is held to refuses (`nameProblem`), or with one as long as a token; a
 * person without both tokens, or with anything else; and a token that is short, one character
 * repeated, the same as the person's other token, or someone else's too.
 */
export const readTokens = (setting: string): Tokens => {
	let parsed: unknown;

	try {
		parsed = JSON.parse(setting);
	} catch {
		return refused("LOOPBACK_TOKENS must be a JSON object.");
	}

	if (!isObject(parsed)) {
		return refused("LOOPBACK_TOKENS must be a JSON object.");
	}

	const entries = Object.entries(parsed);

	if (entries.length === 0) {
		return refused("LOOPBACK_TOKENS has no one in it.");
	}

	// Whose each token is so far, so that no token is anyone's twice.
	const holders = new Map<string, { readonly id: string; readonly slot: string }>();

	const people: Array<{ readonly id: string; readonly inbox: string; readonly agents: string }> =
		[];

	for (const [id, tokens] of entries) {
		if (id.trim() === "") {
			return refused(NAME_REFUSALS.blank);
		}

		// A name kept with its space is one a tool that trims what it's given never finds, so its
		// person could never be removed. Refused without being repeated, as the space may not show.
		if (id.trim() !== id) {
			return refused(
				"LOOPBACK_TOKENS names someone with space before or after their name: take it out.",
			);
		}

		// A person is named by their id, so it is held to the rule every display name is: one with a
		// character that shows nothing reads as another, and a tool that compares what it's given never
		// finds it. Refused for the reason, without being repeated, as what breaks it may not show.
		const problem = nameProblem(id);

		if (problem !== undefined) {
			return refused(NAME_REFUSALS[problem]);
		}

		// A name as long as a token is most likely one, the map written the wrong way round: it is
		// refused without being repeated, since every refusal after this one names the person.
		if (id.length >= MIN_TOKEN_LENGTH) {
			return refused(
				`LOOPBACK_TOKENS names someone with ${id.length} characters, as long as a token: put each person's name first.`,
			);
		}

		// One token alone, a list or nothing: the inbox's token must be apart from the agents', or
		// their agents could answer for them.
		if (!isObject(tokens)) {
			return refused(
				`LOOPBACK_TOKENS gives "${id}" something other than their two tokens, which keep their agents from answering their asks.`,
			);
		}

		const { inbox, agents } = tokens;

		if (inbox === undefined) {
			return refused(`LOOPBACK_TOKENS has no inbox token for "${id}".`);
		}

		if (agents === undefined) {
			return refused(`LOOPBACK_TOKENS has no agents token for "${id}".`);
		}

		// Anything else is refused without being named: a key in the wrong place may be a token.
		if (Object.keys(tokens).length !== 2) {
			return refused(
				`LOOPBACK_TOKENS gives "${id}" something besides their inbox and agents tokens.`,
			);
		}

		if (!Predicate.isString(inbox)) {
			return refused(`The inbox token for "${id}" in LOOPBACK_TOKENS must be a string.`);
		}

		if (!Predicate.isString(agents)) {
			return refused(`The agents token for "${id}" in LOOPBACK_TOKENS must be a string.`);
		}

		for (const [slot, token] of [
			["inbox", inbox],
			["agents", agents],
		] as const) {
			const named = `The ${slot} token for "${id}" in LOOPBACK_TOKENS`;

			if (token.length < MIN_TOKEN_LENGTH) {
				return refused(`${named} is shorter than ${MIN_TOKEN_LENGTH} characters.`);
			}

			if (new Set(token).size === 1) {
				return refused(`${named} is one character repeated, which anyone could guess.`);
			}

			const holder = holders.get(token);

			// The inbox's comes first, so a person's own second token can only match it.
			if (holder?.id === id) {
				return refused(
					`LOOPBACK_TOKENS gives "${id}" the same token for their inbox and their agents, so their agents could answer for them.`,
				);
			}

			if (holder !== undefined) {
				return refused(
					`In LOOPBACK_TOKENS the ${holder.slot} token for "${holder.id}" and the ${slot} token for "${id}" are the same: give each their own.`,
				);
			}

			holders.set(token, { id, slot });
		}

		people.push({ id, inbox, agents });
	}

	return { people };
};

/** A JSON object, as opposed to a list, `null` or a value. */
const isObject = (value: unknown): value is Schema.JsonObject => Predicate.isObject(value);

/**
 * The bearer token a request presents. Only ever a header: Cloudflare redacts `Authorization` from
 * its logs, while a token sent any other way (a WebSocket subprotocol, say) would be logged in full.
 * Browsers open the event socket with a one-time ticket instead.
 */
export const credentialOf = (request: Request): string | undefined =>
	/^Bearer\s+(\S+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];

/**
 * The space a token-gated deployment serves. Published for a deployment's own calls to its core,
 * which name the space, as `removePerson` does.
 */
export const DEFAULT_SPACE = "default";

const digest = (text: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));

/**
 * A token a deployment's setting names: whose it is, whether their inbox or their agents hold it,
 * and its digest.
 */
interface Credential {
	readonly id: string;
	readonly as: Access["as"];
	readonly digest: ArrayBuffer;
}

/**
 * Every token a setting names, two for each person, digested, or the deployment refused for a map it
 * can't trust. The inbox's lets the person in as themselves, and the agents' as their agents.
 */
const credentialsIn = (setting: string): Effect.Effect<ReadonlyArray<Credential>> => {
	const tokens = readTokens(setting);

	if ("problem" in tokens) {
		return Effect.die(new NotConfigured(tokens.problem));
	}

	return Effect.promise(() =>
		Promise.all(
			tokens.people.flatMap(({ id, inbox, agents }) => [
				digest(inbox).then((digested) => ({ id, as: "person" as const, digest: digested })),
				digest(agents).then((digested) => ({ id, as: "agent" as const, digest: digested })),
			]),
		),
	);
};

/**
 * A gate that opens a deployment's one space to each person its `LOOPBACK_TOKENS` setting names, as
 * that person: a friend given tokens of their own is someone else in the same inbox. Their inbox's
 * token lets them in as the person (`as: "person"`), and their agents' as one of their agents
 * (`as: "agent"`), who may do everything but answer, snooze or archive an ask. A presented token is
 * digested and compared in constant time with every token, all of them every time, so neither whose
 * it is, which of theirs it is, nor how many there are leaks through timing. The setting is checked
 * once, on first use; one that can't be trusted answers every request with `NotConfigured`. A token
 * never expires, carries no claims, says nothing of a sign-in, so its freshness is unbounded, and the
 * workspace is the space.
 */
export const tokensGate = (setting: string): Gate => {
	const credentials = Effect.runSync(Effect.cached(credentialsIn(setting)));

	return {
		authenticate: (request) =>
			Effect.gen(function* () {
				const every = yield* credentials;
				const presented = credentialOf(request);

				if (presented === undefined) {
					return yield* new Unauthorized({ reason: "A bearer token is required." });
				}

				const actual = yield* Effect.promise(() => digest(presented));

				// Every token's digest is compared, the match included: `find` would stop at the match, and
				// how long that takes would say whose token it is.
				// oxlint-disable-next-line unicorn/prefer-array-find -- find stops at the match, so how long the check takes would say whose token it is
				const [credential] = every.filter((candidate) =>
					crypto.subtle.timingSafeEqual(candidate.digest, actual),
				);

				if (credential === undefined) {
					return yield* new Unauthorized({ reason: "The token is not valid." });
				}

				return {
					access: {
						workspace: DEFAULT_SPACE,
						space: DEFAULT_SPACE,
						actor: { id: credential.id, name: credential.id },
						role: "owner",
						as: credential.as,
					},
					expiresAt: Number.POSITIVE_INFINITY,
					// A token says nothing of a sign-in, so there is none to bound.
					freshUntil: "unbounded",
					claims: {},
				};
			}),
		authorizationServers: Effect.succeed([]),
	};
};

/**
 * Who a token-gated deployment's groups can hold and its threads be shared with: each person its
 * `LOOPBACK_TOKENS` setting names, once, in the setting's order, named by their id, as the gate
 * names them, with no email. Their inbox's and their
 * agents' tokens are one person. The deployment has one space, which everyone's access opens, so
 * every caller is answered the same. A setting that can't be trusted answers `NotConfigured`, as
 * the gate does.
 */
export const tokensPeople = (setting: string): People => {
	const tokens = readTokens(setting);

	const everyone =
		"problem" in tokens
			? Effect.die(new NotConfigured(tokens.problem))
			: Effect.succeed(tokens.people.map(({ id }) => ({ id, name: id })));

	return { list: () => everyone };
};
