/**
 * The binding the test project's Miniflare adds beside the core's (`PERSON_STORES`, in
 * `vitest.config.ts`): the namespace of the people's stores, for counting them.
 */
declare namespace Cloudflare {
	interface Env {
		readonly PERSON_STORES: DurableObjectNamespace;
	}
}
