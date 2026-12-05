import { Cause, Effect, Exit } from "effect";
import { assert, describe, expect, it } from "vitest";
import { DEFAULT_SPACE, readTokens, tokensGate } from "../../src/edge/gates/tokens.ts";
import { NotConfigured } from "../../src/edge/problems.ts";
import type { Admitted } from "../../src/edge/ports.ts";

const TOKENS = {
	owner: { inbox: "a".repeat(31) + "b", agents: "e".repeat(31) + "f" },
	ada: { inbox: "c".repeat(31) + "d", agents: "g".repeat(31) + "h" },
};

const SETTING = JSON.stringify(TOKENS);

const ADA = {
	workspace: "default",
	space: "default",
	actor: { id: "ada", name: "ada" },
	role: "owner",
} as const;

/** The setting's shape, which every refusal names. */
const TOKENS_FORM = '{"owner": {"inbox": "<token>", "agents": "<token>"}}';

const asking = (token: string | null) =>
	new Request("https://edge.test/whoami", {
		headers: token === null ? {} : { Authorization: `Bearer ${token}` },
	});

const admit = (setting: string, token: string | null) =>
	Effect.runPromiseExit(tokensGate(setting).authenticate(asking(token)));

/** What an exit failed with: the declared error, or the defect. */
const failure = (exit: Exit.Exit<Admitted, unknown>) => {
	if (Exit.isSuccess(exit)) {
		throw new Error("expected a failure");
	}

	return Cause.squash(exit.cause);
};

/**
 * What of `name` a text repeats: each character that isn't plain printable ASCII, which is the
 * invisible one or a control character, and each run of six characters of it. A message that says
 * why a name is refused repeats none of them, since what breaks the rule may not show, and the
 * rest of the name is a person's to keep out of a log.
 */
const echoesOf = (text: string, name: string): ReadonlyArray<string> => {
	const characters = Array.from(name);

	const hidden = characters.filter((character) => {
		const point = character.codePointAt(0) ?? 0;

		return point < 0x20 || point > 0x7e;
	});

	const runs = characters.flatMap((_, index) => {
		const run = characters.slice(index, index + 6);

		return run.length === 6 ? [run.join("")] : [];
	});

	return [...new Set([...hidden, ...runs])].filter((part) => text.includes(part));
};

describe("a deployment's tokens", () => {
	it("lets each person in with their inbox's token, as the person, to the one space, never expiring, with no claims and no sign-in to bound", async () => {
		const owner = await admit(SETTING, TOKENS.owner.inbox);
		expect(owner).toEqual(
			Exit.succeed({
				access: {
					workspace: DEFAULT_SPACE,
					space: DEFAULT_SPACE,
					actor: { id: "owner", name: "owner" },
					role: "owner",
					as: "person",
				},
				expiresAt: Infinity,
				freshUntil: "unbounded",
				claims: {},
			}),
		);
		const ada = await admit(SETTING, TOKENS.ada.inbox);
		expect(ada).toEqual(
			Exit.succeed({
				access: { ...ADA, as: "person" },
				expiresAt: Infinity,
				freshUntil: "unbounded",
				claims: {},
			}),
		);
		expect(Exit.isSuccess(ada) && ada.value.access.workspace === ada.value.access.space).toBe(true);
	});

	it("names every token's person an owner", async () => {
		for (const token of Object.values(TOKENS).flatMap(({ inbox, agents }) => [inbox, agents])) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const admitted = await admit(SETTING, token);
			expect(Exit.isSuccess(admitted) && admitted.value.access.role === "owner").toBe(true);
		}
	});

	it("lets each person's agents in with their agents' token, as an agent of that person", async () => {
		expect(await admit(SETTING, TOKENS.ada.agents)).toEqual(
			Exit.succeed({
				access: { ...ADA, as: "agent" },
				expiresAt: Infinity,
				freshUntil: "unbounded",
				claims: {},
			}),
		);
		const owner = await admit(SETTING, TOKENS.owner.agents);
		expect(Exit.isSuccess(owner) && owner.value.access).toEqual({
			workspace: DEFAULT_SPACE,
			space: DEFAULT_SPACE,
			actor: { id: "owner", name: "owner" },
			role: "owner",
			as: "agent",
		});
	});

	it("reads each person with both their tokens", () => {
		expect(readTokens(SETTING)).toEqual({
			people: [
				{ id: "owner", inbox: TOKENS.owner.inbox, agents: TOKENS.owner.agents },
				{ id: "ada", inbox: TOKENS.ada.inbox, agents: TOKENS.ada.agents },
			],
		});
	});

	it("refuses a token not in the map, and a request with none", async () => {
		for (const token of ["b".repeat(64), `${TOKENS.ada.inbox}x`, `${TOKENS.ada.agents}x`, null]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const error = failure(await admit(SETTING, token));
			expect(error).toHaveProperty("_tag", "Unauthorized");
		}

		expect(failure(await admit(SETTING, null))).toMatchObject({
			reason: "A bearer token is required.",
		});
		expect(failure(await admit(SETTING, "b".repeat(64)))).toMatchObject({
			reason: "The token is not valid.",
		});
	});

	it("answers every request with NotConfigured for a person named with space around their name, never repeating the name", async () => {
		// A name kept with its space is one the deployment's other tools, which trim what they're
		// given, never find: its person could never be removed.
		const name = "zed-from-the-setting";

		for (const spaced of [` ${name}`, `${name} `, `\t${name}`, `${name}\n`, `\u00A0${name}`]) {
			const setting = JSON.stringify({ owner: TOKENS.owner, [spaced]: TOKENS.ada });
			const read = readTokens(setting);

			expect(read, JSON.stringify(spaced)).toEqual({
				problem: expect.stringContaining(
					"LOOPBACK_TOKENS names someone with space before or after their name",
				),
			});
			expect(echoesOf(JSON.stringify(read), spaced), JSON.stringify(spaced)).toEqual([]);

			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const error = failure(await admit(setting, TOKENS.owner.inbox));
			assert.instanceOf(error, NotConfigured);
			expect(echoesOf(error.message, spaced), JSON.stringify(spaced)).toEqual([]);
			expect(error.message).toContain(TOKENS_FORM);
		}

		// Space inside a name is part of it.
		expect(readTokens(JSON.stringify({ "ada lovelace": TOKENS.ada }))).toEqual({
			people: [{ id: "ada lovelace", ...TOKENS.ada }],
		});
	});

	it("answers every request with NotConfigured for a person whose name breaks the name rule, saying why and never repeating the name", async () => {
		// A token's person is named by their id, held to the rule every display name is
		// (`nameProblem`): a name ending in a character that shows nothing reads as another, and a
		// tool that compares what it's given never finds it.
		const name = "zed-from-the-setting";
		const shows = "a character in their name that shows nothing, or a control character";

		for (const [broken, why] of [
			[`${name}​`, shows],
			[`​${name}`, shows],
			[`zed​from-the-setting`, shows],
			[`${name}‮`, shows],
			[`${name}\u0007`, shows],
			// 101 code points.
			[`${name.repeat(5)}z`, "more than 100 characters"],
			// Joiners alone show nothing.
			["‍‌", "a person with no name"],
			// A blank that is not default-ignorable shows nothing either.
			["\u2800", "a person with no name"],
			["\u2800\u2800", "a person with no name"],
		] as const) {
			const setting = JSON.stringify({ owner: TOKENS.owner, [broken]: TOKENS.ada });
			const read = readTokens(setting);

			expect(read, JSON.stringify(broken)).toEqual({ problem: expect.stringContaining(why) });
			expect(echoesOf(JSON.stringify(read), broken), JSON.stringify(broken)).toEqual([]);

			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const error = failure(await admit(setting, TOKENS.owner.inbox));
			assert.instanceOf(error, NotConfigured);
			expect(error.message, JSON.stringify(broken)).toContain(why);
			expect(echoesOf(error.message, broken), JSON.stringify(broken)).toEqual([]);
			expect(error.message).toContain(TOKENS_FORM);
		}
	});

	it("keeps a person whose name holds a joiner, as a woman and a laptop make a technologist", async () => {
		const technologist = "\u{1F469}‍\u{1F4BB}";
		const setting = JSON.stringify({ owner: TOKENS.owner, [technologist]: TOKENS.ada });

		expect(readTokens(setting)).toEqual({
			people: [
				{ id: "owner", ...TOKENS.owner },
				{ id: technologist, ...TOKENS.ada },
			],
		});
		expect(await admit(setting, TOKENS.ada.inbox)).toEqual(
			Exit.succeed({
				access: {
					workspace: DEFAULT_SPACE,
					space: DEFAULT_SPACE,
					actor: { id: technologist, name: technologist },
					role: "owner",
					as: "person",
				},
				expiresAt: Infinity,
				freshUntil: "unbounded",
				claims: {},
			}),
		);
	});

	it("takes its tokens as Bearer only: one presented as DPoP is no bearer token", async () => {
		// DPoP is a scheme for a token bound to a key, which the JWT gate checks; a deployment's own
		// tokens are bound to nothing.
		const presented = new Request("https://edge.test/whoami", {
			headers: { Authorization: `DPoP ${TOKENS.owner.inbox}` },
		});

		const refused = failure(
			await Effect.runPromiseExit(tokensGate(SETTING).authenticate(presented)),
		);

		expect(refused).toHaveProperty("_tag", "Unauthorized");
		expect(refused).toMatchObject({ reason: "A bearer token is required." });
	});

	it("serves no authorization servers", async () => {
		expect(await Effect.runPromise(tokensGate(SETTING).authorizationServers)).toEqual([]);
	});

	const good = "c".repeat(31) + "d";
	const other = "i".repeat(31) + "j";
	const pair = { inbox: good, agents: other };
	/** A token besides the two a person has. */
	const besides = "k".repeat(32);
	/** The owner's agents token, beside an inbox token two people share. */
	const owners = "k".repeat(31) + "l";

	/** What anything in a person's place but their two tokens is refused with, and why it matters. */
	const notTwo =
		'"ada" something other than their two tokens, which keep their agents from answering their asks';

	it.each([
		["an empty map", "{}", "LOOPBACK_TOKENS has no one in it"],
		["a list instead of a map", JSON.stringify([pair]), "LOOPBACK_TOKENS must be a JSON object"],
		["something that isn't JSON", `owner=${good}`, "LOOPBACK_TOKENS must be a JSON object"],
		["a person with no name", JSON.stringify({ "": pair }), "a person with no name"],
		["a token where a name goes", JSON.stringify({ [good]: pair }), "as long as a token"],
		["a single token", JSON.stringify({ ada: good }), notTwo],
		["a list of tokens", JSON.stringify({ ada: [good, other] }), notTwo],
		["no tokens", JSON.stringify({ ada: null }), notTwo],
		["no inbox token", JSON.stringify({ ada: { agents: other } }), 'no inbox token for "ada"'],
		["no agents token", JSON.stringify({ ada: { inbox: good } }), 'no agents token for "ada"'],
		[
			"an agent's token misnamed",
			JSON.stringify({ ada: { inbox: good, agent: other } }),
			'no agents token for "ada"',
		],
		[
			"a token besides the two",
			JSON.stringify({ ada: { ...pair, admin: besides } }),
			'"ada" something besides',
		],
		[
			"an inbox token that isn't text",
			JSON.stringify({ ada: { inbox: 12_345, agents: other } }),
			'The inbox token for "ada"',
		],
		[
			"a short inbox token",
			JSON.stringify({ ada: { inbox: "short-but-not-32-chars", agents: other } }),
			'The inbox token for "ada" in LOOPBACK_TOKENS is shorter',
		],
		[
			"a short agents token",
			JSON.stringify({ ada: { inbox: good, agents: "short-but-not-32-chars" } }),
			'The agents token for "ada" in LOOPBACK_TOKENS is shorter',
		],
		[
			"an inbox token of one character repeated",
			JSON.stringify({ ada: { inbox: "a".repeat(40), agents: other } }),
			'The inbox token for "ada" in LOOPBACK_TOKENS is one character repeated',
		],
		[
			"an agents token of one character repeated",
			JSON.stringify({ ada: { inbox: good, agents: "a".repeat(40) } }),
			'The agents token for "ada" in LOOPBACK_TOKENS is one character repeated',
		],
		[
			"the same token for a person's inbox and their agents",
			JSON.stringify({ ada: { inbox: good, agents: good } }),
			'"ada" the same token for their inbox and their agents',
		],
		[
			"two people sharing an inbox token",
			JSON.stringify({ ada: pair, owner: { inbox: good, agents: owners } }),
			'the inbox token for "ada" and the inbox token for "owner"',
		],
		[
			"one person's agents token another's inbox token",
			JSON.stringify({ ada: pair, owner: { inbox: other, agents: owners } }),
			'the agents token for "ada" and the inbox token for "owner"',
		],
	])(
		"answers every request with NotConfigured for a map it can't trust, naming the shape: %s",
		async (_case, setting, names) => {
			expect(readTokens(setting)).toEqual({ problem: expect.stringContaining(names) });

			for (const token of [good, other, null]) {
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				const error = failure(await admit(setting, token));
				assert.instanceOf(error, NotConfigured);
				const { message } = error;
				expect(message).toContain(names);
				expect(message).toContain(TOKENS_FORM);
				expect(message).not.toContain(good);
				expect(message).not.toContain(other);
				expect(message).not.toContain(besides);
				expect(message).not.toContain(owners);
				expect(message).not.toContain("short-but-not-32-chars");
				expect(message).not.toContain("a".repeat(40));
			}
		},
	);
});
