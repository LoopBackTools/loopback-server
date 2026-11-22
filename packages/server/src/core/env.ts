/** The bindings a core Worker must declare, under these names. */
export interface CoreBindings {
	/** Uploaded images, under the store that holds them. */
	readonly FILES: R2Bucket;
	/**
	 * Which deploy the code is from. A space still running older code than the core calling it
	 * restarts onto the newer; without it, nothing is compared. Declare it in every deployment.
	 */
	readonly CF_VERSION_METADATA?: WorkerVersionMetadata;
	/**
	 * Where every store, the workspace's and each person's, is made: a Durable Object location hint
	 * such as `weur`. A store's place is chosen when it is made, and a deployment may set this per
	 * workspace. Unset, no hint is given.
	 */
	readonly LOOPBACK_STORE_LOCATION?: string;
}
