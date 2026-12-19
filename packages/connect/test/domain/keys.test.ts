import { Effect, Exit } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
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

		for (const [what, wrong] of Object.entries({
			"2,591 bytes": written(bytes.slice(0, 2591)),
			"2,593 bytes": written(new Uint8Array([...bytes, 0])),
			"another kind's, of 1,952": written(bytes.slice(0, 1952)),
			"a P-256 key": written(bytes.slice(0, 65)),
			"with padding": `${text}=`,
			"in base64": bytes.toBase64(),
			empty: "",
		})) {
			// oxlint-disable-next-line no-await-in-loop -- each named in turn
			expect(await refused(wrong), what).toBe(true);
		}
	});

	it("checks a signature over exactly its own bytes", async () => {
		const key = await read(mac.machine.public);
		const bytes = unhex(vectors.removed.device.bytes);
		const { signature } = vectors.removed.device;

		const check = (by: typeof key, over: Uint8Array<ArrayBuffer>, sig: string) =>
			Effect.runPromise(verify(by, sig, over));

		expect(await check(key, bytes, signature)).toBe(true);
		expect(await check(key, bytes.slice(1), signature)).toBe(false);
		expect(await check(await read(other.machine.public), bytes, signature)).toBe(false);
		expect(await check(key, bytes, `${signature}=`)).toBe(false);
		expect(await check(key, bytes, signature.slice(0, -2))).toBe(false);
		expect(await check(key, bytes, "")).toBe(false);
	});

	it("checks the test vector of the specification that names this kind, which isn't ours", async () => {
		const { theirs } = vectors;
		const key = await read(theirs.public);

		const check = (text: string) =>
			Effect.runPromise(
				verify(key, theirs.signature, new Uint8Array(new TextEncoder().encode(text))),
			);

		expect(await check(theirs.base)).toBe(true);
		expect(await check(`${theirs.base}\n`)).toBe(false);
		expect(await check(theirs.base.replace("ml-dsa-87", "ml-dsa-65"))).toBe(false);
	});
});

/** A runtime that can't do this kind, as Workers is without its flag. */
const unable = () =>
	vi
		.spyOn(crypto.subtle, "importKey")
		.mockRejectedValue(new DOMException("It requires a flag.", "NotSupportedError"));

const failed = async (text: string) => (await Effect.runPromise(Effect.flip(publicKey(text))))._tag;

describe("where this kind can't be checked", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("says so of a key that is one, and of no other", async () => {
		unable();

		expect(await failed(mac.machine.public)).toBe("CannotCheck");
		expect(await failed("")).toBe("KeyInvalid");
	});
});
