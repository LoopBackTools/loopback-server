import { inboxPath } from "@loopbacktools/contract";
import { describe, expect, it } from "vitest";
import { APP_INBOX, inboxAt, inboxOriginOf } from "../../src/edge/index.ts";

describe("inboxOriginOf", () => {
	it("reads the origin of a URL", () => {
		expect(inboxOriginOf("https://inbox.example.com")).toBe("https://inbox.example.com");
		expect(inboxOriginOf("http://localhost:5173")).toBe("http://localhost:5173");
	});

	it("drops a path, a trailing slash and a query", () => {
		expect(inboxOriginOf("https://inbox.example/")).toBe("https://inbox.example");
		expect(inboxOriginOf("https://inbox.example/w/")).toBe("https://inbox.example");
		expect(inboxOriginOf("https://inbox.example:8443/a/b?c=d")).toBe("https://inbox.example:8443");
	});

	it("trims whitespace", () => {
		expect(inboxOriginOf("  https://inbox.example \n")).toBe("https://inbox.example");
	});

	it("reads a setting that is unset, empty or blank as naming no inbox", () => {
		for (const value of [undefined, "", "  ", " \n\t"]) {
			expect(inboxOriginOf(value), JSON.stringify(value)).toBeUndefined();
		}
	});

	it("refuses a value with no scheme, saying what it must be", () => {
		expect(() => inboxOriginOf("inbox.example")).toThrow(
			`An inbox's address must be an http(s) URL with its scheme, such as https://inbox.example, not "inbox.example".`,
		);
	});

	it("refuses a scheme that isn't http or https", () => {
		for (const value of ["ftp://inbox.example", "javascript:alert(1)", "file:///etc/passwd"]) {
			expect(() => inboxOriginOf(value)).toThrow(/must be an http\(s\) URL/);
		}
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
			inbox.url({
				origin: "https://api.example",
				workspace: "w",
				space: "a b",
				askId: "q/1",
				owner: "ada lovelace",
			}),
		).toBe("https://inbox.example/w/a%20b/asks/q%2F1?owner=ada+lovelace");
	});

	it("names the owner of every ask it links to", () => {
		const space = { origin: "https://api.example", workspace: "w", space: "main" } as const;
		// @ts-expect-error A link to an ask names its owner, the person whose store holds it.
		void inbox.url({ ...space, askId: "q/1" });
		// @ts-expect-error An owner names the ask's store, so it comes with an ask.
		void inbox.url({ ...space, owner: "ada" });
		expect(inbox.url({ ...space, askId: "q/1", owner: "ada" })).toBe(
			"https://inbox.example/w/main/asks/q%2F1?owner=ada",
		);
	});

	it("links the way APP_INBOX does on the same origin", () => {
		const link = {
			origin: "https://inbox.example",
			workspace: "w",
			space: "main",
			askId: "ask-1",
			owner: "ada",
		};

		expect(inbox.url(link)).toBe(APP_INBOX.url(link));
	});
});

describe("APP_INBOX", () => {
	it("links a space and an ask at the paths the contract says an inbox serves, each part encoded as it encodes them", () => {
		const space = { origin: "https://edge.example", workspace: "w" } as const;

		expect(APP_INBOX.url({ ...space, space: "s", askId: "a b", owner: "o" })).toBe(
			`https://edge.example${inboxPath("s", { owner: "o", id: "a b" })}`,
		);
		expect(APP_INBOX.url({ ...space, space: "a/b?", askId: "q/1#x", owner: "ada & bo" })).toBe(
			`https://edge.example${inboxPath("a/b?", { owner: "ada & bo", id: "q/1#x" })}`,
		);
		expect(APP_INBOX.url({ ...space, space: "a/b" })).toBe(
			`https://edge.example${inboxPath("a/b")}`,
		);
	});
});
