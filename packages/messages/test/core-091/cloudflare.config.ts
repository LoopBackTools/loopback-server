// The Worker the tests that bind the published 0.9.1 run against: the core's own test Worker, its
// Board, Directory and MessagesCore (test/core/worker.ts), beside 0.9.1's Board, Directory and
// MessagesCore from `@loopbacktools/messages-091`, so a board's tables move between the two codes
// and either core calls it, as a rollback and a roll forward do. A project of its own, since a second
// Messages in the core's main module would make every core test dearer (vitest.config.ts).
import { bindings, defineConfig, exports } from "cf/config";
// oxlint-disable-next-line import-x/no-namespace -- cf reads a Worker as the module namespace its `cf-worker` import gives; a named import would hand it one export instead.
import * as entrypoint from "./worker.ts" with { type: "cf-worker" };

const name = "loopback-messages-core-091-test";

export default defineConfig({
	worker: {
		name,
		entrypoint,
		// The newest the installed workerd (1.20261023.1) takes.
		compatibilityDate: "2026-10-23",
		compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
		env: {
			// This code's Board and core, as the core's own tests reach them (test/core/board.ts,
			// test/core/messages.ts).
			BOARD_CALLER: bindings.worker({ worker: name, exportName: "BoardCaller" }),
			MESSAGES_CORE: bindings.worker({ worker: name, exportName: "MessagesCore" }),
			// 0.9.1's core over 0.9.1's own stores, as a rolled-back deployment runs it (worker.ts).
			MESSAGES_CORE_091: bindings.worker({ worker: name, exportName: "MessagesCore091" }),
			// 0.9.1's core over this code's stores, as a core not yet moved meets a board that has.
			MESSAGES_CORE_091_OVER_010: bindings.worker({
				worker: name,
				exportName: "MessagesCore091Over010",
			}),
			CF_VERSION_METADATA: bindings.versionMetadata(),
			// The core's tests' fixed master key (test/core/cloudflare.config.ts): seals bind the
			// workspace's and the board's names and this key, so a board's tables open in either code.
			MESSAGES_KEY: bindings.text("d3VdYcjas2Q5dYf/QrsWjMF67d4ZNsKqIs5jvBkbZnk="),
		},
		exports: {
			Board: exports.durableObject({ storage: "sqlite" }),
			Directory: exports.durableObject({ storage: "sqlite" }),
			Board091: exports.durableObject({ storage: "sqlite" }),
			Directory091: exports.durableObject({ storage: "sqlite" }),
		},
	},
});
