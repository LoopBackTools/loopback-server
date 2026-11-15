import { describe, expect, it } from "vitest";
import { APP_INBOX, inboxAt, inboxOrigin } from "../../src/edge/index.ts";

describe("inboxOrigin", () => {
	it("reads the origin of a URL", () => {
		expect(inboxOrigin("https://inbox.example.com")).toBe("https://inbox.example.com");
		expect(inboxOrigin("http://localhost:5173")).toBe("http://localhost:5173");
	});

	it("drops a path, a trailing slash and a query", () => {
		expect(inboxOrigin("https://inbox.example/")).toBe("https://inbox.example");
		expect(inboxOrigin("https://inbox.example/w/")).toBe("https://inbox.example");
		expect(inboxOrigin("https://inbox.example:8443/a/b?c=d")).toBe("https://inbox.example:8443");
	});

	it("trims whitespace", () => {
		expect(inboxOrigin("  https://inbox.example \n")).toBe("https://inbox.example");
	});

	it("refuses a value with no scheme, saying what it must be", () => {
		expect(() => inboxOrigin("inbox.example")).toThrow(
			'LOOPBACK_INBOX_URL must be the origin the inbox is served from, such as https://inbox.example.com, not "inbox.example".',
		);
	});

	it("refuses a scheme that isn't http or https", () => {
		for (const value of ["ftp://inbox.example", "javascript:alert(1)", "file:///etc/passwd"]) {
			expect(() => inboxOrigin(value)).toThrow(/must be the origin the inbox is served from/);
		}
	});

	it("refuses an empty value", () => {
		expect(() => inboxOrigin("  ")).toThrow(/must be the origin/);
	});
});

describe("inboxAt", () => {
	const inbox = inboxAt("https://inbox.example");

	it("opens at its origin, whatever origin the edge is on", () => {
		expect(inbox.home("https://api.example")).toBe("https://inbox.example");
	});

	it("links a space and an ask with the app's paths", () => {
		expect(inbox.url({ origin: "https://api.example", workspace: "w", space: "main" })).toBe(
			"https://inbox.example/w/main",
		);
		expect(
			inbox.url({ origin: "https://api.example", workspace: "w", space: "a b", askId: "q/1" }),
		).toBe("https://inbox.example/w/a%20b/asks/q%2F1");
	});

	it("links the way APP_INBOX does on the same origin", () => {
		const link = { origin: "https://inbox.example", workspace: "w", space: "main", askId: "ask-1" };
		expect(inbox.url(link)).toBe(APP_INBOX.url(link));
	});
});
