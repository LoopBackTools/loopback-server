import { bindings, defineConfig, exports } from "cf/config";
// oxlint-disable-next-line import-x/no-namespace -- cf reads a Worker as the module namespace its `cf-worker` import gives; a named import would hand it one export instead.
import * as entrypoint from "../service/worker.ts" with { type: "cf-worker" };

/** The service's tests' Worker, as a deployment that forgot the flag a signature is checked with. */
export default defineConfig({
	worker: {
		name: "loopback-connect-flagless",
		entrypoint,
		compatibilityDate: "2026-10-23",
		compatibilityFlags: ["nodejs_compat"],
		env: {
			CONNECT_KEY: bindings.text("fF3yo0bP1PC9cGOVg0CSp/aFAYRYEvuCuGB3X3Fp1d0="),
		},
		exports: {
			ConnectStore: exports.durableObject({ storage: "sqlite" }),
		},
	},
});
