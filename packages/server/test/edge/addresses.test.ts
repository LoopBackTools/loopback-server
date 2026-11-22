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

	it("passes the core's ticket on as it came, whatever it holds: only the core reads it", () => {
		for (const ticket of ["abc", "s1.abc", "s1.a.b.c", ".abc", "a..b"]) {
			expect(unwrapTicket(wrapTicket("w.1", ticket)), ticket).toEqual({ workspace: "w.1", ticket });
		}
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

	it("refuses one that names no workspace, or no ticket after it", () => {
		expect(unwrapTicket("s1abc")).toBeUndefined();
		expect(unwrapTicket(".s1.abc")).toBeUndefined();
		expect(unwrapTicket("w.")).toBeUndefined();
		expect(unwrapTicket("")).toBeUndefined();
		expect(unwrapTicket("%E0%A4%A.s1.abc")).toBeUndefined();
	});
});

describe("an upload address", () => {
	it("names the workspace, the space and the token, each escaped", () => {
		expect(uploadPath({ workspace: "w", storeRef: "s", token: "t/1" })).toBe(
			"/api/v1/uploads/w/s/t%2F1",
		);
	});

	it("escapes the !, ', (, ) and * that encodeURIComponent leaves, and reads back as it was", () => {
		const workspace = "x'(calc)'!*";
		const path = uploadPath({ workspace, storeRef: "s", token: "t" });
		expect(path).toBe("/api/v1/uploads/x%27%28calc%29%27%21%2A/s/t");
		expect(decodeURIComponent(path.split("/")[4] ?? "")).toBe(workspace);
	});
});
