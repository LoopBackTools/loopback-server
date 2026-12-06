// Messages' development edge (./cloudflare.config.ts), composed as a deployment composes one: the
// server's edge, behind the token gate, with Messages mounted on it (./edge.ts), in front of the
// inbox's core and Messages' core, which this Worker exports beside it. The edge reaches each core
// through a service binding to this Worker's own entrypoint, so every call crosses a real binding,
// as it does between deployed Workers. Every path the edge doesn't serve is not found.
import { createEdge } from "@loopbacktools/server/edge";
import { messagesMount } from "../src/edge/index.ts";
import { DEV_MESSAGES, DEV_PORTS } from "./edge.ts";

const edge = createEdge(DEV_PORTS, [messagesMount(DEV_MESSAGES)]);

export default {
	fetch: async (request, env, ctx) => edge.fetch(request, env, ctx),
} satisfies ExportedHandler<Env>;

export { Core, Person, Room, Space } from "@loopbacktools/server/core";

export { Board, Directory, MessagesCore } from "../src/core/index.ts";
