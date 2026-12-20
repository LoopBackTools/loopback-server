import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { API_PATH } from "../../src/contract/index.ts";
import type { Problem } from "../../src/contract/index.ts";
import { createConnect } from "../../src/edge/index.ts";
import { newDevice } from "../devices/device.ts";
import { b64u, randomBytes } from "../devices/keys.ts";
import { signCall } from "../devices/request.ts";
import { moveOn } from "./clock.ts";
import { passFor } from "./passes.ts";
import { fetchIt, listen, macOn, newPerson, ORIGIN, refusal, send, signed } from "./service.ts";
import { LIMITED, REACHED, UNASKED } from "./worker.ts";

const live = (store: string) => `/stores/${store}/live`;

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
	it("is let in once, and the same one again is refused, however often it is signed", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		const how = { upgrade: true, at: Date.now(), nonce: b64u(randomBytes(16)) };
		const request = await signed(mac, live(ada.store), how);
		const again = await signed(mac, live(ada.store), how);
		const line = listen(await fetchIt(request.clone()));

		expect(JSON.parse(await line.next())).toEqual({ type: "seen", waiting: [] });
		expect(await refusal(await fetchIt(request.clone()))).toBe("401 signature.used");
		// Each signature of this kind is another one, over the very same call.
		expect(again.headers.get("Signature")).not.toBe(request.headers.get("Signature"));
		expect(again.headers.get("Signature-Input")).toBe(request.headers.get("Signature-Input"));
		expect(await refusal(await fetchIt(again))).toBe("401 signature.used");
	});

	it("with a kind of key we don't know is told so once its pass is good, and never that it's a bad one", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		const good = await signed(mac, live(ada.store), { upgrade: true });
		const before = REACHED.get(ada.store);

		const newer = (changes: Record<string, string | undefined> = {}) =>
			withHeaders(good, {
				"Signature-Input": good.headers.get("Signature-Input")?.replace("ml-dsa-87", "ml-dsa-99"),
				Signature: "connect=:AAAA:",
				...changes,
			});

		expect(await refusal(await fetchIt(newer()))).toBe("400 keys.unknown");
		expect(
			await refusal(await fetchIt(newer({ "Loopback-Connect-Pass-Token": "A".repeat(43) }))),
		).toBe("401 pass.invalid");
		expect(await refusal(await fetchIt(newer({ "Loopback-Connect-Pass-Token": undefined })))).toBe(
			"401 pass.invalid",
		);
		expect(REACHED.get(ada.store)).toBe(before);
	});

	it("that is badly formed, old, or not the key's never reaches the store", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		const path = live(ada.store);
		const good = await signed(mac, path, { upgrade: true });
		const other = await signed(mac, path, { upgrade: true });
		const before = REACHED.get(ada.store);

		const pass = await passFor(ada.store, mac);

		expect(
			await refusal(
				await send(path, {
					headers: { Upgrade: "websocket", "Loopback-Connect-Pass-Token": pass },
				}),
			),
		).toBe("401 signature.invalid");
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

		const problem: Problem = await late.json();

		expect(problem).toMatchObject({
			code: "signature.clock",
			now: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
		});
		// A client that was refused a WebSocket may be given the headers alone.
		expect([
			late.headers.get("Loopback-Connect-Refusal"),
			late.headers.get("Loopback-Connect-Now"),
		]).toEqual(["signature.clock", problem.now]);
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
			expect(await refusal(await fetchIt(request))).toBe("401 mac.unknown");
		}

		const nonces = (await ada.everything()).find(({ table }) => table === "nonces");

		expect(nonces?.rows).toEqual([]);
	});

	it("that is good but unknown is told apart from one that is bad, on every call, and writes nothing", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		const removed = await ada.add("mac", "Old Mac");
		await ada.remove({ device: removed.id });
		const nobodys = newPerson();
		const before = JSON.stringify(await ada.everything());

		for (const [method, path, body] of [
			["GET", "/live", undefined],
			["GET", "/macs", undefined],
			["PUT", "/address", { way: "your-address", address: "https://a.example.com" }],
			["POST", "/tunnel", undefined],
			["GET", "/tunnel", undefined],
			["DELETE", "/tunnel", undefined],
			["POST", "/tunnel/replace", undefined],
			["POST", "/tunnel/move", undefined],
		] as const) {
			const how = {
				method,
				upgrade: path === "/live",
				...(body !== undefined && { body: JSON.stringify(body) }),
			};

			for (const { store } of [ada, nobodys]) {
				// oxlint-disable-next-line no-await-in-loop -- one after another
				const good = await signed(removed, `/stores/${store}${path}`, how);
				// oxlint-disable-next-line no-await-in-loop -- as above
				expect(await refusal(await fetchIt(good)), `${method} ${path}`).toBe("401 mac.unknown");
			}

			// oxlint-disable-next-line no-await-in-loop -- one after another
			const claimed = await signed(mac, `/stores/${ada.store}${path}`, how);
			// oxlint-disable-next-line no-await-in-loop -- as above
			const other = await signed(removed, `/stores/${ada.store}${path}`, how);
			const bad = withHeaders(claimed, { Signature: other.headers.get("Signature") ?? undefined });
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await refusal(await fetchIt(bad)), `${method} ${path}`).toBe("401 signature.invalid");
		}

		expect(JSON.stringify(await ada.everything())).toBe(before);
		expect(await nobodys.everything()).toEqual([]);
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

	it("to an address in capitals reaches no store, with the Mac's pass or one made for the capitals", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		const shouted = ada.store.toUpperCase();
		const before = REACHED.get(ada.store);

		for (const good of [
			await signed(mac, live(shouted), { upgrade: true }),
			await signed(mac, `/stores/${shouted}/waiting`, {
				method: "POST",
				body: JSON.stringify({ id: "a".repeat(32) }),
			}),
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await refusal(await fetchIt(good)), good.url).toBe("400 request.invalid");
		}

		const own = await signed(mac, live(shouted), {
			upgrade: true,
			pass: await passFor(ada.store, mac),
		});

		expect(await refusal(await fetchIt(own))).toBe("401 pass.invalid");

		expect(REACHED.get(ada.store)).toBe(before);
	});

	it("is refused at once when the Mac has been removed", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		await ada.add("mac", "Work Mac");
		await ada.remove({ device: mac.id });

		expect(await refusal(await macOn(ada, mac).open())).toBe("401 mac.unknown");
	});

	it("is limited by the key that proved itself, before the store", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		LIMITED.add(`live ${mac.id}`);
		const before = REACHED.get(ada.store);
		const response = await macOn(ada, mac).open();

		expect(response.headers.get("Retry-After")).toBe("60");
		expect(await refusal(response)).toBe("429 rate.limited");
		expect(REACHED.get(ada.store)).toBe(before);
	});

	it("is asked to try again, and reaches no store, while the limit can't be asked", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		UNASKED.add(mac.id);
		const before = REACHED.get(ada.store);
		const response = await macOn(ada, mac).open();

		expect(response.headers.get("Retry-After")).toBe("2");
		expect(await refusal(response)).toBe("503 retry_later");
		expect(REACHED.get(ada.store)).toBe(before);
	});

	it("is limited apart from the Mac's other calls, so none of those can keep it from connecting", async () => {
		const ada = newPerson();
		const device = await ada.add("mac", "Study Mac");
		const mac = macOn(ada, device);
		LIMITED.add(`calls ${device.id}`);

		expect(await refusal(await mac.call("GET", "/macs"))).toBe("429 rate.limited");
		expect((await mac.open()).status).toBe(101);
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

/** A GET with a body, as the runtime hands one over that came by a socket. Nobody can make one there, or pass it on. */
const getWithBody = (url: string, headers: Readonly<Record<string, string>>, body: string) =>
	Object.defineProperty(new Request(url, { method: "POST", headers, body }), "method", {
		value: "GET",
	});

describe("a GET that comes with a body", () => {
	it("is refused as any other mistake in a call is, whoever sends it", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");

		const connect = createConnect<Env>({
			store: () => exports.ConnectStore,
			callers: () => () =>
				Effect.succeed({
					person: ada.name,
					may: "everything",
					signIn: "an app",
					expiresAt: Infinity,
				} as const),
		});

		const body = "{}";
		const pass = await passFor(ada.store, mac);
		const call = await signCall(ORIGIN, mac, `/stores/${ada.store}/macs`, { body, pass });

		for (const request of [
			getWithBody(`${ORIGIN}${API_PATH}/devices`, {}, body),
			getWithBody(call.url, call.headers, body),
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const response = await connect.fetch(request, env, createExecutionContext());
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await refusal(response)).toBe("400 request.invalid");
		}
	});
});
