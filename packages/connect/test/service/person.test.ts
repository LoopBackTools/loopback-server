import { describe, expect, it } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import type { Devices, Problem } from "../../src/contract/index.ts";
import { newDevice, registrationOf } from "../devices/device.ts";
import { madeId } from "../devices/between.ts";
import { askedIn } from "../devices/signed.ts";
import { newKey } from "../devices/keys.ts";
import { passFor } from "./passes.ts";
import { answerTo, macOn, newPerson, refusal, send } from "./service.ts";
import { LIMITED, REACHED } from "./worker.ts";

describe("a person's devices", () => {
	it("are none before any is registered, and asking writes nothing", async () => {
		const ada = newPerson();

		expect(await ada.devices()).toEqual({
			store: ada.store,
			devices: [],
			windows: [],
			removals: [],
		});
		expect(await ada.remove({ device: (await newDevice("phone", "Phone")).id })).toEqual({
			orders: [],
			wasRegistered: false,
		});
		expect(
			await runInDurableObject(ada.stub(), (_store, { storage }) =>
				storage.sql.exec("SELECT name FROM sqlite_master").toArray(),
			),
		).toEqual([]);
	});

	it("are registered with a statement and a signature from each key", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		const phone = await ada.add("phone", "Zo\u00e9\u2019s iPhone");
		const { devices } = await ada.devices();

		expect(devices.map(({ id, kind, name }) => ({ id, kind, name }))).toEqual(
			[
				{ id: mac.id, kind: "mac", name: "Study Mac" },
				{ id: phone.id, kind: "phone", name: "Zo\u00e9\u2019s iPhone" },
			].toSorted(
				(a, b) =>
					devices.findIndex(({ id }) => id === a.id) - devices.findIndex(({ id }) => id === b.id),
			),
		);
		expect(devices.find(({ id }) => id === mac.id)).toMatchObject({
			alg: "ML-DSA-87",
			leaving: false,
			mac: { presence: "offline" },
		});
	});

	it("are listed with what kind their keys are and never with a key, to an app and on the web", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		const phone = await ada.add("phone", "Phone");

		for (const web of [false, true]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const said = await (await ada.ask("GET", "/devices", undefined, web)).text();

			expect(said.match(/"alg":"ML-DSA-87"/g)).toHaveLength(2);

			for (const { person, approval, machine } of [mac, phone]) {
				for (const key of [person, approval, machine ?? person]) {
					expect(said).not.toContain(key.public);
				}
			}
		}
	});

	it.each([
		["a letter and its accent apart", "Zoe\u0301", "Zo\u00e9"],
		["letters that macOS composes and this runtime may not", "\u{105D2}\u0307", "\u{105C9}"],
		["the same, composed", "\u{105C9}", "\u{105D2}\u0307"],
	])(
		"keep a name exactly as it came, whoever would write it otherwise: %s",
		async (_what, name, other) => {
			const ada = newPerson();
			const device = await ada.add("mac", name);
			const mac = macOn(ada, device);
			const phone = await ada.add("phone", "Phone");
			await ada.remove({ device: phone.id });
			const line = await mac.connect();
			await line.take();
			const message = await line.take();

			if (message.type !== "removal") {
				throw new Error(`Not a removal: ${message.type}`);
			}

			const out = [{ id: phone.id, name }];
			const seen = await mac.seen(1);
			const signature = await mac.removed(message, out, seen);
			line.say({ type: "removed", ...askedIn(message), out, seen, signature });
			expect(await line.take()).toEqual({ type: "seen" });
			const { devices, removals } = await ada.devices();

			expect(devices[0]?.name).toBe(name);
			expect(await answerTo(ada, removals[0]?.id)).toMatchObject({ out, proof: { signature } });
			// The same device again, under another way to write that name, is another statement.
			expect(await refusal(await ada.register({ ...device, name: other }))).toBe(
				"409 device.exists",
			);
		},
	);

	it("are refused with a signature missing or wrong from any one key, and leave nothing", async () => {
		const ada = newPerson();
		const mac = await newDevice("mac", "Study Mac");
		const good = await registrationOf(mac, ada.store);
		const { machine: _, ...two } = good.signatures;
		const stranger = await newKey();
		const another = await stranger.sign(new Uint8Array(8));

		for (const role of ["person", "approval", "machine"] as const) {
			const wrong = { ...good, signatures: { ...good.signatures, [role]: another } };

			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await refusal(await ada.ask("POST", "/devices", wrong)), role).toBe(
				"401 signature.invalid",
			);
		}

		expect(await refusal(await ada.ask("POST", "/devices", { ...good, signatures: two }))).toBe(
			"401 signature.invalid",
		);
		expect(await ada.everything()).toEqual([]);
	});

	it("are refused when signed for another person's store", async () => {
		const ada = newPerson();
		const bo = newPerson();
		const mac = await newDevice("mac", "Study Mac");

		expect(
			await refusal(await ada.ask("POST", "/devices", await registrationOf(mac, bo.store))),
		).toBe("401 signature.invalid");
	});

	it("are refused with a statement made for a pairing, or the wrong keys for their kind", async () => {
		const ada = newPerson();
		const mac = await newDevice("mac", "Study Mac");
		const phone = await newDevice("phone", "Phone");

		for (const wrong of [
			await registrationOf(mac, ada.store, "holder"),
			await registrationOf(phone, ada.store, "joiner"),
			await registrationOf({ ...mac, machine: undefined }, ada.store),
			await registrationOf({ ...phone, machine: mac.machine }, ada.store),
			await registrationOf({ ...phone, approval: phone.person }, ada.store),
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await refusal(await ada.ask("POST", "/devices", wrong))).toBe("400 request.invalid");
		}
	});

	it("get the same answer when registered again, and are never replaced", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		const again = await ada.register(mac);

		expect(again.status).toBe(200);
		expect(await again.json()).toEqual({
			store: ada.store,
			id: mac.id,
			pass: await passFor(ada.store, mac),
		});
		expect(await refusal(await ada.register({ ...mac, name: "Other Mac" }))).toBe(
			"409 device.exists",
		);
		expect(await refusal(await ada.register({ ...mac, approval: await newKey() }))).toBe(
			"409 device.exists",
		);
		expect((await ada.devices()).devices).toMatchObject([
			{ id: mac.id, name: "Study Mac", alg: "ML-DSA-87" },
		]);
	});

	it("are refused with a key another device holds", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		const phone = await newDevice("phone", "Phone");

		expect(await refusal(await ada.register({ ...phone, approval: mac.approval }))).toBe(
			"409 device.exists",
		);
	});

	it("are at most 10 Macs and 10 others", async () => {
		const ada = newPerson();

		await Promise.all(Array.from({ length: 10 }, async (_, n) => ada.add("mac", `Mac ${n}`)));
		expect(await refusal(await ada.register(await newDevice("mac", "Mac 11")))).toBe(
			"409 devices.full",
		);
		await Promise.all(Array.from({ length: 10 }, async (_, n) => ada.add("phone", `Phone ${n}`)));
		expect(await refusal(await ada.register(await newDevice("phone", "Phone 11")))).toBe(
			"409 devices.full",
		);
	});

	it("are never another person's", async () => {
		const ada = newPerson();
		const bo = newPerson();
		const mac = await ada.add("mac", "Study Mac");

		expect((await bo.devices()).devices).toEqual([]);
		expect(await refusal(await bo.ask("POST", "/windows", { holder: mac.id }))).toBe(
			"404 device.not_found",
		);
	});
});

describe("a sign-in", () => {
	it("on the web lists and removes, and nothing else", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		const phone = await ada.add("phone", "Phone");
		const window = await ada.openWindow(mac);

		expect((await ada.ask("GET", "/devices", undefined, true)).status).toBe(200);
		expect(
			(await ada.ask("POST", "/removals", { ask: madeId(), device: phone.id }, true)).status,
		).toBe(200);

		// The web removes a registered device from every Mac: it never sees a Mac's own list.
		const stranger = { ask: madeId(), device: (await newDevice("phone", "Nobody's")).id };
		const fromOne = { ask: madeId(), mac: mac.id, device: phone.id };

		expect(await refusal(await ada.ask("POST", "/removals", fromOne, true))).toBe(
			"403 auth.not_allowed",
		);

		const nobody = newPerson();
		expect(await refusal(await nobody.ask("POST", "/removals", fromOne, true))).toBe(
			"403 auth.not_allowed",
		);
		expect(await refusal(await nobody.ask("POST", "/removals", fromOne))).toBe(
			"404 device.not_found",
		);

		// One that isn't registered, as on a second press once it has gone, is asked of no Mac.
		const gone = await ada.add("phone", "Gone");

		for (const person of [ada, newPerson()]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const response = await person.ask("POST", "/removals", stranger, true);
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect([response.status, await response.json()]).toEqual([
				200,
				{ orders: [], wasRegistered: false },
			]);
		}

		expect((await ada.devices()).removals.map(({ device }) => device)).toEqual([phone.id]);
		expect((await ada.remove({ ...stranger, ask: madeId() })).orders).toHaveLength(1);
		expect((await ada.ask("POST", "/removals", fromOne)).status).toBe(200);
		expect((await ada.remove({ device: gone.id })).orders).toHaveLength(1);

		const more = await newDevice("phone", "Another");

		for (const response of [
			await ada.ask("POST", "/devices", await registrationOf(more, ada.store), true),
			await ada.ask("POST", "/windows", { holder: mac.id }, true),
			await send(`/windows/${window.id}/live`, {
				headers: { Authorization: `Bearer ${ada.name}.web`, Upgrade: "websocket" },
			}),
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await refusal(response)).toBe("403 auth.not_allowed");
		}
	});

	it("is kept with each device it registers, and the newest one with a device registered again", async () => {
		const ada = newPerson();

		const [mac, phone, old] = await Promise.all([
			newDevice("mac", "Study Mac"),
			newDevice("phone", "Phone"),
			newDevice("phone", "Old phone"),
		]);

		const signIns = async () =>
			Object.fromEntries((await ada.devices()).devices.map(({ id, signIn }) => [id, signIn]));

		await ada.register(mac, "s1");
		await ada.register(phone, "s1");
		await ada.register(old);

		expect(await signIns()).toEqual({
			[mac.id]: "s1",
			[phone.id]: "s1",
			[old.id]: `${ada.name}-app`,
		});
		await ada.register(phone, "s2");
		await ada.register(old, "s3");

		expect(await signIns()).toEqual({ [mac.id]: "s1", [phone.id]: "s2", [old.id]: "s3" });

		// The web offers to remove what a sign-in added, so it is told too.
		const onTheWeb: Devices = await (await ada.ask("GET", "/devices", undefined, true)).json();
		expect(onTheWeb.devices.find(({ id }) => id === mac.id)?.signIn).toBe("s1");
		expect(JSON.stringify(await (await macOn(ada, mac).call("GET", "/macs")).json())).not.toContain(
			"s1",
		);
	});

	it("is needed, and every answer names the contract's revision", async () => {
		const response = await send("/devices");

		expect(response.headers.get("Loopback-Connect-Revision")).toBe("1");
		expect(await refusal(response)).toBe("401 auth.unauthorized");
	});

	it("gets answers nobody keeps a copy of, a tunnel's key among them", async () => {
		const ada = newPerson();
		const mac = macOn(ada, await ada.add("mac", "Study Mac"));
		await mac.call("POST", "/tunnel");

		for (const response of [
			await ada.ask("GET", "/devices"),
			await mac.call("GET", "/tunnel"),
			await mac.call("DELETE", "/tunnel"),
			await send("/devices"),
			await send("/nowhere"),
		]) {
			expect([
				response.headers.get("Cache-Control"),
				response.headers.get("X-Content-Type-Options"),
				response.headers.get("Referrer-Policy"),
			]).toEqual(["no-store", "nosniff", "no-referrer"]);
		}
	});

	it("is limited by their sign-in, before their store, so a stolen phone's can't use up the web's", async () => {
		const ada = newPerson();
		const phone = await ada.add("phone", "Lost phone");
		LIMITED.add("calls s8");
		const before = REACHED.get(ada.store);

		const asked = async (signIn: string, init: RequestInit = {}) =>
			send("/devices", { ...init, headers: { Authorization: `Bearer ${ada.name}.${signIn}` } });

		const refused = await asked("s8");
		expect(refused.headers.get("Retry-After")).toBe("60");
		expect(await refusal(refused)).toBe("429 rate.limited");

		const window = await send(`/windows/${"a".repeat(32)}/live`, {
			headers: { Authorization: `Bearer ${ada.name}.s8`, Upgrade: "websocket" },
		});

		expect(await refusal(window)).toBe("429 rate.limited");
		expect(REACHED.get(ada.store)).toBe(before);

		expect((await asked("s9")).status).toBe(200);
		expect(
			(await ada.ask("POST", "/removals", { ask: madeId(), device: phone.id }, "web")).status,
		).toBe(200);
	});

	it("is counted for each sign-in on the web too, so a thief's browser can't use up the person's", async () => {
		const ada = newPerson();
		const phone = await ada.add("phone", "Stolen phone");
		LIMITED.add("calls w1").add("removals w1");

		expect(await refusal(await ada.ask("GET", "/devices", undefined, "w1"))).toBe(
			"429 rate.limited",
		);
		expect((await ada.ask("GET", "/devices", undefined, "w2")).status).toBe(200);
		expect(
			(await ada.ask("POST", "/removals", { ask: madeId(), device: phone.id }, "w2")).status,
		).toBe(200);
	});

	it("has a count of its own for removals, which nothing else it asks can use up", async () => {
		const ada = newPerson();
		const phone = await ada.add("phone", "Lost phone");
		LIMITED.add("calls s6").add("removals s7");

		expect(await refusal(await ada.ask("GET", "/devices", undefined, "s6"))).toBe(
			"429 rate.limited",
		);
		expect(
			(await ada.ask("POST", "/removals", { ask: madeId(), device: phone.id }, "s6")).status,
		).toBe(200);

		const before = REACHED.get(ada.store);
		expect(
			await refusal(await ada.ask("POST", "/removals", { ask: madeId(), device: phone.id }, "s7")),
		).toBe("429 rate.limited");
		expect(REACHED.get(ada.store)).toBe(before);
		expect((await ada.ask("GET", "/devices", undefined, "s7")).status).toBe(200);
	});

	it("is asked to try again while their sign-in can't be checked", async () => {
		const response = await send("/devices", {
			headers: { Authorization: "Bearer unreachable" },
		});

		expect(response.headers.get("Retry-After")).toBe("2");
		expect(await refusal(response)).toBe("503 retry_later");
	});

	it("can't register a device of a kind this release doesn't know, though a reader takes one", async () => {
		const ada = newPerson();

		const { statement, signatures } = await registrationOf(
			await newDevice("phone", "Phone"),
			ada.store,
		);

		const watch = {
			statement: { ...statement, keys: { ...statement.keys }, kind: "watch" },
			signatures: { ...signatures },
		};

		expect(await refusal(await ada.ask("POST", "/devices", watch))).toBe("400 request.invalid");

		const mac = await ada.add("mac", "Study Mac");
		const address = { way: "by-balloon", address: "https://mac.example.com" };
		expect(await refusal(await macOn(ada, mac).call("PUT", "/address", address))).toBe(
			"400 request.invalid",
		);
	});

	it("is told that a device's keys are of a kind this server doesn't know, whatever their length", async () => {
		const ada = newPerson();
		const device = await newDevice("mac", "Newer Mac");
		const { statement, signatures } = await registrationOf(device, ada.store);

		const withKeys = (keys: Record<string, string | number>) =>
			ada.ask("POST", "/devices", {
				statement: { ...statement, keys: { ...statement.keys, ...keys } },
				signatures: { ...signatures },
			});

		const newer = await withKeys({ alg: "ML-DSA-99" });
		const told = newer.clone();

		expect(await refusal(newer)).toBe("400 keys.unknown");
		expect((await told.json<Problem>()).message).toContain("may need an update");
		expect(await refusal(await withKeys({ alg: "ML-DSA-99", person: "AAAA" }))).toBe(
			"400 keys.unknown",
		);

		// Only a kind that was named is one we don't know. Anything else is a mistake in the call.
		expect(await refusal(await withKeys({ alg: 87 }))).toBe("400 request.invalid");
		expect(await refusal(await withKeys({ person: "AAAA" }))).toBe("400 request.invalid");
		expect((await ada.devices()).devices).toEqual([]);
	});

	it("can't send a body over 64 KB, or one that isn't the contract's", async () => {
		const ada = newPerson();

		const padded = async (length: number) => {
			const response = await ada.ask("POST", "/windows", { holder: "a".repeat(length) });
			const { message }: Problem = await response.clone().json();

			return [await refusal(response), message.includes("too large")];
		};

		expect(await padded(65_000)).toEqual(["400 request.invalid", false]);
		expect(await padded(65_536)).toEqual(["400 request.invalid", true]);
		expect(await refusal(await ada.ask("POST", "/windows", { holder: "me" }))).toBe(
			"400 request.invalid",
		);
	});
});

describe("any other address", () => {
	it("is not found", async () => {
		expect(await refusal(await send("/nothing"))).toBe("404 not_found");
	});
});
