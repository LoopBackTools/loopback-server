import { env } from "cloudflare:workers";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { Unauthorized } from "../../src/edge/index.ts";
import type { Access, Gate } from "../../src/edge/index.ts";
import { api, deploy, TOKENS } from "./helpers.ts";

/**
 * Who a workspace's groups can hold is the deployment's to say, through its `people` port, for the
 * workspace the caller's credential opens: a token-gated one names each person its
 * `LOOPBACK_TOKENS` lets in, whose inbox's and agents' tokens are one person.
 */

/** Where each token opens, by the token. */
interface Opens {
	readonly [token: string]: Access;
}

/** Where each of two tokens opens: two workspaces, each with a space of its own. */
const OPENS: Opens = {
	"acme-token": {
		workspace: "acme",
		space: "acme-space",
		actor: { id: "ada" },
		role: "member",
		as: "person",
	},
	"zeta-token": {
		workspace: "zeta",
		space: "zeta-space",
		actor: { id: "zed" },
		role: "member",
		as: "agent",
	},
};

/** A gate that opens whichever workspace its token names. */
const twoWorkspaces: Gate = {
	authenticate: (request) => {
		const token = /^Bearer (\S+)$/.exec(request.headers.get("Authorization") ?? "")?.[1];
		const access = token === undefined ? undefined : OPENS[token];

		return access === undefined
			? Effect.fail(new Unauthorized({ reason: "Not one of the two." }))
			: Effect.succeed({
					access,
					expiresAt: Number.POSITIVE_INFINITY,
					freshUntil: "unbounded",
					claims: {},
				});
	},
	authorizationServers: Effect.succeed([]),
};

describe("the people a group can hold", () => {
	it("lists each named person once, as someone a group can hold", async () => {
		const tokens: object = JSON.parse(env.LOOPBACK_TOKENS);
		const named = Object.keys(tokens);
		expect(named).toEqual(["owner", "ada"]);
		const people = named.map((id) => ({ id, name: id }));

		for (const token of [
			TOKENS.owner.inbox,
			TOKENS.owner.agents,
			TOKENS.ada.inbox,
			TOKENS.ada.agents,
		]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const listed = await api("/people", { token });
			expect(listed.status).toBe(200);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await listed.json()).toEqual({ people });
		}
	});

	it("lists the people of the workspace the caller's credential opens, and no other's", async () => {
		const asked: Array<Access> = [];

		const edge = deploy({
			gate: () => twoWorkspaces,
			people: () => ({
				list: (access) => {
					asked.push(access);

					return Effect.succeed(
						access.workspace === "acme" ? [{ id: "ada" }, { id: "bea" }] : [{ id: "zed" }],
					);
				},
			}),
		});

		const listed = async (token: string) => {
			const answer = await api("/people", { token, edge });
			expect(answer.status).toBe(200);

			return answer.json();
		};

		expect(await listed("acme-token")).toEqual({ people: [{ id: "ada" }, { id: "bea" }] });
		expect(await listed("zeta-token")).toEqual({ people: [{ id: "zed" }] });
		expect(asked).toEqual([OPENS["acme-token"], OPENS["zeta-token"]]);
	});
});
