// The Worker the core's tests run against: the core as a deployment declares it, its Board, its
// Directory and its MessagesCore entrypoint, called by tests through service bindings to the Worker's
// own entrypoints, so every call crosses a real binding into the entrypoint and another into each
// store, as an edge's calls will.
import { bindings, defineConfig, exports } from "cf/config";
// oxlint-disable-next-line import-x/no-namespace -- cf reads a Worker as the module namespace its `cf-worker` import gives; a named import would hand it one export instead.
import * as entrypoint from "./worker.ts" with { type: "cf-worker" };

const name = "loopback-messages-core-test";

export default defineConfig({
	worker: {
		name,
		entrypoint,
		// The newest the installed workerd (1.20261023.1) takes.
		compatibilityDate: "2026-10-23",
		compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
		env: {
			// The Board as the core reaches it: a service binding to this Worker's own entrypoint.
			BOARD_CALLER: bindings.worker({ worker: name, exportName: "BoardCaller" }),
			// The core as an edge reaches it: a service binding to this Worker's own entrypoint.
			MESSAGES_CORE: bindings.worker({ worker: name, exportName: "MessagesCore" }),
			// The same core over stores that never answer (worker.ts).
			UNANSWERED_CORE: bindings.worker({ worker: name, exportName: "UnansweredCore" }),
			// The deploy the Worker is from, which the core names on every call to a board, and a board
			// compares with its own (`buildOf`), as a deployment binds it.
			CF_VERSION_METADATA: bindings.versionMetadata(),
			// The master key every board wraps its people's keys under: a fixed one, for tests alone. A
			// deployment sets its own, as a secret.
			MESSAGES_KEY: bindings.text("d3VdYcjas2Q5dYf/QrsWjMF67d4ZNsKqIs5jvBkbZnk="),
		},
		exports: {
			Board: exports.durableObject({ storage: "sqlite" }),
			Directory: exports.durableObject({ storage: "sqlite" }),
			// A board a deployment exports with a count port (worker.ts).
			CountedBoard: exports.durableObject({ storage: "sqlite" }),
			// A board with a two-second lease (worker.ts).
			ShortLeaseBoard: exports.durableObject({ storage: "sqlite" }),
			// A board with the lease its name gives, to see one under a second refused (worker.ts).
			LeasedBoard: exports.durableObject({ storage: "sqlite" }),
			// A board with the location its name gives its deployment's stores (worker.ts).
			PlacedBoard: exports.durableObject({ storage: "sqlite" }),
			// A board whose deployment set no MESSAGES_KEY, or one that isn't one (worker.ts).
			MiskeyedBoard: exports.durableObject({ storage: "sqlite" }),
		},
	},
});
