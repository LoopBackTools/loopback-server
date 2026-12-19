import { Effect, Exit } from "effect";
import type { Schema } from "effect";
import { describe, expect, it } from "vitest";
import type { Registration, Statement } from "../../src/contract/index.ts";
import { hex } from "../../src/domain/bytes.ts";
import {
	hasUnknownKeys,
	readStatement,
	registering,
	removedBytes,
	seenBytes,
	targetOf,
} from "../../src/domain/statement.ts";
import { verify } from "../../src/domain/keys.ts";
import { vectors } from "./vectors.ts";

const { statement, signatures, bytes } = vectors.register;
const macStatement: Statement = { ...vectors.pairing.holder.statement, side: "device" };

const read = (value: Statement, side: Statement["side"] = "device") =>
	Effect.runPromise(readStatement(value, side));

const refused = async (value: Statement) =>
	Exit.isFailure(await Effect.runPromiseExit(readStatement(value, "device")));

const isOfUnknownKeys = (sent: Schema.Json | Registration) =>
	hasUnknownKeys(new Uint8Array(new TextEncoder().encode(JSON.stringify(sent))));

describe("a statement", () => {
	it.each([vectors.pairing.holder, vectors.pairing.joiner])(
		"is the same bytes as the shared values, for the $statement.side",
		async ({ statement: shared, bytes: expected }) => {
			expect(hex((await read(shared, shared.side)).bytes)).toBe(expected);
		},
	);

	it("registers a device over its store, signed by each key", async () => {
		const device = await read(statement);
		const over = registering(vectors.store, device);

		expect(hex(over)).toBe(bytes);
		expect(await Effect.runPromise(verify(device.keys.person, signatures.person, over))).toBe(true);
		expect(await Effect.runPromise(verify(device.keys.approval, signatures.approval, over))).toBe(
			true,
		);
		expect(hex(registering(vectors.store.replace(/^./, "0"), device))).not.toBe(bytes);
	});

	it("changes when two of its keys change places", async () => {
		const { person, approval, ...rest } = macStatement.keys;
		const swapped = { ...macStatement, keys: { ...rest, person: approval, approval: person } };

		expect(hex((await read(swapped)).bytes)).not.toBe(hex((await read(macStatement)).bytes));
	});

	it("takes a name as it came, and counts it so", async () => {
		const named = async (name: string) => read({ ...statement, name });

		expect((await named("Zoe\u0301")).name).toBe("Zoe\u0301");
		expect(hex((await named("Zoe\u0301")).bytes)).not.toBe(hex((await named("Zo\u00e9")).bytes));
		expect((await named("e\u0301".repeat(32))).name).toHaveLength(64);
		expect(await refused({ ...statement, name: `${"e\u0301".repeat(32)}a` })).toBe(true);
	});

	it("is refused unless its side, its id, its keys and its name all hold", async () => {
		const { alg, person, approval } = statement.keys;
		const machine = vectors.keys.other.machine.public;
		const named = (name: string): Statement => ({ ...statement, name });

		for (const [what, wrong] of Object.entries<Statement>({
			"for a pairing's side": { ...statement, side: "joiner" },
			"another key's id": { ...statement, id: vectors.keys.phone.approval.id },
			"a Mac with two keys": { ...macStatement, keys: statement.keys, id: statement.id },
			"a phone with three": { ...statement, keys: { alg, person, approval, machine } },
			"a Mac named by its person's key": { ...macStatement, id: vectors.keys.mac.person.id },
			"a phone shown as a Mac": { ...statement, kind: "mac" },
			"one key in two places": { ...statement, keys: { alg, person, approval: person } },
			"no name": named(""),
			"65 characters": named("a".repeat(65)),
			"a line break": named("a\nb"),
			"a control character": named("a\u0085b"),
			"half an emoji": named("\ud83d"),
		})) {
			// oxlint-disable-next-line no-await-in-loop -- each named in turn
			expect(await refused(wrong), what).toBe(true);
		}

		expect(await refused(named("\u{1F600}".repeat(64)))).toBe(false);
	});

	it("with keys of a kind we don't know is seen as one, whatever else it holds", () => {
		const { person, approval } = statement.keys;

		expect(isOfUnknownKeys({ statement: { keys: { alg: "ML-DSA-65", person: "a" } } })).toBe(true);
		expect(
			isOfUnknownKeys({ statement: { ...statement, keys: { alg: "", person, approval } } }),
		).toBe(true);
		expect(isOfUnknownKeys({ statement, signatures })).toBe(false);
		expect(isOfUnknownKeys({ statement: { keys: { person, approval } } })).toBe(false);
		expect(isOfUnknownKeys({ statement: { keys: { alg: 87, person, approval } } })).toBe(false);
		expect(isOfUnknownKeys([])).toBe(false);
		expect(hasUnknownKeys(new Uint8Array(new TextEncoder().encode("{")))).toBe(false);
	});
});

describe("what a Mac signs", () => {
	it("is the same bytes as the shared values, for a removal it carried out", () => {
		for (const said of Object.values(vectors.removed)) {
			const target = targetOf(said);

			if (target === undefined) {
				throw new Error("Each names what was to go.");
			}

			expect(hex(removedBytes(said, target, said.out, said.seen))).toBe(said.bytes);
		}
	});

	it("names its list's number and print in `seen`", async () => {
		const { machine } = (await read(macStatement)).keys;
		const { seen } = vectors.list;

		if (machine === undefined) {
			throw new Error("The Mac has no machine key.");
		}

		expect(await Effect.runPromise(verify(machine, seen.sig, seenBytes(seen)))).toBe(true);
		expect(
			await Effect.runPromise(verify(machine, seen.sig, seenBytes({ ...seen, number: 3 }))),
		).toBe(false);
	});
});
