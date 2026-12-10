/**
 * The binding the test project's Miniflare adds beside the core's (`PERSON_STORES`, in
 * `vitest.config.ts`): the namespace of the people's stores, for counting them.
 */
declare namespace Cloudflare {
	interface Env {
		readonly PERSON_STORES: DurableObjectNamespace;
		/**
		 * The Worker that takes the edge test Worker's tail, which only the `upload-workers` project
		 * starts and binds (`core-tail`, in `vitest.config.ts`): how each of the core's calls ended.
		 */
		readonly CORE_TAIL?: Fetcher;
	}
}
