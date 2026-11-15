import { describe, expect, it } from "vitest";
import { unwrapTicket, uploadPath, wrapTicket } from "../../src/edge/addresses.ts";

describe("an event ticket the edge hands out", () => {
	it("carries its workspace in front of the core's ticket, with the dots in it escaped", () => {
		expect(wrapTicket("w.1", "s1.abc")).toBe("w%2E1.s1.abc");
	});

	it("is split back into its workspace and the core's ticket", () => {
		expect(unwrapTicket("w%2E1.s1.abc")).toEqual({ workspace: "w.1", ticket: "s1.abc" });
		expect(unwrapTicket(wrapTicket("a/b c", "s1.abc"))).toEqual({
			workspace: "a/b c",
			ticket: "s1.abc",
		});
	});

	it("is a token a Sec-WebSocket-Protocol value can carry, whatever the workspace is called", () => {
		// RFC 9110's token characters: what a subprotocol may be made of. `(` and `)` are not among them.
		const token = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
		const printable = Array.from({ length: 0x7f - 0x20 }, (_, at) =>
			String.fromCodePoint(0x20 + at),
		);
		for (const workspace of ["a(b)", "(", ")", printable.join(""), "café ☕"]) {
			const ticket = wrapTicket(workspace, "s1.abc");
			expect(ticket, workspace).toMatch(token);
			expect(unwrapTicket(ticket), workspace).toEqual({ workspace, ticket: "s1.abc" });
		}
		expect(wrapTicket("a(b)", "s1.abc")).toBe("a%28b%29.s1.abc");
	});

	it("reads a revision 2 ticket, which names no workspace, as the space's own", () => {
		expect(unwrapTicket("s1.abc")).toEqual({ workspace: "s1", ticket: "s1.abc" });
	});

	it("refuses anything else", () => {
		expect(unwrapTicket("a..b")).toBeUndefined();
		expect(unwrapTicket("a.b.c.d")).toBeUndefined();
		expect(unwrapTicket("")).toBeUndefined();
		expect(unwrapTicket("%E0%A4%A.s1.abc")).toBeUndefined();
	});
});

describe("an upload address", () => {
	it("names the workspace, the space and the token, each escaped", () => {
		expect(uploadPath({ workspace: "w", spaceId: "s", token: "t/1" })).toBe(
			"/api/v1/uploads/w/s/t%2F1",
		);
	});
});
