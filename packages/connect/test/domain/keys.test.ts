import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";
import { publicKey, verify } from "../../src/domain/keys.ts";
import { unhex } from "../../src/domain/bytes.ts";
import { vectors } from "./vectors.ts";

const { mac, phone, other } = vectors.keys;
const every = [mac, phone, other].flatMap((device) => Object.values(device));

const read = (text: string) => Effect.runPromise(publicKey(text));

const refused = async (text: string) =>
	Exit.isFailure(await Effect.runPromiseExit(publicKey(text)));

/** Bytes in the one form a key or a signature is written in. */
const written = (value: Uint8Array) => value.toBase64({ alphabet: "base64url", omitPadding: true });

describe("a public key", () => {
	it.each(every)("has its RFC 7638 thumbprint as its id: $phrase", async ({ public: text, id }) => {
		expect((await read(text)).id).toBe(id);
	});

	it("is refused in any other form", async () => {
		const text = mac.machine.public;
		const bytes = Uint8Array.fromBase64(text, { alphabet: "base64url" });

		const offCurve = bytes.slice();
		offCurve[64] = (offCurve[64] ?? 0) ^ 1;
		const compressed = bytes.slice();
		compressed[0] = 2;

		for (const [what, wrong] of Object.entries({
			"a point off the curve": written(offCurve),
			"64 bytes": written(bytes.slice(0, 64)),
			"66 bytes": written(new Uint8Array([...bytes, 0])),
			"a compressed point's first byte": written(compressed),
			"with padding": `${text}=`,
			"in base64": bytes.toBase64(),
			"with bits left over": `${text.slice(0, -1)}B`,
			empty: "",
		})) {
			// oxlint-disable-next-line no-await-in-loop -- each named in turn
			expect(await refused(wrong), what).toBe(true);
		}
	});

	it("checks a signature over exactly its own bytes", async () => {
		const key = await read(mac.machine.public);
		const bytes = unhex(vectors.removed.bytes);
		const { signature } = vectors.removed;

		const check = (by: typeof key, over: Uint8Array<ArrayBuffer>, sig: string) =>
			Effect.runPromise(verify(by, sig, over));

		expect(await check(key, bytes, signature)).toBe(true);
		expect(await check(key, bytes.slice(1), signature)).toBe(false);
		expect(await check(await read(other.machine.public), bytes, signature)).toBe(false);
		expect(await check(key, bytes, `${signature}=`)).toBe(false);
		expect(await check(key, bytes, "")).toBe(false);
	});
});
