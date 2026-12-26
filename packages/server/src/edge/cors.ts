import { BUILD_HEADER, REVISION_HEADER, SOCKET_LASTS_HEADER } from "@loopbacktools/contract";
import type { MiddlewareHandler } from "hono";
import type { Deployment } from "./deployment.ts";
import type { AppEnv } from "./generated/runtime.gen.ts";
import type { MountHttp } from "./mount.ts";

/** The methods the API answers: what a preflight allows. */
const METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";

/**
 * The headers CORS lets a browser client send to some of the edge's paths, and read from their
 * answers, each list as a header writes it. None a client sends but `Content-Type` of a few types is
 * CORS-safelisted, so each is named or the browser refuses the preflight.
 */
export interface CorsHeaders {
	readonly sent: string;
	readonly read: string;
}

/**
 * What a browser client sends and reads on any of the edge's paths, and `sent` and `read` beside:
 * its bearer token and the bodies it writes, and when to retry.
 */
const corsHeaders = (sent: ReadonlyArray<string>, read: ReadonlyArray<string>): CorsHeaders => ({
	sent: ["Authorization", "Content-Type", ...sent].join(", "),
	read: ["Retry-After", ...read].join(", "),
});

/**
 * The inbox's API's: the contract revision a client sends on every request, the revision and build of
 * the code that answered, and how long a ticket's socket lasts.
 */
export const API_CORS = corsHeaders(
	[REVISION_HEADER],
	[REVISION_HEADER, BUILD_HEADER, SOCKET_LASTS_HEADER],
);

/**
 * A mount's paths': the headers the mount declares (`Mount.headers`), each sent and read, then those
 * it lists for a browser to send, or to read (`Mount.cors`), and none of the inbox's, which its
 * paths never name.
 */
export const mountCors = ({ headers, cors }: Pick<MountHttp, "headers" | "cors">): CorsHeaders =>
	corsHeaders(
		[...Object.keys(headers), ...(cors?.sent ?? [])],
		[...Object.keys(headers), ...(cors?.read ?? [])],
	);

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
 * CORS for `/api/v1/*` (`API_CORS`), and for each mount's paths (`mountCors`), which the inbox calls
 * as it calls the API, for the deployment's inbox when it is on another origin: `listed` are what a
 * client may send to the paths, and read from their answers. A caller from any other origin gets no
 * CORS headers, and a preflight from it is answered without the allow headers, so the browser
 * refuses it. There is no `Access-Control-Allow-Credentials`: the API takes bearer tokens, never
 * cookies. Needs `deployment` set, so it is registered after it.
 */
export const cors =
	(listed: CorsHeaders): MiddlewareHandler<AppEnv> =>
	async (c, next) => {
		const allowed = allowedOrigin(c.get("deployment"), new URL(c.req.url).origin);
		const origin = c.req.header("Origin");
		const permitted = allowed !== undefined && origin === allowed;

		// Only a real preflight is answered here: any other OPTIONS is the route's.
		if (c.req.method === "OPTIONS" && c.req.header("Access-Control-Request-Method") !== undefined) {
			const headers = new Headers({ Vary: "Origin" });

			if (permitted) {
				headers.set("Access-Control-Allow-Origin", allowed);
				headers.set("Access-Control-Allow-Methods", METHODS);
				headers.set("Access-Control-Allow-Headers", listed.sent);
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
			c.res.headers.set("Access-Control-Expose-Headers", listed.read);
		}
	};
