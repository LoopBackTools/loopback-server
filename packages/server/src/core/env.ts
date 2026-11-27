/** The bindings a core Worker must declare, under these names. */
export interface CoreBindings {
	/**
	 * Uploaded images, and the workspace's picture and its people's, under the store that holds
	 * each.
	 */
	readonly FILES: R2Bucket;
	/**
	 * Cloudflare Images, with which the core reads a picture it is handed and makes the one it keeps.
	 * Without it, a picture it is handed is refused (`picture.unavailable`), and the pictures it keeps
	 * are still served and removed.
	 */
	readonly IMAGES?: ImagesBinding;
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
