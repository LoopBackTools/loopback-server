import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { PASS_HEADER } from "../../src/contract/index.ts";
import { base64url, fromBase64url } from "../../src/domain/bytes.ts";
import { passOf, readPass } from "../../src/domain/pass.ts";
import type { PassKeys } from "../../src/domain/pass.ts";
import { passKeysOf } from "../../src/edge/passes.ts";
import { vectors } from "./vectors.ts";

const { pass: shared, keys, store } = vectors;

const bytesOf = (text: string) => fromBase64url(text) ?? new Uint8Array();

const key = bytesOf(shared.key);
const another = new Uint8Array(32).fill(7);
const mac = { store: shared.store, machine: bytesOf(shared.machine) };

const shown = async (passKeys: PassKeys, text: string, of = mac) =>
	Effect.runPromise(readPass(passKeys, of, text));

describe("a pass", () => {
	it("is made as every side's shared values have it", async () => {
		expect(shared.header).toBe(PASS_HEADER);
		expect([shared.store, shared.machine]).toEqual([store, keys.mac.machine.public]);
		expect(await Effect.runPromise(passOf([key], mac))).toBe(shared.pass);
		expect(await Effect.runPromise(passOf([key, another], mac))).toBe(shared.pass);
		expect(await Effect.runPromise(passOf([another, key], mac))).not.toBe(shared.pass);
	});

	it("is taken by either key, and said to be older by the one that makes none", async () => {
		expect(await shown([key], shared.pass)).toBe("newest");
		expect(await shown([key, another], shared.pass)).toBe("newest");
		expect(await shown([another, key], shared.pass)).toBe("older");
		expect(await shown([another], shared.pass)).toBe("nothing");
	});

	it("shows nothing for another store or machine key, or written any other way", async () => {
		const bytes = bytesOf(shared.pass);

		expect(await shown([key], shared.pass, { ...mac, store: "0".repeat(64) })).toBe("nothing");
		expect(
			await shown([key], shared.pass, { ...mac, machine: bytesOf(keys.other.machine.public) }),
		).toBe("nothing");

		for (const text of [
			"",
			"not a pass",
			`${shared.pass}=`,
			shared.pass.slice(0, -1),
			base64url(bytes.slice(0, 31)),
			base64url(new Uint8Array([...bytes, 0])),
			bytes.toBase64(),
			bytes.toHex(),
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await shown([key], text), text).toBe("nothing");
		}
	});
});

describe("the deployment's secret", () => {
	const one = key.toBase64();
	const two = another.toBase64();

	it("is a key, or the one that makes passes and the other, in that order", () => {
		expect(passKeysOf({ CONNECT_KEY: one })).toEqual([key]);
		expect(passKeysOf({ CONNECT_KEY: `${one},${two}` })).toEqual([key, another]);
		expect(passKeysOf({ CONNECT_KEY: `${two},${one}` })).toEqual([another, key]);
	});

	it("is none where any of it can't be read", () => {
		for (const CONNECT_KEY of [
			undefined,
			7,
			"",
			",",
			`${one},`,
			`,${one}`,
			`${one},${two},${one}`,
		]) {
			expect(passKeysOf({ CONNECT_KEY }), String(CONNECT_KEY)).toBeUndefined();
		}

		expect(passKeysOf({})).toBeUndefined();
	});
});
