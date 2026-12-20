import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { Cause, Clock, Effect, Exit, Fiber } from "effect";
import { describe, expect, it } from "vitest";
import { readBody } from "../../src/domain/body.ts";
import { prove, readClaimed, readSigned } from "../../src/domain/signature.ts";
import { BODY_MAX } from "../../src/domain/limits.ts";
import { clockOf } from "../service/clock.ts";
import { vectors } from "./vectors.ts";

const { method, url, body, headers } = vectors.request;
const NOW = 1_797_674_400_000;

interface Parts {
	readonly method: string;
	readonly url: string;
	readonly body: string | undefined;
	readonly headers: Readonly<Record<string, string>>;
}

const shared: Parts = { method, url, body, headers };

const requestOf = ({ body: sent, ...parts }: Parts) =>
	new Request(parts.url, {
		method: parts.method,
		headers: parts.headers,
		...(sent === undefined ? undefined : { body: sent }),
	});

/** Reads a request's signature whole: what it claims, and then whether that holds. */
const reading = (request: Request, now: () => number = () => NOW) =>
	readClaimed(request).pipe(
		Effect.flatMap((claimed) => prove(request, claimed)),
		Effect.flatMap((proven) => readSigned(request, proven)),
		Effect.provideService(Clock.Clock, clockOf(now)),
	);

/** What reading a request came to: `ok`, or the tag of its refusal. */
const readIt = async (request: Request, now?: () => number): Promise<string> => {
	const exit = await Effect.runPromiseExit(reading(request, now));

	if (Exit.isSuccess(exit)) {
		return "ok";
	}

	const failed = exit.cause.reasons.find(Cause.isFailReason);

	return failed === undefined ? "died" : failed.error._tag;
};

const read = async (parts: Parts, now = NOW) => readIt(requestOf(parts), () => now);

const input = headers["Signature-Input"] ?? "";
const signature = headers["Signature"] ?? "";

/** The shared request with one header written another way. */
const withHeader = (name: string, value: string): Parts => ({
	...shared,
	headers: { ...headers, [name]: value },
});

const { [`Content-Digest`]: _digest, ...noDigest } = headers;

/** A request signed here, over whatever parts and parameters it is given, however wrong. */
const signedHere = (covered: string, over: Parts, tag = "loopback-connect-1"): Parts => {
	const { privateKey, publicKey } = generateKeyPairSync("ml-dsa-87");
	const keyid = publicKey.export({ format: "raw-public" }).toString("base64url");

	const digest = `sha-256=:${createHash("sha256")
		.update(over.body ?? "")
		.digest("base64")}:`;

	const parameters =
		`(${covered});created=${NOW / 1000};nonce="${Buffer.alloc(16, 7).toString("base64url")}"` +
		`;keyid="${keyid}";alg="ml-dsa-87";tag="${tag}"`;

	const values = new Map([
		[`"@method"`, over.method],
		[`"@target-uri"`, over.url],
		[`"content-digest"`, digest],
	]);

	const base = [
		...covered.split(" ").map((name) => `${name}: ${values.get(name) ?? ""}`),
		`"@signature-params": ${parameters}`,
	].join("\n");

	const made = sign(null, Buffer.from(base), privateKey);

	return {
		...over,
		headers: {
			"Content-Digest": digest,
			"Signature-Input": `connect=${parameters}`,
			Signature: `connect=:${made.toString("base64")}:`,
		},
	};
};

/** A request as it comes from a proxy in front that ended its TLS. */
const behind = (from: Parts): Parts => ({ ...from, url: from.url.replace("https:", "http:") });

const ALL = '"@method" "@target-uri" "content-digest"';
const NO_BODY = '"@method" "@target-uri"';

describe("a Mac's signed request", () => {
	it("passes as the shared values have it, and says who signed it", async () => {
		const signed = await Effect.runPromise(reading(requestOf(shared)));

		expect(signed.key.id).toBe(vectors.keys.mac.machine.id);
		expect(new TextDecoder().decode(signed.body)).toBe(body);
		expect(signed.created).toBe(NOW);
	});

	it("passes where a proxy in front ended TLS, and is never of an address without it", async () => {
		expect(await read(behind(shared))).toBe("ok");
		const ported = { ...shared, url: "https://mac.example:8443/connect/v1/x" };
		expect(await read(behind(signedHere(ALL, ported)))).toBe("ok");
		expect(await read(signedHere(ALL, behind(shared)))).toBe("SignatureInvalid");
	});

	it("passes without a body, when no digest is named", async () => {
		const bare = { ...shared, method: "GET", body: undefined };

		expect(await read(signedHere(NO_BODY, bare))).toBe("ok");
		expect(await read(signedHere(ALL, bare))).toBe("SignatureInvalid");
		// One with a body that its signature says nothing of.
		const named = signedHere(NO_BODY, { ...shared, body: undefined });
		expect(await read({ ...named, body: "{}" })).toBe("SignatureInvalid");
	});

	it.each<[string, Parts]>([
		["method", { ...shared, method: "POST" }],
		["address", { ...shared, url: url.replace("/address", "/tunnel") }],
		["host", { ...shared, url: url.replace("app.", "other.") }],
		["body", { ...shared, body: `${body} ` }],
		["time", withHeader("Signature-Input", input.replace("1797674400", "1797674401"))],
		["nonce", withHeader("Signature-Input", input.replace(/nonce="./, 'nonce="_'))],
		[
			"key id",
			withHeader(
				"Signature-Input",
				input.replace(vectors.keys.mac.machine.public, vectors.keys.other.machine.public),
			),
		],
	])("is refused with a changed %s", async (_what, parts) => {
		expect(await read(parts)).toBe("SignatureInvalid");
	});

	it("is refused over 60 seconds old or early, and told our time", async () => {
		expect(await read(shared, NOW + 60_000)).toBe("ok");
		expect(await read(shared, NOW - 60_000)).toBe("ok");
		expect(await read(shared, NOW + 61_000)).toBe("SignatureClock");
		expect(await read(shared, NOW - 61_000)).toBe("SignatureClock");

		const refusal = await Effect.runPromise(
			Effect.flip(reading(requestOf(shared), () => NOW + 61_000)),
		);

		expect(refusal).toMatchObject({ now: NOW + 61_000 });
	});

	it("is refused with a body its signature leaves out", async () => {
		expect(await read(signedHere(NO_BODY, shared))).toBe("SignatureInvalid");
		expect(await read({ ...shared, headers: noDigest })).toBe("SignatureInvalid");
	});

	it("has none of its body read where it was signed over a minute ago, and is read where it wasn't", async () => {
		const [old, good] = [requestOf(shared), requestOf(shared)];

		expect(await readIt(old, () => NOW + 61_000)).toBe("SignatureClock");
		expect(old.bodyUsed).toBe(false);
		expect(await readIt(good)).toBe("ok");
		expect(good.bodyUsed).toBe(true);
	});

	it("is refused for another purpose, with any other part, or with another order", async () => {
		expect(await read(signedHere(ALL, shared))).toBe("ok");
		expect(await read(signedHere(ALL, shared, "loopback-connect-2"))).toBe("SignatureInvalid");
		expect(await read(signedHere('"@method" "content-digest"', shared))).toBe("SignatureInvalid");
		expect(await read(signedHere(`${ALL} "@query"`, shared))).toBe("SignatureInvalid");
		expect(await read(signedHere('"@target-uri" "@method" "content-digest"', shared))).toBe(
			"SignatureInvalid",
		);
	});

	it.each<[string, Parts]>([
		["no signature", { ...shared, headers: {} }],
		["two signatures", withHeader("Signature", `${signature}, other=${signature.slice(8)}`)],
		["two inputs", withHeader("Signature-Input", `${input}, ${input.replace("connect", "other")}`)],
		["another label", withHeader("Signature", signature.replace("connect", "sig1"))],
		["a signature in base64url", withHeader("Signature", signature.replace("=:", ":"))],
		["a short signature", withHeader("Signature", "connect=:AAAA:")],
		["a parameter more", withHeader("Signature-Input", `${input};expires=1797674500`)],
	])("is refused with %s", async (_what, parts) => {
		expect(await read(parts)).toBe("SignatureInvalid");
	});

	it("of a kind we don't know is told apart from a bad one, whatever its key's length", async () => {
		const another = (alg: string) =>
			withHeader("Signature-Input", input.replace('alg="ml-dsa-87"', `alg="${alg}"`));

		const short = input.replace(vectors.keys.mac.machine.public, "AAAA");

		expect(await read(another("ml-dsa-65"))).toBe("SignatureUnknown");
		expect(await read(another("ecdsa-p256-sha256"))).toBe("SignatureUnknown");
		expect(
			await read({
				...shared,
				headers: {
					...headers,
					"Signature-Input": short.replace("ml-dsa-87", "ml-dsa-99"),
					Signature: "connect=:AAAA:",
				},
			}),
		).toBe("SignatureUnknown");
		expect(await read(withHeader("Signature-Input", short))).toBe("SignatureInvalid");
		expect(await read(another(""))).toBe("SignatureInvalid");
		expect(await read(another("ML-DSA-87"))).toBe("SignatureUnknown");
	});

	it("is refused where its body took so long that it was signed too long ago", async () => {
		let now = NOW + 59_000;

		const slow = (takes: number) => {
			now = NOW + 59_000;

			const sent = new ReadableStream<Uint8Array>(
				{
					pull: (controller) => {
						now += takes;
						controller.enqueue(new TextEncoder().encode(body));
						controller.close();
					},
				},
				{ highWaterMark: 0 },
			);

			return new Request(url, { method, headers, body: sent, duplex: "half" });
		};

		expect(await readIt(slow(1000), () => now)).toBe("ok");
		expect(await readIt(slow(1001), () => now)).toBe("SignatureClock");
	});

	it("is refused with a body over the limit, however it is sent", async () => {
		const most = { ...shared, body: "a".repeat(BODY_MAX) };

		expect(await read(signedHere(ALL, most))).toBe("ok");
		expect(await read(signedHere(ALL, { ...most, body: `${most.body}a` }))).toBe("BodyTooLarge");
	});
});

/** A request whose body comes in `pieces`, and ends after them unless it is `open`. */
const sending = (pieces: Iterable<Uint8Array>, open = false) => {
	const from = pieces[Symbol.iterator]();

	const sent = new ReadableStream<Uint8Array>({
		pull: (controller) => {
			const next = from.next();

			if (!(next.done ?? false)) {
				controller.enqueue(next.value);
			} else if (!open) {
				controller.close();
			}
		},
	});

	// What Node asks of a body that is sent while the answer may already come.
	return new Request(url, { method: "POST", body: sent, duplex: "half" });
};

describe("a request's body", () => {
	it("is whole, however small the pieces it comes in", async () => {
		const sent = Uint8Array.from({ length: BODY_MAX }, (_, at) => at % 251);
		const pieces = Array.from(sent, (byte) => Uint8Array.of(byte));
		const uneven = [sent.slice(0, 1), sent.slice(1, 40_000), sent.slice(40_000)];

		expect(await Effect.runPromise(readBody(sending(pieces)))).toEqual(sent);
		expect(await Effect.runPromise(readBody(sending(uneven)))).toEqual(sent);
		expect(await Effect.runPromise(readBody(sending([])))).toEqual(new Uint8Array());
	});

	it("takes memory for what has come, and not for the most it may be", async () => {
		const OPEN = 200;
		const before = process.memoryUsage().arrayBuffers;

		const reads = Array.from({ length: OPEN }, () =>
			Effect.runFork(readBody(sending([new Uint8Array(10)], true))),
		);

		await setImmediate();
		const taken = process.memoryUsage().arrayBuffers - before;
		await Promise.all(reads.map(async (one) => Effect.runPromise(Fiber.interrupt(one))));

		expect(taken).toBeLessThan(OPEN * 1024);
	});
});
