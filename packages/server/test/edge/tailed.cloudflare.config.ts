// The edge's test Worker as ./cloudflare.config.ts declares it, with the tail of every invocation it
// serves handed to `core-tail`, a Worker its project starts beside it (vitest.config.ts), so a test
// can read how each of the core's calls ended, as Workers Logs records it: its outcome and the
// exceptions the runtime logged for it.
import { defineConfig } from "cf/config";
import edge from "./cloudflare.config.ts";

export default defineConfig({
	...edge,
	worker: { ...edge.worker, tailConsumers: [{ worker: "core-tail" }] },
});
