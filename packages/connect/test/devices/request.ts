/** A Mac's signed request, as the contract's section 6 says one is made (RFC 9421). */
import { API_PATH } from "../../src/contract/index.ts";
import { machineOf } from "./device.ts";
import { b64u, fromB64u, randomBytes, sha256 } from "./keys.ts";

const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

export interface Signing {
	readonly method?: string;
	readonly body?: string;
	readonly at?: number;
	readonly nonce?: string;

	/** The Mac's pass. Left out, the call carries none. */
	readonly pass?: string | undefined;
}

/** What a signed request says besides its method and body. */
export interface SignedCall {
	readonly url: string;
	readonly headers: Readonly<Record<string, string>>;
}

/** Signs a call of a Mac's to the service at `origin`, whose address it signs as one over TLS. */
export const signCall = async (
	origin: string,
	device: Parameters<typeof machineOf>[0],
	path: string,
	{ method = "GET", body, at, nonce = b64u(randomBytes(16)), pass }: Signing = {},
): Promise<SignedCall> => {
	const key = machineOf(device);
	const url = `${origin}${API_PATH}${path}`;
	const created = Math.floor((at ?? Date.now()) / 1000);

	const digest =
		body === undefined
			? undefined
			: `sha-256=:${base64(await sha256(new Uint8Array(new TextEncoder().encode(body))))}:`;

	const parameters =
		`("@method" "@target-uri"${digest === undefined ? "" : ' "content-digest"'});created=${created}` +
		`;nonce="${nonce}";keyid="${key.public}";alg="ecdsa-p256-sha256";tag="loopback-connect-1"`;

	const base = [
		`"@method": ${method}`,
		`"@target-uri": ${url.replace(/^http:/, "https:")}`,
		...(digest === undefined ? [] : [`"content-digest": ${digest}`]),
		`"@signature-params": ${parameters}`,
	].join("\n");

	const signature = await key.sign(new Uint8Array(new TextEncoder().encode(base)));

	return {
		url,
		headers: {
			...(pass !== undefined && { "Loopback-Connect-Pass-Token": pass }),
			"Signature-Input": `connect=${parameters}`,
			Signature: `connect=:${base64(fromB64u(signature))}:`,
			...(digest !== undefined && {
				"Content-Digest": digest,
				"Content-Type": "application/json",
			}),
		},
	};
};
