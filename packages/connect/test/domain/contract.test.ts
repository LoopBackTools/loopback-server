import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Option, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { API_PATH, PASS_HEADER, PREFIX, SEAT_HEADER } from "../../src/contract/index.ts";
import { Address, Devices, FromMac, Problem, ToMac, Tunnel } from "../../src/contract/schema.ts";
import { unknownMessage } from "../../src/contract/unknown.ts";
import { vectors } from "./vectors.ts";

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
	readonly security?: ReadonlyArray<Readonly<Record<string, ReadonlyArray<string>>>>;
}

interface Document {
	readonly servers: ReadonlyArray<{ readonly url: string }>;
	readonly paths: Readonly<Record<string, Readonly<Record<string, Operation>>>>;
	readonly components: {
		readonly securitySchemes: Readonly<
			Record<string, { readonly in?: string; readonly name?: string }>
		>;
	};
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

	it("says of every call whether a person's app makes it or a Mac does, and what it has to show", () => {
		const { securitySchemes } = document.components;

		for (const { route, operation } of operations) {
			const isMacs = route.includes("/stores/");
			expect(operation.tags, route).toEqual([isMacs ? "Mac" : "Person"]);

			// A Mac shows its pass and its signature, both of them.
			const shown = (operation.security ?? []).map((one) =>
				Object.keys(one).map((name) => securitySchemes[name]?.name ?? name),
			);

			expect(shown, route).toEqual([isMacs ? ["Signature", PASS_HEADER] : ["BearerAuth"]]);
		}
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

	it("takes a device of a kind it doesn't know, in a state it doesn't know, and still has the rest", () => {
		const mac = {
			id: vectors.keys.mac.machine.id,
			name: "Study Mac",
			kind: "mac",
			keys: {
				person: vectors.keys.mac.person.public,
				approval: vectors.keys.mac.approval.public,
				machine: vectors.keys.mac.machine.public,
			},
			registeredAt: "2026-12-19T00:00:00Z",
			leaving: false,
			mac: { presence: "online", way: "ours" },
		};

		const watch = { ...mac, kind: "watch", mac: { presence: "dreaming", way: "by-balloon" } };
		const later = { store: "0".repeat(64), windows: [], removals: [], devices: [watch, mac] };
		const { devices } = Schema.decodeUnknownSync(Devices)(later);

		expect(devices.map(({ name, kind }) => [name, kind])).toEqual([
			["Study Mac", "unknown"],
			["Study Mac", "mac"],
		]);
		expect(devices.map((device) => device.mac)).toEqual([
			{ presence: "unknown", way: "unknown" },
			{ presence: "online", way: "ours" },
		]);
	});

	it("takes a tunnel in a state it doesn't know for one still being made", () => {
		const tunnel = Schema.decodeUnknownSync(Tunnel);

		for (const status of ["making", "ready", "full", "failed"]) {
			expect(tunnel({ status })).toEqual({ status });
		}

		expect(tunnel({ status: "thinking" })).toEqual({ status: "making" });
	});

	it("takes a problem with a code it doesn't know, and keeps the code", () => {
		const problem = { code: "tea.only", message: "There is only tea." };

		expect(Schema.decodeUnknownSync(Problem)(problem)).toEqual(problem);
	});

	it("takes a Mac's address written in the one way there is, and no other", () => {
		const isAddress = Schema.is(Address);

		for (const address of [
			"https://mac.example.com",
			"https://mac.example.com:8443",
			"https://mac.example.com:65535",
			"https://mac",
		]) {
			expect(isAddress(address), address).toBe(true);
		}

		for (const address of [
			"http://mac.example.com",
			"https://mac.example.com/",
			"https://MAC.example.com",
			"https://me@mac.example.com",
			"https://mac.example.com?a",
			"https://",
			// A port it has anyway, or that there isn't, or with a 0 before it.
			"https://mac.example.com:443",
			"https://mac.example.com:0",
			"https://mac.example.com:08443",
			"https://mac.example.com:65536",
			// A host no name can be.
			"https://mac..example.com",
			"https://-mac.example.com",
			"https://mac-.example.com",
			"https://mac.example.com.",
			`https://${"a".repeat(64)}.example.com`,
		]) {
			expect(isAddress(address), address).toBe(false);
		}
	});

	it("takes a Mac doing something it doesn't know for one that is awake, as a newer app may say", () => {
		const said = vectors.messages.fromMac.find(({ message }) => message.type === "state");
		const newer = JSON.stringify(said?.message).replace('"awake"', '"dreaming"');

		expect(newer).toContain("dreaming");
		expect(fromMac(JSON.parse(newer))).toEqual(said?.message);
	});

	it("refuses one of a type it knows that is badly formed, never passing it over", () => {
		expect(() => toMac({ type: "removal", order: "not an order" })).toThrow();
		expect(() => fromMac({ type: "state", doing: "awake" })).toThrow();
	});
});
