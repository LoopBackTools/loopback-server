import { expect, inject, it } from "vitest";
import { newDevice, registrationOf } from "../devices/device.ts";
import { newSigner } from "../devices/allowed.ts";
import { Time } from "../devices/lines.ts";
import { FIRST_CALL, Mac } from "../devices/mac.ts";
import { typeBoth } from "../devices/pairing.ts";
import { nextPass } from "../devices/stored.ts";
import { Phone } from "../devices/phone.ts";
import { bearer, overNet } from "./over-net.ts";

const origin = inject("origin");
const { ada, bo } = inject("people");

/** A Mac of the person's, registered, on, and with its door open. */
const macOf = async (token: string) => {
	const net = await overNet(origin, bearer(token));
	const time = new Time();
	const { shelf } = await newSigner();
	const device = await newDevice("mac", "Study Mac");
	const mac = new Mac({ device, service: net.service, time, shelf });
	time.pass(FIRST_CALL);

	expect(await mac.turnOn()).toBe("known");
	await expect.poll(() => mac.storage.read()?.expecting).toBeUndefined();

	const pass = nextPass(mac.storage.read()?.passes) ?? "";
	expect(pass).not.toBe("");

	return { ...net, time, mac, pass };
};

it("pairs a phone with a Mac, and takes it off again", async () => {
	const { mac, time, service, devices } = await macOf(ada.inbox);
	const phone = new Phone(await newDevice("phone", "iPhone"), service, time);

	expect(await phone.reach(mac)).toHaveProperty("why");
	expect(await service.register(await registrationOf(phone.device, service.store))).toEqual({
		done: true,
	});

	const holding = await mac.hold([mac]);
	await typeBoth(holding, await phone.join(holding.window));

	expect(mac.listed.map(({ id }) => id)).toEqual([phone.device.id]);
	expect(await phone.reach(mac)).toHaveProperty("visit");

	await service.remove(phone.device.id);
	await expect.poll(() => mac.listed).toEqual([]);
	await expect.poll(async () => (await devices()).removals[0]?.finished?.out).toBe(1);

	// Its door waits until the service has given back what it holds now, and lets nobody in meanwhile.
	const answers: Array<string> = [];
	await expect
		.poll(async () => {
			const came = await phone.reach(mac);
			answers.push("why" in came ? came.why : "let in");

			return answers.at(-1);
		})
		.toBe("not listed");
	expect(answers).not.toContain("let in");
	mac.stop();
});

it("says where a Mac is by each of the person's own ways, with no tunnel and no phone to tell", async () => {
	const { mac, pass, devices, byMac } = await macOf(bo.inbox);

	for (const [way, address] of [
		["your-address", "https://mac.example.com"],
		["your-account", "https://study-mac.example.net"],
	] as const) {
		// oxlint-disable-next-line no-await-in-loop -- one way after the other
		expect((await byMac(mac.device, pass, "PUT", "/address", { way, address })).status).toBe(204);

		// oxlint-disable-next-line no-await-in-loop -- as above
		expect((await devices()).devices).toMatchObject([{ id: mac.id, mac: { way, address } }]);
	}

	const tunnel = await byMac(mac.device, pass, "POST", "/tunnel");

	expect([tunnel.status, await tunnel.json()]).toEqual([
		409,
		expect.objectContaining({ code: "tunnel.unavailable" }),
	]);

	// Nobody is told, and the Mac isn't troubled with that.
	const waiting = { id: "a".repeat(32) };

	expect((await byMac(mac.device, pass, "POST", "/waiting", waiting)).status).toBe(202);
	expect((await byMac(mac.device, pass, "DELETE", `/waiting/${waiting.id}`)).status).toBe(204);
	mac.stop();
});
