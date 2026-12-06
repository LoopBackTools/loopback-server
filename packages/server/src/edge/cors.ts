import { BUILD_HEADER, REVISION_HEADER } from "@loopbacktools/contract";
import type { MiddlewareHandler } from "hono";
import type { Deployment } from "./deployment.ts";
import type { AppEnv } from "./generated/runtime.gen.ts";

/** The methods the API answers: what a preflight allows. */
const METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";

/**
 * What a browser client may send: its bearer token, the bodies it writes, and the contract revision
 * the client sends on every request. None but `Content-Type` of a few types is CORS-safelisted, so
 * each is named here or the browser refuses the preflight.
 */
const REQUEST_HEADERS = ["Authorization", "Content-Type", REVISION_HEADER].join(", ");

/** What a browser client reads from an answer: when to retry, and which code answered. */
const EXPOSED = ["Retry-After", REVISION_HEADER, BUILD_HEADER].join(", ");

/** How long a browser may keep a preflight's answer, in seconds. */
const MAX_AGE = "600";

/**
 * The one origin other than its own that may call the API from a browser: where the deployment's
 * inbox lives, which its `inbox` port knows. `undefined` when the inbox is on the edge's own
 * origin, and so needs nothing, or when the port names no origin.
 */
export const allowedOrigin = (deployment: Deployment, own: string): string | undefined => {
	try {
		const { origin } = new URL(deployment.inbox.home(own));

		return origin === own ? undefined : origin;
	} catch {
		return undefined;
	}
};

/**
 * CORS for `/api/v1/*`, and for each mount's paths, which the inbox calls as it calls the API, for
 * the deployment's inbox when it is on another origin. A caller from any other origin gets no CORS
 * headers, and a preflight from it is answered without the allow headers, so the browser refuses it.
 * There is no `Access-Control-Allow-Credentials`: the API takes bearer tokens, never cookies. Needs
 * `deployment` set, so it is registered after it.
 */
export const cors: MiddlewareHandler<AppEnv> = async (c, next) => {
	const allowed = allowedOrigin(c.get("deployment"), new URL(c.req.url).origin);
	const origin = c.req.header("Origin");
	const permitted = allowed !== undefined && origin === allowed;

	// Only a real preflight is answered here: any other OPTIONS is the route's.
	if (c.req.method === "OPTIONS" && c.req.header("Access-Control-Request-Method") !== undefined) {
		const headers = new Headers({ Vary: "Origin" });

		if (permitted) {
			headers.set("Access-Control-Allow-Origin", allowed);
			headers.set("Access-Control-Allow-Methods", METHODS);
			headers.set("Access-Control-Allow-Headers", REQUEST_HEADERS);
			headers.set("Access-Control-Max-Age", MAX_AGE);
		}

		return new Response(null, { status: 204, headers });
	}

	await next();

	if (allowed === undefined) {
		return;
	}

	// A response the core sent through the binding can't have its headers changed.
	if (c.res.status === 101) {
		return;
	}

	c.res = new Response(c.res.body, c.res);

	if (!(c.res.headers.get("Vary") ?? "").split(",").some((v) => v.trim() === "Origin")) {
		c.res.headers.append("Vary", "Origin");
	}

	if (permitted) {
		c.res.headers.set("Access-Control-Allow-Origin", allowed);
		c.res.headers.set("Access-Control-Expose-Headers", EXPOSED);
	}
};
