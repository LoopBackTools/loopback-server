// The Worker the edge's tests run against: the development edge as it deploys (dev/worker.ts), its
// gate, Messages' mount, its bindings to its own two cores, the inbox's and Messages', and their
// stores, with fixed secrets, so every request a test sends through `exports.default.fetch` crosses
// all of them.
import { bindings, defineConfig } from "cf/config";
import { developmentWorker } from "../../dev/cloudflare.config.ts";

export default defineConfig({
	worker: developmentWorker({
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
	}),
});
