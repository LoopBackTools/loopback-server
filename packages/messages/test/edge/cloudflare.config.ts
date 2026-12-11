// The Worker the edge's tests run against: the development edge as it deploys (dev/worker.ts), its
// gate, Messages' mount, its bindings to its own two cores, the inbox's and Messages', and their
// stores, with fixed secrets, so every request a test sends through `exports.default.fetch` crosses
// all of them; and beside them, the inbox's core as a host builds it with Messages (./worker.ts).
import { bindings, defineConfig } from "cf/config";
import { developmentWorker, NAME } from "../../dev/cloudflare.config.ts";
// oxlint-disable-next-line import-x/no-namespace -- cf reads a Worker as the module namespace its `cf-worker` import gives; a named import would hand it one export instead.
import * as entrypoint from "./worker.ts" with { type: "cf-worker" };

const development = developmentWorker({
	// Who may use it: two people, each with the token their own credential holds and the one their
	// agents hold (requests.ts reads them back).
	LOOPBACK_TOKENS: bindings.text(
		JSON.stringify({
			ada: {
				inbox: "ada-inbox-0123456789abcdef0123456789abcdef01",
				agents: "ada-agents-0123456789abcdef0123456789abcdef01",
			},
			bo: {
				inbox: "bo-inbox-0123456789abcdef0123456789abcdef0123",
				agents: "bo-agents-0123456789abcdef0123456789abcdef012",
			},
		}),
	),
	// The master key every board wraps its people's keys under: a fixed one, for tests alone, as the
	// core's tests fix theirs (test/core/cloudflare.config.ts).
	MESSAGES_KEY: bindings.text("d3VdYcjas2Q5dYf/QrsWjMF67d4ZNsKqIs5jvBkbZnk="),
});

export default defineConfig({
	worker: {
		...development,
		entrypoint,
		env: {
			...development.env,
			// The inbox's core whose readiness readies the workspace's Messages, over the real Messages
			// core and over one whose deployment set no key (./worker.ts).
			HOOKED_CORE: bindings.worker({ worker: NAME, exportName: "HookedCore" }),
			KEYLESS_HOOKED_CORE: bindings.worker({ worker: NAME, exportName: "KeylessHookedCore" }),
			KEYLESS_MESSAGES_CORE: bindings.worker({ worker: NAME, exportName: "KeylessMessagesCore" }),
		},
	},
});
