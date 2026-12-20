import { bindings, defineConfig, exports } from "cf/config";
// oxlint-disable-next-line import-x/no-namespace -- cf reads a Worker as the module namespace its `cf-worker` import gives; a named import would hand it one export instead.
import * as entrypoint from "./worker.ts" with { type: "cf-worker" };

/** Self-hosted Loopback with Connect, for local runs and the end-to-end tests. Nobody deploys it. */
export default defineConfig({
	worker: {
		name: "loopback-connect-dev",
		entrypoint,
		// The newest the installed workerd takes, as Messages' development edge runs on.
		compatibilityDate: "2026-10-30",
		// The last is what checks a signature of Connect's.
		compatibilityFlags: ["nodejs_compat", "enable_request_signal", "webcrypto_modern_algorithms"],
		// How long one call may keep the processor, which the others wait for. It holds only where deployed.
		limits: { cpuMs: 2000 },
		env: {
			// Who may use it: each person's two tokens, as self-hosted Loopback takes them.
			LOOPBACK_TOKENS: bindings.secret(),
			// The key Macs' passes are made with: the base64 of 32 random bytes.
			CONNECT_KEY: bindings.secret(),
			// The inbox's uploads.
			FILES: bindings.r2({ name: "loopback-connect-dev" }),
			CF_VERSION_METADATA: bindings.versionMetadata(),
		},
		exports: {
			Space: exports.durableObject({ storage: "sqlite" }),
			Person: exports.durableObject({ storage: "sqlite" }),
			Room: exports.durableObject({ storage: "sqlite" }),
			ConnectStore: exports.durableObject({ storage: "sqlite" }),
		},
	},
});
