/**
 * The ways a core could reach past Cloudflare, read from its bundle: what ships, the vendored Effect
 * and contract with it. The core is our code and fetches nothing outside (control-plane.md,
 * Non-goals), and there is no outbound Worker and no runtime guard to catch it if it did, so this is
 * what keeps that true. The server, hosted and self-host each hold their core to this same file;
 * only the module the parser is imported from differs.
 *
 * The bundle is parsed (oxc, through rolldown), not searched as text, so a comment or a string that
 * says `fetch(` is no finding. Its scopes are resolved, so `fetch`, `WebSocket` and `EventSource`
 * are the globals only where nothing declares them: a parameter or a local named `fetch` is the
 * code's own. The global object's names (`globalThis`, `self`, `window`, `global`) are not resolved:
 * a local of one of them most often holds the global object itself (`var self = this || globalThis`,
 * the polyfill's `var global = …`), so a `fetch` or a client read from any of them counts, however
 * the name is bound. A key is told from a reference: `{ fetch(request) {} }` declares the core's own
 * handler, and `stub.fetch(request)` asks a Durable Object. Each rule:
 *
 * - **global fetch:** the global `fetch` named anywhere but a key, a member's name or a label:
 *   called, aliased, handed on or written in shorthand. And `fetch` read from the global object
 *   (`globalThis`, `self`, `window`, `global`, or one read from another, a local of the same name
 *   included) by a name written out:
 *   `globalThis.fetch`, `self["fetch"]`, ``global[`fetch`]``, `Reflect.get(globalThis, "fetch")`,
 *   `Object.getOwnPropertyDescriptor(globalThis, "fetch")`, or destructured from it, nested, in a
 *   parameter's default or not.
 * - **client socket:** `WebSocket` or `EventSource`, bare or from the global object, taken as a
 *   value: constructed, aliased, extended, bound, or reached through `prototype`. Reading one of its
 *   constants (`WebSocket.READY_STATE_OPEN`, an upper-case name), `instanceof` and `typeof` are no
 *   way out, and `WebSocketPair`, which accepts the inbox's sockets, is another name.
 * - **socket module:** `cloudflare:sockets`, whose `connect` opens TCP, or Node's `net`, `tls`,
 *   `http`, `https`, `http2`, `dgram` or `dns` (which Workers answers over DNS over HTTPS), or the
 *   internal modules Workers implements them with (`_http_client`, `_tls_wrap` and the rest), bare
 *   or `node:`. Imported, re-exported, or loaded by `import()`, `require()`, `__require()` (the
 *   bundler's own), `x.require()` or `getBuiltinModule()`, the name a string or a template written
 *   out.
 * - **computed module:** `import()`, `require()`, `__require()`, `x.require()` or
 *   `getBuiltinModule()` handed a name that isn't written out, which could be any of those.
 * - **getBuiltinModule:** `getBuiltinModule` taken other than called, an alias that would load a
 *   module this can't see, or destructured from anything. Called with a module written out, it is
 *   read as `require` is: Effect asks it for `node:async_hooks`.
 *
 * What it can't see: a name the code computes as it runs (`globalThis[name]`,
 * `Reflect.get(globalThis, "fe" + "tch")`), the global object under a name other than its own four
 * (`const g = globalThis; g.fetch`), `createRequire` from `node:module` with the `require` it makes
 * called later, and a string of code evaluated (`eval`, `new Function`, which Workers refuses at run
 * time anyway). `require`, `getBuiltinModule` and the global object's names count however they are
 * bound, as a local of any of them still loads a module or holds the global object.
 */
import { Predicate } from "effect";
import { parseSync } from "rolldown/utils";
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

/** A constant a client's constructor holds, which constructs nothing: `READY_STATE_OPEN`. */
const CONSTANT = /^[A-Z][A-Z0-9_]*$/;

/**
 * The modules that open a socket or send a request, bare and as `node:`: Node's, the internal ones
 * Workers builds them from, and Cloudflare's sockets.
 */
const SOCKET_MODULES = new Set([
	"cloudflare:sockets",
	...[
		"net",
		"tls",
		"http",
		"https",
		"http2",
		"dgram",
		"dns",
		"dns/promises",
		"_http_agent",
		"_http_client",
		"_http_common",
		"_http_incoming",
		"_http_outgoing",
		"_tls_common",
		"_tls_wrap",
	].flatMap((name) => [name, `node:${name}`]),
]);

/** The calls that read an object's property by a name handed to them: `Reflect.get(target, name)`. */
const PROPERTY_READERS = new Map([
	["Reflect", new Set(["get", "getOwnPropertyDescriptor"])],
	["Object", new Set(["getOwnPropertyDescriptor"])],
]);

/** The names a block or function declares, and the one it is in. */
interface Scope {
	readonly names: Set<string>;
	readonly parent: Scope | undefined;
	/** Whether a `var` declared in it, or in a block inside it, belongs to it: a function's body, a static block, the module. */
	readonly holdsVar: boolean;
}

/** A scope inside `parent`, declaring nothing yet. */
const scopeIn = (parent: Scope | undefined, holdsVar: boolean): Scope => ({
	names: new Set(),
	parent,
	holdsVar,
});

/** Whether `name` is declared in `scope` or one it is in. */
const isBound = (name: string, scope: Scope | undefined): boolean =>
	scope !== undefined && (scope.names.has(name) || isBound(name, scope.parent));

/** The scope a `var` declared in `scope` belongs to. */
const varScope = (scope: Scope): Scope =>
	scope.holdsVar || scope.parent === undefined ? scope : varScope(scope.parent);

/** Whether a value the parser made is a node of its tree. */
const isNode = (value: unknown): value is ESTree.Node =>
	Predicate.hasProperty(value, "type") && Predicate.isString(value.type);

/** Every node directly under `node`, in the order its fields hold them. */
const childrenOf = (node: ESTree.Node): Array<ESTree.Node> => {
	const children: Array<ESTree.Node> = [];
	const fields: ReadonlyArray<unknown> = Object.values(node);

	for (const field of fields) {
		if (Array.isArray(field)) {
			const items: ReadonlyArray<unknown> = field;

			children.push(...items.filter(isNode));
		} else if (isNode(field)) {
			children.push(field);
		}
	}

	return children;
};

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

/**
 * Whether an expression is the global object as written: `globalThis`, `self`, `window`, `global`,
 * or one of those read from another (`globalThis.self`). Whatever declares the name: a local of one
 * of them most often holds the global object itself.
 */
const isGlobalObject = (node: ESTree.Node | null | undefined): boolean => {
	if (node?.type === "Identifier") {
		return GLOBAL_OBJECTS.has(node.name);
	}

	if (node?.type === "MemberExpression") {
		const name = memberName(node);

		return name !== undefined && GLOBAL_OBJECTS.has(name) && isGlobalObject(node.object);
	}

	return false;
};

/** Whether a call loads a module as `require` does: `require`, the bundler's `__require`, or `x.require`. */
const isRequire = (callee: ESTree.Node): boolean =>
	(callee.type === "Identifier" && (callee.name === "require" || callee.name === "__require")) ||
	(callee.type === "MemberExpression" && memberName(callee) === "require");

/** Whether `getBuiltinModule` is what a call calls: bare, or read from anything. */
const isBuiltinGetter = (callee: ESTree.Node): boolean =>
	(callee.type === "Identifier" && callee.name === "getBuiltinModule") ||
	(callee.type === "MemberExpression" && memberName(callee) === "getBuiltinModule");

/** Whether a call reads a property by a name handed to it: `Reflect.get`, `Object.getOwnPropertyDescriptor`. */
const isPropertyReader = (callee: ESTree.Node): boolean => {
	if (callee.type !== "MemberExpression" || callee.object.type !== "Identifier") {
		return false;
	}

	const name = memberName(callee);

	return name !== undefined && (PROPERTY_READERS.get(callee.object.name)?.has(name) ?? false);
};

/** A finding, kept unless the name it reaches the global by is declared where it is. */
interface Candidate {
	readonly rule: Rule;
	readonly node: ESTree.Node;
	readonly global?: { readonly name: string; readonly scope: Scope };
}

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

	const found: Array<Candidate> = [];

	// A client's constructor read for a constant or tested with `instanceof`, which opens nothing.
	const read = new Set<ESTree.Node>();
	// `getBuiltinModule` where a call calls it, and its argument is judged as `require`'s is.
	const called = new Set<ESTree.Node>();

	/** `name`, read from the global object at `node`. */
	const fromGlobal = (node: ESTree.Node, name: string | undefined) => {
		if (name === "fetch") {
			found.push({ rule: "global fetch", node });
		} else if (name !== undefined && CLIENTS.has(name) && !read.has(node)) {
			found.push({ rule: "client socket", node });
		}
	};

	/** A module named by `node`'s `name`: a socket module, or a name not written out. */
	const loads = (node: ESTree.Node, name: ESTree.Node | null | undefined) => {
		const module = written(name);

		if (module === undefined) {
			found.push({ rule: "computed module", node });
		} else if (SOCKET_MODULES.has(module)) {
			found.push({ rule: "socket module", node });
		}
	};

	/**
	 * What a pattern takes from the value it destructures: `fetch` or a client where that value is the
	 * global object, the global object again, nested, and the getter from anything.
	 */
	const takes = (pattern: ESTree.Node, global: boolean) => {
		if (pattern.type === "AssignmentPattern") {
			takes(pattern.left, global);

			return;
		}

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
			} else if (global && (name === "fetch" || (name !== undefined && CLIENTS.has(name)))) {
				fromGlobal(property, name);
			} else {
				takes(property.value, global && name !== undefined && GLOBAL_OBJECTS.has(name));
			}
		}
	};

	/** A pattern that destructures `value`, judged for what it takes from it. */
	const destructures = (pattern: ESTree.Node, value: ESTree.Node | null | undefined) => {
		takes(pattern, isGlobalObject(value));
	};

	/** Declares each name a binding pattern binds in `into`, and walks what it computes in `scope`. */
	const declare = (pattern: ESTree.Node, into: Scope, scope: Scope) => {
		switch (pattern.type) {
			case "Identifier": {
				into.names.add(pattern.name);

				return;
			}

			case "ObjectPattern": {
				for (const property of pattern.properties) {
					if (property.type === "RestElement") {
						declare(property.argument, into, scope);
					} else {
						if (property.computed) {
							walk(property.key, scope);
						}

						declare(property.value, into, scope);
					}
				}

				return;
			}

			case "ArrayPattern": {
				for (const element of pattern.elements) {
					if (element !== null) {
						declare(element, into, scope);
					}
				}

				return;
			}

			case "AssignmentPattern": {
				destructures(pattern.left, pattern.right);
				declare(pattern.left, into, scope);
				walk(pattern.right, scope);

				return;
			}

			case "RestElement": {
				declare(pattern.argument, into, scope);

				return;
			}

			default: {
				walk(pattern, scope);
			}
		}
	};

	/** A function: its parameters in a scope of their own, its body in one inside that. */
	const enterFunction = (node: ESTree.Function | ESTree.ArrowFunctionExpression, scope: Scope) => {
		const parameters = scopeIn(scope, false);

		for (const parameter of node.params) {
			declare(parameter, parameters, parameters);
		}

		if (node.body?.type === "BlockStatement") {
			walkAll(node.body.body, scopeIn(parameters, true));
		} else if (node.body !== null && node.body !== undefined) {
			walk(node.body, parameters);
		}
	};

	/** Each of `nodes`, in `scope`. */
	const walkAll = (nodes: ReadonlyArray<ESTree.Node | null>, scope: Scope) => {
		for (const node of nodes) {
			if (node !== null) {
				walk(node, scope);
			}
		}
	};

	/** A node and everything under it, in `scope`, each name it refers to judged there. */
	const walk = (node: ESTree.Node, scope: Scope): void => {
		switch (node.type) {
			case "Identifier": {
				if (node.name === "fetch") {
					found.push({ rule: "global fetch", node, global: { name: node.name, scope } });
				} else if (CLIENTS.has(node.name) && !read.has(node)) {
					found.push({ rule: "client socket", node, global: { name: node.name, scope } });
				} else if (node.name === "getBuiltinModule" && !called.has(node)) {
					found.push({ rule: "getBuiltinModule", node });
				}

				return;
			}

			case "MemberExpression": {
				const name = memberName(node);

				if (!node.computed && name !== undefined && CONSTANT.test(name)) {
					read.add(node.object);
				}

				if (isGlobalObject(node.object)) {
					fromGlobal(node, name);
				}

				if (name === "getBuiltinModule" && !called.has(node)) {
					found.push({ rule: "getBuiltinModule", node });
				}

				walk(node.object, scope);

				if (node.computed) {
					walk(node.property, scope);
				}

				return;
			}

			case "Property":
			case "MethodDefinition":
			case "PropertyDefinition":
			case "AccessorProperty": {
				if (node.computed) {
					walk(node.key, scope);
				}

				walkAll(
					childrenOf(node).filter((child) => child !== node.key),
					scope,
				);

				return;
			}

			case "BinaryExpression": {
				if (node.operator === "instanceof") {
					read.add(node.right);
				}

				walkAll(childrenOf(node), scope);

				return;
			}

			case "UnaryExpression": {
				if (node.operator === "typeof") {
					read.add(node.argument);
				}

				walkAll(childrenOf(node), scope);

				return;
			}

			case "CallExpression": {
				const [first, second] = node.arguments;

				if (isRequire(node.callee)) {
					loads(node, first);
				} else if (isBuiltinGetter(node.callee)) {
					called.add(node.callee);
					loads(node, first);
				} else if (isPropertyReader(node.callee)) {
					const name = written(second);

					if (name === "getBuiltinModule") {
						found.push({ rule: "getBuiltinModule", node });
					} else if (isGlobalObject(first)) {
						fromGlobal(node, name);
					}
				}

				walkAll(childrenOf(node), scope);

				return;
			}

			case "ImportExpression": {
				loads(node, node.source);
				walkAll(childrenOf(node), scope);

				return;
			}

			case "ImportDeclaration": {
				if (SOCKET_MODULES.has(node.source.value)) {
					found.push({ rule: "socket module", node });
				}

				for (const specifier of node.specifiers) {
					scope.names.add(specifier.local.name);
				}

				return;
			}

			case "ExportNamedDeclaration": {
				if (node.source !== null && SOCKET_MODULES.has(node.source.value)) {
					found.push({ rule: "socket module", node });
				}

				if (node.declaration !== null) {
					walk(node.declaration, scope);
				}

				// `export { x }` refers to its local; `export { x } from "m"` names the module's.
				if (node.source === null) {
					walkAll(
						node.specifiers.map(({ local }) => local),
						scope,
					);
				}

				return;
			}

			case "ExportAllDeclaration": {
				if (SOCKET_MODULES.has(node.source.value)) {
					found.push({ rule: "socket module", node });
				}

				return;
			}

			case "VariableDeclaration": {
				const into = node.kind === "var" ? varScope(scope) : scope;

				for (const declarator of node.declarations) {
					destructures(declarator.id, declarator.init);
					declare(declarator.id, into, scope);

					if (declarator.init !== null) {
						walk(declarator.init, scope);
					}
				}

				return;
			}

			case "AssignmentExpression":
			case "AssignmentPattern": {
				destructures(node.left, node.right);
				walkAll(childrenOf(node), scope);

				return;
			}

			case "FunctionDeclaration": {
				if (node.id !== null) {
					scope.names.add(node.id.name);
				}

				enterFunction(node, scope);

				return;
			}

			case "FunctionExpression": {
				const own = scopeIn(scope, false);

				if (node.id !== null) {
					own.names.add(node.id.name);
				}

				enterFunction(node, own);

				return;
			}

			case "ArrowFunctionExpression": {
				enterFunction(node, scope);

				return;
			}

			case "ClassDeclaration":
			case "ClassExpression": {
				const own = node.type === "ClassExpression" ? scopeIn(scope, false) : scope;

				if (node.id !== null) {
					own.names.add(node.id.name);
				}

				walkAll(
					childrenOf(node).filter((child) => child !== node.id),
					own,
				);

				return;
			}

			case "BlockStatement":
			case "StaticBlock": {
				walkAll(node.body, scopeIn(scope, node.type === "StaticBlock"));

				return;
			}

			case "ForStatement":
			case "ForInStatement":
			case "ForOfStatement": {
				walkAll(childrenOf(node), scopeIn(scope, false));

				return;
			}

			// What it switches on is outside the block its cases share.
			case "SwitchStatement": {
				walk(node.discriminant, scope);
				walkAll(node.cases, scopeIn(scope, false));

				return;
			}

			case "CatchClause": {
				const caught = scopeIn(scope, false);

				if (node.param !== null) {
					declare(node.param, caught, caught);
				}

				walk(node.body, caught);

				return;
			}

			case "LabeledStatement": {
				walk(node.body, scope);

				return;
			}

			case "BreakStatement":
			case "ContinueStatement":
			case "MetaProperty": {
				return;
			}

			default: {
				walkAll(childrenOf(node), scope);
			}
		}
	};

	walkAll(program.body, scopeIn(undefined, true));

	return found
		.filter(({ global }) => global === undefined || !isBound(global.name, global.scope))
		.toSorted((one, other) => one.node.start - other.node.start)
		.map(({ rule, node }) => ({
			rule,
			code: code.slice(node.start, node.end).replaceAll(/\s+/g, " ").slice(0, 160),
			line: code.slice(0, node.start).split("\n").length,
		}));
};
