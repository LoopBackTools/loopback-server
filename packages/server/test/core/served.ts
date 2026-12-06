// What a binding reaches on an entrypoint, by the runtime's own rule, so the core's tests hold each
// entrypoint the core exports to its view: a helper added as a method, TypeScript-private or
// protected or not, fails them (SC-RPC-1).
//
// The rule, as workerd applies it (`tryGetProperty` and the two `isReservedName`s in
// src/workerd/api/worker-rpc.c++) and as measured in workerd 2026-11-09: an instance of a class, a
// `WorkerEntrypoint`, a Durable Object or an `RpcTarget`, serves every member its prototype chain has
// under a string name, up to `Object.prototype`, methods TypeScript calls private or protected and
// getters among them; never an own property of the instance, a `#private` or static member, one
// named by a symbol, which a call can't name as it names a method by text, or the function
// `Object.prototype` has under the same name; nor `constructor` or `dup`; and an entrypoint or a
// Durable Object serves neither `fetch` nor `connect`, which a binding reaches as a request and a
// socket, nor `alarm` and the three `webSocket*` handlers, which only the platform calls. An object
// default export serves every own property, the platform's handlers among them, to any binding to
// the Worker's default entrypoint, each called with the Worker's own env and ctx after its argument,
// and nothing its prototype has: an instance of a class that is no entrypoint serves none of its
// class's methods or getters, which a binding is told it doesn't implement (measured in workerd
// 1.20261023.1, 2026-12-06), as the edge's Worker keeps its paths.
//
// What these list is the names a call can start with. Two things reach past them:
// - A path. A caller can name a path through a served member (`stub.member.inner()`), and the runtime
//   walks it where the member's value is a plain object or a function, whose own properties are then
//   served, an `RpcTarget`, which serves by the rule above, or a stub or a `Fetcher`, which serves
//   what it reaches (worker-rpc.c++, the `METHOD_PATH` walk). So a served member, a getter above
//   all, must never hand back `env`, a binding or an object of functions.
// - A constructor that returns a Proxy. The runtime looks a name up on the instance it gets, so a
//   Proxy's trap answers names no prototype has; `served` reads the prototype chain alone and can't
//   see those. None of the core's classes returns one.

/** Names nothing serves: the class's constructor, and the stub's own duplicate. */
const NEVER = new Set(["constructor", "dup"]);

/** Names an entrypoint or a Durable Object doesn't serve as calls. */
const NOT_ON_AN_ENTRYPOINT = new Set([
	"fetch",
	"connect",
	"alarm",
	"webSocketMessage",
	"webSocketClose",
	"webSocketError",
]);

const byName = (a: string, b: string) => a.localeCompare(b);

/**
 * What a binding can call or read on an instance of `entrypoint`, a Worker's entrypoint or a Durable
 * Object: every name its prototype chain has up to `Object.prototype`, getters included, but those
 * the runtime never serves; sorted.
 */
export const served = (entrypoint: { readonly prototype: object }): ReadonlyArray<string> => {
	const names = new Set<string>();

	for (
		let level: object | null = entrypoint.prototype;
		level !== null && level !== Object.prototype;
		level = Reflect.getPrototypeOf(level)
	) {
		for (const name of Object.getOwnPropertyNames(level)) {
			// The very function `Object.prototype` has by the name is refused, wherever it's found.
			const objects: unknown = Object.getOwnPropertyDescriptor(Object.prototype, name)?.value;
			const own: unknown = Object.getOwnPropertyDescriptor(level, name)?.value;
			const isObjects = objects !== undefined && own === objects;

			if (!NEVER.has(name) && !NOT_ON_AN_ENTRYPOINT.has(name) && !isObjects) {
				names.add(name);
			}
		}
	}

	return [...names].toSorted(byName);
};

/**
 * What a binding to a Worker's default entrypoint can call on its object default export: every own
 * property but those an entrypoint never serves; sorted.
 */
export const servedByDefault = (handler: ExportedHandler<never>): ReadonlyArray<string> =>
	Object.getOwnPropertyNames(handler)
		.filter((name) => !NEVER.has(name) && !NOT_ON_AN_ENTRYPOINT.has(name))
		.toSorted(byName);

/**
 * The names of a view's calls, sorted: a record naming each, so the compiler holds the list to the
 * view both ways, refusing a call left out and a name the view doesn't have.
 */
export const callsOf = <View>(calls: Readonly<Record<keyof View & string, true>>) =>
	Object.keys(calls).toSorted(byName);
