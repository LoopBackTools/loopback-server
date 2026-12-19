// Passes as the contract has a deployment make them, written apart from the package's own code. No device
// here uses these: a Mac has only what the service gave it.
import { env } from "cloudflare:workers";
import { machineOf } from "../devices/device.ts";
import type { Device } from "../devices/device.ts";
import { b64u, fields, randomBytes } from "../devices/keys.ts";

/** A key as a deployment's secret writes it. */
export const newPassKey = () => btoa(String.fromCharCode(...randomBytes(32)));

/** The pass of a Mac in the store at `store`, by the tests' own key or another. */
export const passFor = async (
	store: string,
	device: Pick<Device, "machine">,
	key: string = env.CONNECT_KEY,
): Promise<string> => {
	const { bytes } = machineOf(device);
	const raw = Uint8Array.from(atob(key), (one) => one.charCodeAt(0));
	const hmac = { name: "HMAC", hash: "SHA-256" };
	const made = await crypto.subtle.importKey("raw", raw, hmac, false, ["sign"]);

	return b64u(
		new Uint8Array(
			await crypto.subtle.sign(hmac, made, fields("loopback-connect/pass/1", store, bytes)),
		),
	);
};
