// The Worker the edge's tests run against: the edge and the core in one Worker, the edge reaching the
// core through a service binding to this Worker's own `Core` entrypoint, so every call crosses a real
// binding as it does between two deployed Workers.
import { bindings, defineConfig, exports } from "cf/config";
// oxlint-disable-next-line import-x/no-namespace -- cf reads a Worker as the module namespace its `cf-worker` import gives; a named import would hand it one export instead.
import * as entrypoint from "./worker.ts" with { type: "cf-worker" };

const name = "loopback-edge-test";

export default defineConfig({
	worker: {
		name,
		entrypoint,
		compatibilityDate: "2026-10-19",
		// The last is what a gate needs to check the joined signature (jwt-composite.test.ts).
		compatibilityFlags: ["nodejs_compat", "enable_request_signal", "webcrypto_modern_algorithms"],
		env: {
			// The core's.
			FILES: bindings.r2({ name }),
			// Which deploy the code is from: the edge names it on every answer.
			CF_VERSION_METADATA: bindings.versionMetadata(),
			CORE: bindings.worker({ worker: name, exportName: "Core" }),
			// A core one revision behind the edge, as one is while a deploy of both lands.
			OLD_CORE: bindings.worker({ worker: name, exportName: "OldCore" }),
			// A core that answers a socket upgrade with the headers the edge forwarded it.
			ECHO_CORE: bindings.worker({ worker: name, exportName: "EchoCore" }),
			// A core made moments ago, whose Worker's Person class isn't bound yet.
			UNBOUND_CORE: bindings.worker({ worker: name, exportName: "UnboundCore" }),
			// A core whose deployment set its stores' location to no location.
			MISPLACED_CORE: bindings.worker({ worker: name, exportName: "MisplacedCore" }),
			// A core whose deployment's own readiness, after the core's, isn't ready yet.
			HOOKED_CORE: bindings.worker({ worker: name, exportName: "HookedCore" }),
			// A router that hands back a handle on the core over RPC: a stub its caller disposes of.
			CORE_ROUTER: bindings.worker({ worker: name, exportName: "CoreRouter" }),
			// A core whose people's stores answer what JSON can't carry.
			UNENCODABLE_CORE: bindings.worker({ worker: name, exportName: "UnencodableCore" }),
			// A core over R2 that fails each call's first read and first delete.
			FLAKY_FILES_CORE: bindings.worker({ worker: name, exportName: "FlakyFilesCore" }),
			// A core whose people's stores' binding dies between a socket's two asks for its store.
			DYING_SOCKETS_CORE: bindings.worker({ worker: name, exportName: "DyingSocketsCore" }),
			// Each person's two tokens: their inbox's, which answers, and their agents', which asks.
			LOOPBACK_TOKENS: bindings.text(
				JSON.stringify({
					owner: {
						inbox: "owner-inbox-0123456789abcdef0123456789abcdef",
						agents: "owner-agents-0123456789abcdef0123456789abcdef",
					},
					ada: {
						inbox: "ada-inbox-0123456789abcdef0123456789abcdef01",
						agents: "ada-agents-0123456789abcdef0123456789abcdef01",
					},
				}),
			),
		},
		exports: {
			Space: exports.durableObject({ storage: "sqlite" }),
			Person: exports.durableObject({ storage: "sqlite" }),
			// A person's store whose one operation answers what JSON can't carry.
			UnencodablePerson: exports.durableObject({ storage: "sqlite" }),
			// Each live thread's room, a facet of its owner's store.
			Room: exports.durableObject({ storage: "sqlite" }),
			// A host that takes the core's answers a moment after the core gives them.
			LateCaller: exports.durableObject({ storage: "sqlite" }),
		},
	},
});
