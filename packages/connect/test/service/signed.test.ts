import { describe, expect, it } from "vitest";
import { newDevice } from "../devices/device.ts";
import { moveOn } from "./clock.ts";
import { fetchIt, listen, macOn, newPerson, refusal, send, signed } from "./service.ts";
import { LIMITED, REACHED } from "./worker.ts";

const live = (store: string) => `/stores/${store}/live`;

/** The order of P-256's group: a signature's `s`, and this less `s`, are both good. */
const N =
	0xff_ff_ff_ff_00_00_00_00_ff_ff_ff_ff_ff_ff_ff_ff_bc_e6_fa_ad_a7_17_9e_84_f3_b9_ca_c2_fc_63_25_51n;

/** The same signature, written the other way ECDSA allows. */
const flipped = (header: string) => {
	const bytes = Uint8Array.from(atob(header.slice(9, -1)), (one) => one.charCodeAt(0));
	const s = N - BigInt(`0x${bytes.slice(32).toHex()}`);

	const other = new Uint8Array([
		...bytes.slice(0, 32),
		...Uint8Array.fromHex(s.toString(16).padStart(64, "0")),
	]);

	return `connect=:${btoa(String.fromCharCode(...other))}:`;
};

const withHeaders = (request: Request, changes: Record<string, string | undefined>) => {
	const headers = new Headers(request.headers);

	for (const [name, value] of Object.entries(changes)) {
		if (value === undefined) {
			headers.delete(name);
		} else {
			headers.set(name, value);
		}
	}

	return new Request(request, { headers });
};

describe("a Mac's call", () => {
	it("is let in once, and the same one again is refused, however its signature is written", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		const request = await signed(mac, live(ada.store), { upgrade: true });
		const signature = request.headers.get("Signature") ?? "";
		const line = listen(await fetchIt(request.clone()));

		expect(JSON.parse(await line.next())).toEqual({ type: "seen" });
		expect(await refusal(await fetchIt(request.clone()))).toBe("401 signature.used");
		expect(
			await refusal(await fetchIt(withHeaders(request, { Signature: flipped(signature) }))),
		).toBe("401 signature.used");
	});

	it("that is badly formed, old, or not the key's never reaches the store", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		const path = live(ada.store);
		const good = await signed(mac, path, { upgrade: true });
		const other = await signed(mac, path, { upgrade: true });
		const before = REACHED.get(ada.store);

		expect(await refusal(await send(path, { headers: { Upgrade: "websocket" } }))).toBe(
			"401 signature.invalid",
		);
		expect(
			await refusal(await fetchIt(withHeaders(good, { "Signature-Input": "connect=()" }))),
		).toBe("401 signature.invalid");
		expect(
			await refusal(
				await fetchIt(
					withHeaders(good, { Signature: other.headers.get("Signature") ?? undefined }),
				),
			),
		).toBe("401 signature.invalid");

		const late = await fetchIt(await signed(mac, path, { upgrade: true, at: Date.now() - 62_000 }));

		expect(await late.json()).toMatchObject({
			code: "signature.clock",
			now: expect.stringMatching(/^\d{4}-/),
		});
		expect(REACHED.get(ada.store)).toBe(before);
	});

	it("is refused for another person's store, by a phone's key, or by a key nobody registered", async () => {
		const ada = newPerson();
		const bo = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		const phone = await ada.add("phone", "Phone");
		await bo.add("mac", "Bo's Mac");
		const stranger = await newDevice("mac", "Nobody's Mac");

		for (const request of [
			await signed(mac, live(bo.store), { upgrade: true }),
			await signed({ ...phone, machine: phone.person }, live(ada.store), { upgrade: true }),
			await signed({ ...mac, machine: mac.approval }, live(ada.store), { upgrade: true }),
			await signed(stranger, live(ada.store), { upgrade: true }),
			await signed(mac, live(newPerson().store), { upgrade: true }),
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await refusal(await fetchIt(request))).toBe("401 signature.invalid");
		}

		const nonces = (await ada.everything()).find(({ table }) => table === "nonces");

		expect(nonces?.rows).toEqual([]);
	});

	it("to an address that isn't one of ours is not found, and wakes nothing", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		const nowhere = "0".repeat(64);

		expect(await refusal(await fetchIt(await signed(mac, live(nowhere), { upgrade: true })))).toBe(
			"404 not_found",
		);
		expect(REACHED.get(nowhere)).toBeUndefined();
	});

	it("is refused at once when the Mac has been removed", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		await ada.add("mac", "Work Mac");
		await ada.remove({ device: mac.id });

		expect(await refusal(await macOn(ada, mac).open())).toBe("401 signature.invalid");
	});

	it("is limited by the key that proved itself, before the store", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		LIMITED.add(mac.id);
		const before = REACHED.get(ada.store);
		const response = await macOn(ada, mac).open();

		expect(response.headers.get("Retry-After")).toBe("60");
		expect(await refusal(response)).toBe("429 rate.limited");
		expect(REACHED.get(ada.store)).toBe(before);
	});

	it("that isn't an upgrade is told to be one", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");

		expect(await refusal(await fetchIt(await signed(mac, live(ada.store))))).toBe(
			"426 live.upgrade_required",
		);
	});

	it("leaves its number behind for 5 minutes and no longer", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");

		const numbers = async () =>
			(await ada.everything()).find(({ table }) => table === "nonces")?.rows.length;

		await macOn(ada, mac).open();
		moveOn(ada.store, 299_000);
		await macOn(ada, mac).open();
		expect(await numbers()).toBe(2);
		moveOn(ada.store, 2000);
		await macOn(ada, mac).open();
		expect(await numbers()).toBe(2);
	});
});
