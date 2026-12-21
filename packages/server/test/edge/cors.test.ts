import { describe, expect, it } from "vitest";
import { APP_INBOX, inboxAt, rpcOf } from "../../src/edge/index.ts";
import { env } from "cloudflare:workers";
import { BASE, deploy, fetchEdge, TOKENS } from "./helpers.ts";

const INBOX = "https://inbox.example";

const elsewhere = deploy({
	inbox: () => ({ home: () => `${INBOX}/`, url: ({ space }) => `${INBOX}/w/${space}` }),
});

const auth = { Authorization: `Bearer ${TOKENS.owner.inbox}` };

const preflight = (
	origin: string,
	method: string,
	headers = "authorization,content-type,loopback-revision",
) =>
	fetchEdge(
		`${BASE}/snapshot`,
		{
			method: "OPTIONS",
			headers: {
				Origin: origin,
				"Access-Control-Request-Method": method,
				"Access-Control-Request-Headers": headers,
			},
		},
		elsewhere,
	);

describe("CORS for an inbox on another origin", () => {
	it("lets the inbox's origin read the API", async () => {
		const res = await fetchEdge(
			`${BASE}/snapshot`,
			{ headers: { ...auth, Origin: INBOX } },
			elsewhere,
		);

		expect(res.status).toBe(200);
		expect(res.headers.get("Access-Control-Allow-Origin")).toBe(INBOX);
		expect(res.headers.get("Vary")).toContain("Origin");
		expect(res.headers.get("Access-Control-Expose-Headers")).toContain("Retry-After");
		expect(res.headers.get("Access-Control-Expose-Headers")).toContain("Loopback-Revision");
		expect(res.headers.get("Access-Control-Expose-Headers")).toContain("Loopback-Socket-Lasts");
		expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
	});

	it("gives another origin no allow headers", async () => {
		const res = await fetchEdge(
			`${BASE}/snapshot`,
			{ headers: { ...auth, Origin: "https://evil.example" } },
			elsewhere,
		);

		expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
		expect(res.headers.get("Access-Control-Expose-Headers")).toBeNull();
	});

	// The client sends the revision header on every request; a browser preflights it.
	it.each(["GET", "POST", "PUT"])(
		"answers the inbox's %s preflight for what the client sends",
		async (method) => {
			const ok = await preflight(INBOX, method);
			expect(ok.status).toBe(204);
			expect(ok.headers.get("Access-Control-Allow-Origin")).toBe(INBOX);
			const methods = (ok.headers.get("Access-Control-Allow-Methods") ?? "").split(/,\s*/);
			expect(methods).toContain(method);

			const allowed = (ok.headers.get("Access-Control-Allow-Headers") ?? "")
				.toLowerCase()
				.split(/,\s*/);

			for (const sent of ["authorization", "content-type", "loopback-revision"]) {
				expect(allowed).toContain(sent);
			}

			expect(ok.headers.get("Access-Control-Max-Age")).not.toBeNull();
			expect(ok.headers.get("Vary")).toContain("Origin");
		},
	);

	it("refuses another origin's preflight, still varying on Origin", async () => {
		const refused = await preflight("https://evil.example", "GET");
		expect(refused.headers.get("Access-Control-Allow-Origin")).toBeNull();
		expect(refused.headers.get("Access-Control-Allow-Methods")).toBeNull();
		expect(refused.headers.get("Vary")).toContain("Origin");
	});

	it("answers only a real preflight", async () => {
		const plain = await fetchEdge(
			`${BASE}/snapshot`,
			{ method: "OPTIONS", headers: { Origin: INBOX } },
			elsewhere,
		);

		expect(plain.status).not.toBe(204);
		expect(plain.headers.get("Access-Control-Allow-Methods")).toBeNull();
	});

	it("varies on Origin wherever a cache could keep the answer", async () => {
		for (const origin of [INBOX, "https://evil.example", undefined]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const res = await fetchEdge(
				`${BASE}/openapi.json`,
				{ headers: origin === undefined ? {} : { Origin: origin } },
				elsewhere,
			);

			expect(res.headers.get("Vary")).toContain("Origin");
			expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
		}

		const other = await fetchEdge(
			`${BASE}/snapshot`,
			{ headers: { ...auth, Origin: "https://evil.example" } },
			elsewhere,
		);

		expect(other.headers.get("Vary")).toContain("Origin");
	});

	it("sends the allow headers on a 503 asking for a retry", async () => {
		const behind = deploy({
			inbox: () => ({ home: () => INBOX, url: ({ space }) => `${INBOX}/w/${space}` }),
			cores: () => ({ of: () => rpcOf(env.OLD_CORE) }),
		});

		const res = await fetchEdge(
			`${BASE}/snapshot`,
			{ headers: { ...auth, Origin: INBOX } },
			behind,
		);

		expect(res.status).toBe(503);
		expect(await res.json()).toMatchObject({ code: "core.retry_later" });
		expect(res.headers.get("Access-Control-Allow-Origin")).toBe(INBOX);
		expect(res.headers.get("Access-Control-Expose-Headers")).toContain("Retry-After");
	}, 30_000);

	it("sends the allow headers on a 401 and a 404 too", async () => {
		const unauthorized = await fetchEdge(
			`${BASE}/snapshot`,
			{ headers: { Origin: INBOX } },
			elsewhere,
		);

		expect(unauthorized.status).toBe(401);
		expect(unauthorized.headers.get("Access-Control-Allow-Origin")).toBe(INBOX);

		const missing = await fetchEdge(
			`${BASE}/no-such-route`,
			{ headers: { ...auth, Origin: INBOX } },
			elsewhere,
		);

		expect(missing.status).toBe(404);
		expect(missing.headers.get("Access-Control-Allow-Origin")).toBe(INBOX);
	});
});

describe("CORS for an inbox on the edge's own origin", () => {
	it("sends none", async () => {
		const own = deploy({ inbox: () => APP_INBOX });

		const res = await fetchEdge(
			`${BASE}/snapshot`,
			{ headers: { ...auth, Origin: new URL(BASE).origin } },
			own,
		);

		expect(res.status).toBe(200);
		expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
		expect(res.headers.get("Vary")).toBeNull();
	});
});

const preflightFrom = (origin: string) => ({
	Origin: origin,
	"Access-Control-Request-Method": "GET",
	"Access-Control-Request-Headers": "authorization",
});

describe("CORS for an inboxAt inbox", () => {
	const atOrigin = deploy({ inbox: () => inboxAt(INBOX) });

	it("allows a preflight from the inbox's origin", async () => {
		const res = await fetchEdge(
			`${BASE}/snapshot`,
			{ method: "OPTIONS", headers: preflightFrom(INBOX) },
			atOrigin,
		);

		expect(res.status).toBe(204);
		expect(res.headers.get("Access-Control-Allow-Origin")).toBe(INBOX);
	});

	it("allows the API call from it, and no other origin", async () => {
		const ok = await fetchEdge(
			`${BASE}/snapshot`,
			{ headers: { ...auth, Origin: INBOX } },
			atOrigin,
		);

		expect(ok.headers.get("Access-Control-Allow-Origin")).toBe(INBOX);

		const other = await fetchEdge(
			`${BASE}/snapshot`,
			{ method: "OPTIONS", headers: preflightFrom("https://evil.example") },
			atOrigin,
		);

		expect(other.headers.get("Access-Control-Allow-Origin")).toBeNull();
	});
});
