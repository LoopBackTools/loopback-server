// The Worker the published 0.11.4 edge runs in against this code's core: the server's 0.11.4 edge,
// behind the token gate, with Messages' 0.11.4 mount on it, in front of the server's 0.11.4 inbox core
// and this code's Messages core, each a binding to the Worker's own entrypoint (./worker.ts), as
// production runs while its cores have moved and its edge hasn't. A project of its own, so
// 0.11.4 isn't in the edge's main module.
import { bindings, defineConfig, exports } from "cf/config";
// oxlint-disable-next-line import-x/no-namespace -- cf reads a Worker as the module namespace its `cf-worker` import gives; a named import would hand it one export instead.
import * as entrypoint from "./worker.ts" with { type: "cf-worker" };

const name = "loopback-messages-edge-0114-test";

export default defineConfig({
	worker: {
		name,
		entrypoint,
		// The newest the installed workerd (1.20261023.1) takes, as the development edge's
		// (dev/cloudflare.config.ts).
		compatibilityDate: "2026-10-30",
		compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
		env: {
			CORE: bindings.worker({ worker: name, exportName: "Core" }),
			// The Board as the core's tests reach it (test/core/board.ts), which this Worker's tests read
			// inside of.
			BOARD_CALLER: bindings.worker({ worker: name, exportName: "BoardCaller" }),
			MESSAGES_CORE: bindings.worker({ worker: name, exportName: "MessagesCore" }),
			FILES: bindings.r2({ name }),
			CF_VERSION_METADATA: bindings.versionMetadata(),
			// The edge's tests' two people and master key (test/edge/cloudflare.config.ts).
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
			MESSAGES_KEY: bindings.text("d3VdYcjas2Q5dYf/QrsWjMF67d4ZNsKqIs5jvBkbZnk="),
		},
		exports: {
			Space: exports.durableObject({ storage: "sqlite" }),
			Person: exports.durableObject({ storage: "sqlite" }),
			Room: exports.durableObject({ storage: "sqlite" }),
			Board: exports.durableObject({ storage: "sqlite" }),
			Directory: exports.durableObject({ storage: "sqlite" }),
		},
	},
});
