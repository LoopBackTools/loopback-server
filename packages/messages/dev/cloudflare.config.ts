import { bindings, defineConfig, exports } from "cf/config";
// oxlint-disable-next-line import-x/no-namespace -- cf reads a Worker as the module namespace its `cf-worker` import gives; a named import would hand it one export instead.
import * as entrypoint from "./worker.ts" with { type: "cf-worker" };

/**
 * Messages' development edge, private: the server's edge with Messages mounted, behind the token
 * gate, in front of the inbox's core and Messages' core in the same Worker (./worker.ts). Local runs,
 * the end-to-end tests and a throwaway deploy run it; no one uses it as a deployment.
 */

/** The Worker's name, which its own bindings to its cores name it by, and its bucket is named. */
export const NAME = "loopback-messages-dev";

/**
 * How long a name's lease runs, in ms, when the run sets `MESSAGES_NAME_LEASE_MS` as an end-to-end
 * run does, to see a lease run out in seconds; unset, the plan's two minutes. The boards read it
 * from the Worker's environment (`leaseOf` in src/core/board/object.ts).
 */
const lease = process.env["MESSAGES_NAME_LEASE_MS"];

/** The lease the run sets, as the Worker's text binding, or nothing when it sets none. */
const leased = () => {
	if (lease === undefined || lease === "") {
		return {};
	}

	return { MESSAGES_NAME_LEASE_MS: bindings.text(lease) };
};

/**
 * The development edge's Worker, with its two secrets as `secrets` gives them: who may use it,
 * `LOOPBACK_TOKENS`, as the token gate reads them, and the master key its boards wrap their people's
 * keys under, `MESSAGES_KEY`. A deploy and a local run take both from their environment, as
 * self-hosted Loopback takes its tokens; a test fixes them (test/edge/cloudflare.config.ts).
 */
export const developmentWorker = <const Secrets extends object>(secrets: Secrets) => ({
	name: NAME,
	entrypoint,
	// The newest the installed workerd (1.20261023.1) takes: it refuses 2026-11-17 ("the newest date
	// supported by this server binary is 2026-10-30").
	compatibilityDate: "2026-10-30",
	// enable_request_signal: a request's signal aborts when its client goes away, which is how the edge
	// hears that an agent left mid-wait. A compatibility date of 2026-11-17 or later turns it on too.
	compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
	env: {
		// The cores as the edge reaches them, the inbox's and Messages': each a service binding to this
		// Worker's own entrypoint, as an edge Worker binds a core Worker's.
		CORE: bindings.worker({ worker: NAME, exportName: "Core" }),
		MESSAGES_CORE: bindings.worker({ worker: NAME, exportName: "MessagesCore" }),
		// The inbox core's uploads and pictures.
		FILES: bindings.r2({ name: NAME }),
		// The deploy the Worker is from, which each core names on every call to its stores, and a store
		// compares with its own, refusing a call from a later deploy until it has restarted onto it.
		CF_VERSION_METADATA: bindings.versionMetadata(),
		...secrets,
		...leased(),
	},
	// The stores, each a SQLite Durable Object its core reaches through the runtime's binding for its
	// export: the inbox's workspace, each person's asks and each live thread's room; and Messages'
	// boards and each workspace's directory.
	exports: {
		Space: exports.durableObject({ storage: "sqlite" }),
		Person: exports.durableObject({ storage: "sqlite" }),
		Room: exports.durableObject({ storage: "sqlite" }),
		Board: exports.durableObject({ storage: "sqlite" }),
		Directory: exports.durableObject({ storage: "sqlite" }),
	},
});

export default defineConfig({
	worker: developmentWorker({
		LOOPBACK_TOKENS: bindings.secret(),
		MESSAGES_KEY: bindings.secret(),
	}),
});
