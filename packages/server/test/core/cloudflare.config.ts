// The Worker the core's tests run against: the core as a deployment composes it, called by tests
// through a service binding to its own `Core` entrypoint, so every call crosses a real binding.
import { bindings, defineConfig, exports } from "cf/config";
// oxlint-disable-next-line import-x/no-namespace -- cf reads a Worker as the module namespace its `cf-worker` import gives; a named import would hand it one export instead.
import * as entrypoint from "./worker.ts" with { type: "cf-worker" };

const name = "loopback-core-test";

export default defineConfig({
	worker: {
		name,
		entrypoint,
		compatibilityDate: "2026-10-19",
		compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
		env: {
			FILES: bindings.r2({ name }),
			// Which deploy the code is from, which a space compares with its caller's.
			CF_VERSION_METADATA: bindings.versionMetadata(),
			// The core as an edge reaches it: a service binding to its own entrypoint.
			CORE: bindings.worker({ worker: name, exportName: "Core" }),
			// A core made moments ago, whose Worker's Person class isn't bound yet.
			UNBOUND_CORE: bindings.worker({ worker: name, exportName: "UnboundCore" }),
			// A core whose deployment hears each pause the core takes.
			HOOKED_CORE: bindings.worker({ worker: name, exportName: "HookedCore" }),
			// A core none of whose stores answers, nor R2.
			UNANSWERING_CORE: bindings.worker({ worker: name, exportName: "UnansweringCore" }),
			// The core over R2 that fails a call's first read and first delete, and over R2 that fails
			// its first three of each.
			FLAKY_FILES_CORE: bindings.worker({ worker: name, exportName: "FlakyFilesCore" }),
			FAILING_FILES_CORE: bindings.worker({ worker: name, exportName: "FailingFilesCore" }),
			// The core with Cloudflare Images stood in: the others, as a deployment that declares no
			// Images binding, take no pictures.
			IMAGES_CORE: bindings.worker({ worker: name, exportName: "ImagesCore" }),
			// That core over R2 that answers as a test stages it, so pictures' keeps race and meet what
			// R2 may do between a listing and a delete.
			HELD_KEEPS_CORE: bindings.worker({ worker: name, exportName: "HeldKeepsCore" }),
		},
		exports: {
			Space: exports.durableObject({ storage: "sqlite" }),
			Person: exports.durableObject({ storage: "sqlite" }),
			// The same stores with their SQL metered.
			MeteredSpace: exports.durableObject({ storage: "sqlite" }),
			MeteredPerson: exports.durableObject({ storage: "sqlite" }),
			// The workspace's store, with a change able to land while an inbox socket opens.
			ParkedSpace: exports.durableObject({ storage: "sqlite" }),
			// A person's store whose host gives it the ask-events port, which records what it takes.
			RecordingPerson: exports.durableObject({ storage: "sqlite" }),
			// That store, with its alarm able to fail as it gets ready while a change lands.
			FailingAlarmPerson: exports.durableObject({ storage: "sqlite" }),
			// A live presence room, bound for its own tests as a root object.
			Room: exports.durableObject({ storage: "sqlite" }),
		},
	},
});
