/**
 * Which store a call is for: a workspace's own, or one of its people's when `person` is named. A
 * leaf of the core: it imports nothing, so whatever needs a store's name, the stores' persistence
 * among it, imports it without reaching the RPC that names the operations.
 */
export interface StoreName {
	readonly space: string;
	readonly person?: string;
}
