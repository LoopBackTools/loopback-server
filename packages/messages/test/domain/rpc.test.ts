import { Option } from "effect";
import { describe, expect, it } from "vitest";
import { LIVE_HEADER, liveOpeningOf, liveUpgrade, percentDecoded } from "../../src/rpc/index.ts";

/**
 * A live socket's opening crosses from the edge to the core, and on to the board, in a header of its
 * upgrade (`liveUpgrade`). A header's value is bytes, and the opening holds text of any kind, a
 * person's name and a label's value, so it goes percent-encoded. Run on Node, whose Headers refuses a
 * character past 255 and sends one up to it as a byte that isn't UTF-8, as a client's would.
 */

describe("a live socket's opening", () => {
	it("crosses its upgrade whatever text it holds", () => {
		const caller = { space: "default", person: { id: "jose", name: "José 日本" } } as const;

		const input = { board: "auth-migration", label: "team=日本", for: "auth-migration.token" };
		const request = liveUpgrade({ caller, input, until: 1000 }, { Upgrade: "websocket" });

		expect(request.headers.get(LIVE_HEADER)).toMatch(/^[\u0021-\u007e]+$/);
		expect(liveOpeningOf(request)).toEqual(Option.some({ caller, input, until: 1000 }));
		expect(request.headers.get("Upgrade")).toBe("websocket");
	});

	it.each([
		["a moment", 1000, 1000],
		["no end, as a credential that never runs out has", Infinity, undefined],
		["an end that is no time, as one that has been", Number.NaN, 0],
		["an end before all time, as one that has been", Number.NEGATIVE_INFINITY, 0],
	])("says when its credential runs out: %s", (_what, until, says) => {
		const caller = { space: "default", person: { id: "ada", name: "Ada" } } as const;
		const input = { board: "auth-migration" };
		const request = liveUpgrade({ caller, input, until }, { Upgrade: "websocket" });

		expect(Option.map(liveOpeningOf(request), (opening) => opening.until)).toEqual(
			Option.some(says),
		);
	});

	it("reads no opening from a header that isn't one", () => {
		for (const header of ["%E0%A4%A", encodeURIComponent("{}"), "not json"]) {
			const request = new Request("https://core/live", { headers: { [LIVE_HEADER]: header } });

			expect(liveOpeningOf(request), header).toEqual(Option.none());
		}

		expect(liveOpeningOf(new Request("https://core/live"))).toEqual(Option.none());
	});

	it("carries a client's label filter through Node's Headers only percent-encoded", () => {
		const headers = new Headers();

		expect(() => headers.set("Loopback-Messages-Label", "team=日本")).toThrow(/ByteString/);

		for (const label of ["team=日本", "owner=José"]) {
			headers.set("Loopback-Messages-Label", encodeURIComponent(label));

			expect(percentDecoded(headers.get("Loopback-Messages-Label") ?? ""), label).toEqual(
				Option.some(label),
			);
		}
	});

	it("decodes percent-encoding of UTF-8, and nothing else", () => {
		expect(percentDecoded(encodeURIComponent("owner=José"))).toEqual(Option.some("owner=José"));
		expect(percentDecoded("state=open")).toEqual(Option.some("state=open"));
		expect(percentDecoded("%E0%A4%A")).toEqual(Option.none());
		expect(percentDecoded("%C3")).toEqual(Option.none());
	});
});
