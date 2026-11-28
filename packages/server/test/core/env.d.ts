/**
 * The binding the test project's Miniflare adds beside the core's (`PERSON_STORES` and `ROOMS`, in
 * `vitest.config.ts`): the namespace of the people's stores, for counting them, and of the rooms.
 */
declare namespace Cloudflare {
	interface Env {
		readonly PERSON_STORES: DurableObjectNamespace;
		readonly ROOMS: DurableObjectNamespace;
	}
}
