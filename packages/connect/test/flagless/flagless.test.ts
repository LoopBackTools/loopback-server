import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import type { Problem } from "../../src/contract/index.ts";
import { b64u, fields, fromB64u, randomBytes } from "../devices/keys.ts";
import { fetchIt, newPerson, ORIGIN, refusal } from "../service/service.ts";
import vectors from "../../vectors/connect-v1.json" with { type: "json" };

const { statement, signatures } = vectors.register;
const MACHINE = vectors.keys.mac.machine.public;

/** Nothing here can make a key, so the pass is for the shared values' Mac. */
const passFor = async (store: string) => {
	const raw = Uint8Array.from(atob(env.CONNECT_KEY), (one) => one.charCodeAt(0));
	const hmac = { name: "HMAC", hash: "SHA-256" };
	const key = await crypto.subtle.importKey("raw", raw, hmac, false, ["sign"]);
	const said = fields("loopback-connect/pass/1", store, fromB64u(MACHINE));

	return b64u(new Uint8Array(await crypto.subtle.sign(hmac, key, said)));
};

/** A call of that Mac's, well formed and in time. Its signature isn't good, which nobody can tell here. */
const called = async (store: string, path: string, live = false) =>
	new Request(`${ORIGIN}/connect/v1/stores/${store}${path}`, {
		headers: {
			...(live && { Upgrade: "websocket" }),
			"Loopback-Connect-Pass-Token": await passFor(store),
			"Signature-Input":
				`connect=("@method" "@target-uri");created=${Math.floor(Date.now() / 1000)}` +
				`;nonce="${b64u(randomBytes(16))}";keyid="${MACHINE}";alg="ml-dsa-87";tag="loopback-connect-1"`,
			Signature: `connect=:${btoa("\0".repeat(4627))}:`,
		},
	});

describe("a deployment without the flag that checks a signature", () => {
	it("says so on every call that needs it, and in its log, and never calls a signature a bad one", async () => {
		const ada = newPerson();
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

		const responses = [
			await ada.ask("POST", "/devices", { statement, signatures }),
			await fetchIt(await called(ada.store, "/live", true)),
			await fetchIt(await called(ada.store, "/macs")),
		];

		const logged = JSON.stringify(errors.mock.calls);
		errors.mockRestore();

		for (const response of responses) {
			const told = response.clone();
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await refusal(response)).toBe("500 server.not_configured");
			// oxlint-disable-next-line no-await-in-loop -- as above
			const { message }: Problem = await told.json();
			expect(message).toContain("webcrypto_modern_algorithms");
		}

		expect(logged.match(/connect\.not_configured/g)).toHaveLength(responses.length);
		expect(logged.match(/webcrypto_modern_algorithms/g)).toHaveLength(responses.length);
	});

	it("still lists and removes, which need no signature", async () => {
		const ada = newPerson();

		expect((await ada.ask("GET", "/devices")).status).toBe(200);
		expect(
			(await ada.ask("POST", "/removals", { ask: "a".repeat(32), device: statement.id })).status,
		).toBe(200);
	});
});
