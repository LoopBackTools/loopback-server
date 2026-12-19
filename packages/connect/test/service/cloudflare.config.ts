import { bindings, defineConfig, exports } from "cf/config";
// oxlint-disable-next-line import-x/no-namespace -- cf reads a Worker as the module namespace its `cf-worker` import gives; a named import would hand it one export instead.
import * as entrypoint from "./worker.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "loopback-connect-test",
		entrypoint,
		// The newest the installed workerd takes, as Messages' tests run on.
		compatibilityDate: "2026-10-23",
		// The second is what checks a signature.
		compatibilityFlags: ["nodejs_compat", "webcrypto_modern_algorithms"],
		env: {
			CONNECT_KEY: bindings.text("fF3yo0bP1PC9cGOVg0CSp/aFAYRYEvuCuGB3X3Fp1d0="),
		},
		exports: {
			ConnectStore: exports.durableObject({ storage: "sqlite" }),
		},
	},
});
