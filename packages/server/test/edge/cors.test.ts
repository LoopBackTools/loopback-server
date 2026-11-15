import { describe, expect, it } from "vitest";
import { APP_INBOX } from "../../src/edge/index.ts";
import { BASE, deploy, fetchEdge, TOKENS } from "./helpers.ts";

const INBOX = "https://inbox.example";
const elsewhere = deploy({
	inbox: () => ({ home: () => `${INBOX}/`, url: ({ space }) => `${INBOX}/w/${space}` }),
});
const auth = { Authorization: `Bearer ${TOKENS.owner}` };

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

	it("answers the inbox's preflight, and refuses another origin's", async () => {
		const preflight = (origin: string) =>
			fetchEdge(
				`${BASE}/snapshot`,
				{
					method: "OPTIONS",
					headers: { Origin: origin, "Access-Control-Request-Method": "GET" },
				},
				elsewhere,
			);
		const ok = await preflight(INBOX);
		expect(ok.status).toBe(204);
		expect(ok.headers.get("Access-Control-Allow-Origin")).toBe(INBOX);
		expect(ok.headers.get("Access-Control-Allow-Methods")).toContain("POST");
		expect(ok.headers.get("Access-Control-Allow-Headers")).toBe("Authorization, Content-Type");
		expect(ok.headers.get("Access-Control-Max-Age")).not.toBeNull();
		const refused = await preflight("https://evil.example");
		expect(refused.headers.get("Access-Control-Allow-Origin")).toBeNull();
		expect(refused.headers.get("Access-Control-Allow-Methods")).toBeNull();
	});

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
