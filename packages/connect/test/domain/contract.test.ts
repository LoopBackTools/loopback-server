import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Option, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { API_PATH, PREFIX, SEAT_HEADER } from "../../src/contract/index.ts";
import { FromMac, ToMac } from "../../src/contract/schema.ts";
import { unknownMessage } from "../../src/contract/unknown.ts";

/** The routes the contract every part shares names, and no other. */
const ROUTES = [
	"DELETE /stores/{store}/tunnel",
	"DELETE /stores/{store}/waiting/{waiting}",
	"GET /devices",
	"GET /stores/{store}/live",
	"GET /stores/{store}/macs",
	"GET /stores/{store}/tunnel",
	"GET /windows/{window}/live",
	"POST /devices",
	"POST /removals",
	"POST /stores/{store}/tunnel",
	"POST /stores/{store}/tunnel/move",
	"POST /stores/{store}/tunnel/replace",
	"POST /stores/{store}/waiting",
	"POST /windows",
	"PUT /stores/{store}/address",
];

interface Parameter {
	readonly in: string;
	readonly name: string;
	readonly schema: { readonly pattern?: string };
}

interface Operation {
	readonly tags?: ReadonlyArray<string>;
	readonly parameters?: ReadonlyArray<Parameter>;
}

interface Document {
	readonly servers: ReadonlyArray<{ readonly url: string }>;
	readonly paths: Readonly<Record<string, Readonly<Record<string, Operation>>>>;
}

const document: Document = JSON.parse(
	readFileSync(join(import.meta.dirname, "../../openapi/openapi.r1.json"), "utf8"),
);

const operations = Object.entries(document.paths).flatMap(([path, methods]) =>
	Object.entries(methods).map(([method, operation]) => ({
		route: `${method.toUpperCase()} ${path}`,
		operation,
	})),
);

describe("the contract", () => {
	it("serves every route the parts agreed on, and no other", () => {
		expect(operations.map(({ route }) => route).toSorted()).toEqual(ROUTES);
		expect(document.servers.map(({ url }) => url)).toEqual([API_PATH]);
		expect(API_PATH.startsWith(PREFIX)).toBe(true);
	});

	it("gives an agent nothing to call", () => {
		expect(operations.flatMap(({ operation }) => operation.tags ?? [])).toEqual([]);
	});

	// Cloudflare's request logs hide a run of 32 or more hex characters in an address, and the value of
	// a header whose name holds `token`.
	it("puts nothing in an address but ids its logs hide, and the seat in a header they hide", () => {
		const parameters = operations.flatMap(({ operation }) => operation.parameters ?? []);
		const inPath = parameters.filter((parameter) => parameter.in === "path");

		expect(inPath.length).toBeGreaterThan(0);

		for (const { name, schema } of inPath) {
			expect(schema.pattern, name).toMatch(/^\^\[0-9a-f\]\{(?:32|64|32,64)\}\$$/);
		}

		expect(parameters.filter((parameter) => parameter.in === "query")).toEqual([]);
		expect(SEAT_HEADER).toMatch(/token/i);
	});
});

describe("a reader", () => {
	const toMac = Schema.decodeUnknownSync(ToMac);
	const fromMac = Schema.decodeUnknownSync(FromMac);

	it("passes over a message of a type a later revision added, and a field it doesn't know", () => {
		expect(toMac({ type: "weather", sky: "blue" })).toEqual({ type: "unknown", was: "weather" });
		expect(toMac({ type: "tunnel", since: 1 })).toEqual({ type: "tunnel" });
	});

	it("takes an entry's id in lowercase alone, as every side signs it", () => {
		const removal = { type: "removal", order: "0".repeat(32) };
		const entry = "0f8fad5b-d9cb-469f-a165-70867728950e";

		expect(toMac({ ...removal, entry })).toEqual({ ...removal, entry });
		expect(() => toMac({ ...removal, entry: entry.toUpperCase() })).toThrow();
	});

	it("knows every type of this revision, so none of them is ever passed over", () => {
		const types = [...ToMac.members, ...FromMac.members].flatMap((member) =>
			"fields" in member ? [member.fields.type.literal] : [],
		);

		expect(types).toHaveLength(5);

		for (const type of types) {
			expect(Option.isNone(Schema.decodeUnknownOption(unknownMessage)({ type }))).toBe(true);
		}
	});

	it("refuses one of a type it knows that is badly formed, never passing it over", () => {
		expect(() => toMac({ type: "removal", order: "not an order" })).toThrow();
		expect(() => fromMac({ type: "state", doing: "awake" })).toThrow();
	});
});
