import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { FromMac, ToMac } from "../../src/contract/schema.ts";
import { readFromService } from "../devices/messages.ts";
import { vectors } from "./vectors.ts";

const { toMac, fromMac, badlyFormed } = vectors.messages;

/**
 * The messages every side reads alike. Two readers are held to them here: the package's own, and the one
 * the tests' Mac has, which is written from the contract alone.
 */
describe("a message of the Mac's WebSocket", () => {
	it.each(toMac)("to it is read whole by both: $about", ({ first, message }) => {
		expect(Schema.decodeUnknownSync(ToMac)(message)).toEqual(message);
		expect(readFromService(JSON.stringify(message), !first)).toEqual(message);
	});

	it.each(fromMac)("from it is read whole by the service: $about", ({ message }) => {
		expect(Schema.decodeUnknownSync(FromMac)(message)).toEqual(message);
	});

	it.each(badlyFormed)("closes the connection, as a Mac can't act on it: $about", (example) => {
		expect(readFromService(JSON.stringify(example.message), !example.first)).toBeUndefined();
	});

	it("is here in every form there is, so none is left for one side to find out", () => {
		const forms = [...toMac, ...fromMac].map(({ message: { type, ...rest } }) =>
			[type, ...Object.keys(rest).toSorted()].join(" "),
		);

		expect(forms.toSorted()).toEqual([
			"removal ask device order",
			"removal ask entry order",
			"removed ask device held order out seen signature",
			"removed ask entry held order out seen signature",
			"seen",
			"seen pass seen waiting",
			"seen seen",
			"seen seen waiting",
			"seen waiting",
			"state address doing held seen version",
			"state doing seen version",
			"tunnel",
		]);
	});
});
