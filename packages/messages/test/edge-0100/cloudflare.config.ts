// The Worker this code's edge runs in front of the published 0.10.0 cores: the server's edge, behind
// the token gate, with Messages' mount on it, both this code's, in front of the server's 0.10.0 inbox
// core and Messages' 0.10.0 core, each a binding to the Worker's own entrypoint (./worker.ts), as
// production runs once the edge deploys and before each workspace's cores are moved. A project of
// its own, so 0.10.0 isn't in the edge's main module (vitest.config.ts).
import { bindings, defineConfig, exports } from "cf/config";
// oxlint-disable-next-line import-x/no-namespace -- cf reads a Worker as the module namespace its `cf-worker` import gives; a named import would hand it one export instead.
import * as entrypoint from "./worker.ts" with { type: "cf-worker" };

const name = "loopback-messages-edge-0100-test";

export default defineConfig({
	worker: {
		name,
		entrypoint,
		// The newest the installed workerd (1.20261023.1) takes, as the development edge's
		// (dev/cloudflare.config.ts).
		compatibilityDate: "2026-10-30",
		compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
		env: {
			// 0.10.0's inbox core, and one whose deployment set its stores' location to no location.
			CORE: bindings.worker({ worker: name, exportName: "Core" }),
			MISPLACED_CORE: bindings.worker({ worker: name, exportName: "MisplacedCore" }),
			// 0.10.0's Messages core, over its stores; over stores that never answer; over stores whose
			// answers can't be read; and of a deployment that set no MESSAGES_KEY (worker.ts).
			MESSAGES_CORE: bindings.worker({ worker: name, exportName: "MessagesCore" }),
			UNANSWERED_MESSAGES_CORE: bindings.worker({ worker: name, exportName: "UnansweredCore" }),
			GARBLED_MESSAGES_CORE: bindings.worker({ worker: name, exportName: "GarbledCore" }),
			KEYLESS_MESSAGES_CORE: bindings.worker({ worker: name, exportName: "KeylessCore" }),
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
