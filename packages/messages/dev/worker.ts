// Messages' development edge (./cloudflare.config.ts): the edge unit, behind the token gate, in front
// of the core this Worker exports, which it reaches through its own binding. Any path the unit doesn't
// answer is not found.
import { budgetsFor, tokensGate } from "@loopbacktools/server/edge";
import { NO_ROUTE } from "../src/contract/index.ts";
import { createMessages, messagesCoreOf } from "../src/edge/index.ts";

const messages = createMessages<Env>({
	caller: (env) => tokensGate(env.LOOPBACK_TOKENS),
	budgets: () => budgetsFor("free"),
	boards: (env) => ({ of: () => messagesCoreOf(env.MESSAGES_CORE) }),
});

export default {
	fetch: async (request, env, ctx) =>
		(await messages.fetch(request, env, ctx)) ?? Response.json(NO_ROUTE, { status: 404 }),
} satisfies ExportedHandler<Env>;

export { Board, Directory, MessagesCore } from "../src/core/index.ts";
