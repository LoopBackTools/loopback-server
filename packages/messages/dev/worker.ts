// Messages' development edge (./cloudflare.config.ts): the server's edge, behind the token gate, with
// Messages mounted on it (./edge.ts), in front of the core this Worker exports. It holds no inbox core
// yet, so the inbox's own calls answer that the deployment isn't configured for them. Every path the
// edge doesn't serve is not found.
import { createEdge } from "@loopbacktools/server/edge";
import { messagesMount } from "../src/edge/index.ts";
import { DEV_MESSAGES, DEV_PORTS } from "./edge.ts";

const edge = createEdge(DEV_PORTS, [messagesMount(DEV_MESSAGES)]);

export default {
	fetch: async (request, env, ctx) => edge.fetch(request, env, ctx),
} satisfies ExportedHandler<Env>;

export { Board, Directory, MessagesCore } from "../src/core/index.ts";
