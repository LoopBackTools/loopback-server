/**
 * The ways a core could reach past Cloudflare, read from its bundle: what ships, the vendored Effect
 * and contract with it. The core is our code and fetches nothing outside (control-plane.md,
 * Non-goals), and there is no outbound Worker and no runtime guard to catch it if it did, so this is
 * what keeps that true.
 *
 * The bundle is parsed (oxc, through rolldown), not searched as text, so a comment or a string that
 * says `fetch(` is no finding, and a key is told from a reference: `{ fetch(request) {} }` declares
 * the core's own handler, `stub.fetch(request)` asks a Durable Object, and neither names the global.
 * Each rule:
 *
 * - **global fetch:** the identifier `fetch` anywhere but a key, a member's name or a label: called,
 *   aliased, handed on or written in shorthand. A local binding named `fetch` is refused too, as
 *   this can't tell it from the global. And `fetch` read from the global object, by name or by a
 *   string written out (`globalThis.fetch`, `self["fetch"]`), or destructured from it.
 * - **client socket:** `WebSocket` or `EventSource` taken as a value, constructed or aliased, bare or
 *   from the global object. Reading one of its members (`WebSocket.READY_STATE_OPEN`, but not its
 *   `prototype`) and `instanceof` are no way out, and `WebSocketPair`, which accepts the inbox's
 *   sockets, is another name.
 * - **socket module:** `cloudflare:sockets`, whose `connect` opens TCP, or Node's `net`, `tls`,
 *   `http`, `https`, `http2`, `dgram` or `dns` (which Workers answers over DNS over HTTPS), bare or
 *   `node:`, imported, re-exported, or loaded by `import()`, `require()` or `getBuiltinModule()`.
 * - **computed module:** `import()`, `require()` or `getBuiltinModule()` handed a name that isn't
 *   written out, which could be any of those.
 * - **getBuiltinModule:** `getBuiltinModule` taken other than called, an alias that would load a
 *   module this can't see. Called with a module written out, it is read as `require` is: Effect asks
 *   it for `node:async_hooks`.
 *
 * What it can't see: a name the code computes as it runs. `globalThis[name]`,
 * `Reflect.get(globalThis, name)`, the global object under another name (`const g = globalThis`),
 * and a string of code evaluated (`eval`, `new Function`, which Workers refuses at run time anyway).
 */
import { Predicate } from "effect";
import { parseSync, Visitor } from "rolldown/utils";
import type { ESTree } from "rolldown/utils";

/** A rule the bundle is held to, by its name. */
export type Rule =
	| "global fetch"
	| "client socket"
	| "socket module"
	| "computed module"
	| "getBuiltinModule";

/** A way out found: the rule it breaks, its code as the bundle writes it, and its line. */
export interface WayOut {
	readonly rule: Rule;
	readonly code: string;
	readonly line: number;
}

/** The names the global object goes by. */
const GLOBAL_OBJECTS = new Set(["globalThis", "self", "window", "global"]);

/** The constructors of a socket a Worker opens to somewhere else. */
const CLIENTS = new Set(["WebSocket", "EventSource"]);

/** The modules that open a socket or send a request, bare and as `node:`, and Cloudflare's sockets. */
const SOCKET_MODULES = new Set([
	"cloudflare:sockets",
	...["net", "tls", "http", "https", "http2", "dgram", "dns", "dns/promises"].flatMap((name) => [
		name,
		`node:${name}`,
	]),
]);

/** What names a module, a key or a member, written out: a string, or a template with nothing in it. */
const written = (node: ESTree.Node | null | undefined): string | undefined => {
	if (node?.type === "Literal") {
		return Predicate.isString(node.value) ? node.value : undefined;
	}

	if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
		return node.quasis[0]?.value.cooked ?? undefined;
	}

	return undefined;
};

/** The name a member is read by, written out: `fetch` of `x.fetch`, `x["fetch"]` or ``x[`fetch`]``. */
const memberName = (node: ESTree.MemberExpression): string | undefined => {
	if (node.computed) {
		return written(node.property);
	}

	return node.property.type === "Identifier" ? node.property.name : undefined;
};

/** The name a key gives, written out: `fetch` of `{ fetch: x }` or `{ "fetch": x }`. */
const keyName = (key: ESTree.PropertyKey, computed: boolean): string | undefined =>
	!computed && key.type === "Identifier" ? key.name : written(key);

/** Whether an expression is the global object: `globalThis`, `self`, `window`, `global`, or one of those read from it. */
const isGlobalObject = (node: ESTree.Node | null): boolean => {
	if (node?.type === "Identifier") {
		return GLOBAL_OBJECTS.has(node.name);
	}

	if (node?.type === "MemberExpression") {
		const name = memberName(node);

		return name !== undefined && GLOBAL_OBJECTS.has(name) && isGlobalObject(node.object);
	}

	return false;
};

/** Whether `getBuiltinModule` is what a call calls: bare, or read from anything. */
const isBuiltinGetter = (node: ESTree.Node): boolean =>
	(node.type === "Identifier" && node.name === "getBuiltinModule") ||
	(node.type === "MemberExpression" && memberName(node) === "getBuiltinModule");

/**
 * Every way out in `code`, a module's text, in the order the code has them. Refuses code that
 * doesn't parse: what can't be read can't be held to anything.
 */
export const waysOut = (code: string): Array<WayOut> => {
	const { program, errors } = parseSync("bundle.js", code, {
		lang: "js",
		sourceType: "module",
		preserveParens: false,
	});

	if (errors.length > 0) {
		throw new Error(`The bundle doesn't parse, so it can't be read: ${errors[0]?.message}`);
	}

	const found: Array<{ readonly rule: Rule; readonly node: ESTree.Node }> = [];

	// Identifiers that name something rather than refer to it: a key, a member's name, a label.
	const names = new Set<ESTree.Node>();
	// A client's constructor read for a member or tested with `instanceof`, which opens nothing.
	const read = new Set<ESTree.Node>();
	// `getBuiltinModule` where a call calls it, and its argument is judged as `require`'s is.
	const called = new Set<ESTree.Node>();

	const fetches: Array<ESTree.Node> = [];
	const clients: Array<ESTree.Node> = [];
	const getters: Array<ESTree.Node> = [];

	/** A module named by `node`'s `name`: a socket module, or a name not written out. */
	const loads = (node: ESTree.Node, name: ESTree.Node | null | undefined) => {
		const module = written(name);

		if (module === undefined) {
			found.push({ rule: "computed module", node });
		} else if (SOCKET_MODULES.has(module)) {
			found.push({ rule: "socket module", node });
		}
	};

	/** What an object pattern takes from `value`: `fetch` or a client from the global object, or the getter from anything. */
	const destructures = (pattern: ESTree.Node, value: ESTree.Node | null) => {
		if (pattern.type !== "ObjectPattern") {
			return;
		}

		for (const property of pattern.properties) {
			if (property.type !== "Property") {
				continue;
			}

			const name = keyName(property.key, property.computed);

			if (name === "getBuiltinModule") {
				found.push({ rule: "getBuiltinModule", node: property });
			} else if (name === "fetch" && isGlobalObject(value)) {
				found.push({ rule: "global fetch", node: property });
			} else if (name !== undefined && CLIENTS.has(name) && isGlobalObject(value)) {
				found.push({ rule: "client socket", node: property });
			}
		}
	};

	/** A key, unless computed: then it is an expression, read as any other. */
	const key = (node: { readonly key: ESTree.Node; readonly computed: boolean }) => {
		if (!node.computed) {
			names.add(node.key);
		}
	};

	new Visitor({
		Identifier(node) {
			if (node.name === "fetch") {
				fetches.push(node);
			} else if (CLIENTS.has(node.name)) {
				clients.push(node);
			} else if (node.name === "getBuiltinModule") {
				getters.push(node);
			}
		},
		MemberExpression(node) {
			if (!node.computed) {
				names.add(node.property);
			}

			const name = memberName(node);

			if (name !== undefined && name !== "prototype" && !node.computed) {
				read.add(node.object);
			}

			if (isGlobalObject(node.object) && name === "fetch") {
				fetches.push(node);
			} else if (isGlobalObject(node.object) && name !== undefined && CLIENTS.has(name)) {
				clients.push(node);
			} else if (name === "getBuiltinModule") {
				getters.push(node);
			}
		},
		BinaryExpression(node) {
			if (node.operator === "instanceof") {
				read.add(node.right);
			}
		},
		Property: key,
		MethodDefinition: key,
		PropertyDefinition: key,
		AccessorProperty: key,
		ImportSpecifier(node) {
			if (node.imported !== node.local) {
				names.add(node.imported);
			}
		},
		ExportSpecifier(node) {
			if (node.exported !== node.local) {
				names.add(node.exported);
			}
		},
		LabeledStatement(node) {
			names.add(node.label);
		},
		BreakStatement(node) {
			if (node.label !== null) {
				names.add(node.label);
			}
		},
		ContinueStatement(node) {
			if (node.label !== null) {
				names.add(node.label);
			}
		},
		MetaProperty(node) {
			names.add(node.meta);
			names.add(node.property);
		},
		VariableDeclarator(node) {
			destructures(node.id, node.init);
		},
		AssignmentExpression(node) {
			destructures(node.left, node.right);
		},
		ImportDeclaration(node) {
			if (SOCKET_MODULES.has(node.source.value)) {
				found.push({ rule: "socket module", node });
			}
		},
		ExportNamedDeclaration(node) {
			if (node.source !== null && SOCKET_MODULES.has(node.source.value)) {
				found.push({ rule: "socket module", node });
			}
		},
		ExportAllDeclaration(node) {
			if (SOCKET_MODULES.has(node.source.value)) {
				found.push({ rule: "socket module", node });
			}
		},
		ImportExpression(node) {
			loads(node, node.source);
		},
		CallExpression(node) {
			if (node.callee.type === "Identifier" && node.callee.name === "require") {
				loads(node, node.arguments[0]);
			} else if (isBuiltinGetter(node.callee)) {
				called.add(node.callee);
				loads(node, node.arguments[0]);
			}
		},
	}).visit(program);

	for (const node of fetches) {
		if (!names.has(node)) {
			found.push({ rule: "global fetch", node });
		}
	}

	for (const node of clients) {
		if (!names.has(node) && !read.has(node)) {
			found.push({ rule: "client socket", node });
		}
	}

	for (const node of getters) {
		if (!names.has(node) && !called.has(node)) {
			found.push({ rule: "getBuiltinModule", node });
		}
	}

	return found
		.toSorted((one, other) => one.node.start - other.node.start)
		.map(({ rule, node }) => ({
			rule,
			code: code.slice(node.start, node.end).replaceAll(/\s+/g, " ").slice(0, 160),
			line: code.slice(0, node.start).split("\n").length,
		}));
};
