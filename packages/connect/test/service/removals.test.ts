import { evictDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { RemovalMessage, Seen, ToMac } from "../../src/contract/index.ts";
import { newDevice } from "../devices/device.ts";
import type { Device } from "../devices/device.ts";
import { newKey } from "../devices/keys.ts";
import { moveOn } from "./clock.ts";
import { macOn, newPerson, refusal, until } from "./service.ts";

type Mac = ReturnType<typeof macOn>;

/** Ada, with a Mac and a phone. */
const household = async () => {
	const ada = newPerson();
	const device = await ada.add("mac", "Study Mac");
	const phone = await ada.add("phone", "Phone");

	return { ada, device, phone, mac: macOn(ada, device) };
};

const removalIn = (message: ToMac): RemovalMessage => {
	if (message.type !== "removal") {
		throw new Error(`Not a removal: ${message.type}`);
	}

	return message;
};

/** What a Mac answers a removal with. */
const removedFor = async (
	mac: Mac,
	order: string,
	out: ReadonlyArray<Device>,
	seen: Seen,
	held?: Seen,
) => {
	const gone = out.map(({ id, name }) => ({ id, name }));

	return {
		type: "removed",
		order,
		out: gone,
		seen,
		...(held !== undefined && { held: held.print }),
		signature: await mac.removed(order, gone, seen),
	};
};

describe("removing a device", () => {
	it("makes an order for every Mac, sent each time it connects until it answers", async () => {
		const { ada, device, phone, mac } = await household();
		const work = await ada.add("mac", "Work Mac");
		const { orders } = await ada.remove({ device: phone.id });

		expect(orders.map((order) => order.mac).toSorted()).toEqual([device.id, work.id].toSorted());

		const mine = orders.find((order) => order.mac === device.id)?.id;
		const expected = { type: "removal", order: mine, device: phone.id };
		const first = await mac.connect();
		await first.take();
		expect(await first.take()).toEqual(expected);
		first.socket.close();

		const second = await mac.connect();
		await second.take();
		expect(await second.take()).toEqual(expected);
	});

	it("pressed twice makes one order, sent to a Mac that is connected", async () => {
		const { ada, phone, mac } = await household();
		const line = await mac.connect();
		await line.take();
		const once = await ada.remove({ device: phone.id });
		const twice = await ada.remove({ device: phone.id });

		expect(twice).toEqual(once);
		expect(removalIn(await line.take()).order).toBe(once.orders[0]?.id);
		expect((await ada.devices()).removals).toHaveLength(1);
	});

	it("is finished by the Mac's signed answer, which the list shows, and the device goes", async () => {
		const { ada, phone, mac } = await household();
		const other = await newDevice("mac", "A Mac the phone approved");
		const { orders } = await ada.remove({ device: phone.id });

		expect((await ada.devices()).devices.find(({ id }) => id === phone.id)?.leaving).toBe(true);

		const line = await mac.connect();
		await line.take();
		const { order } = removalIn(await line.take());
		const seen = await mac.seen(2);
		const answer = await removedFor(mac, order, [phone, other], seen);
		line.say(answer);
		expect(await line.take()).toEqual({ type: "seen" });

		const { devices, removals } = await ada.devices();

		expect(devices.map(({ id }) => id)).not.toContain(phone.id);
		expect(removals).toMatchObject([
			{
				id: orders[0]?.id,
				device: phone.id,
				answer: { out: answer.out, seen, signature: answer.signature },
			},
		]);
	});

	it("isn't finished by a signature that isn't that Mac's, over all of it", async () => {
		const { ada, phone, mac } = await household();
		const [order] = (await ada.remove({ device: phone.id })).orders;
		const seen = await mac.seen(2);
		const good = await removedFor(mac, order?.id ?? "", [phone], seen);
		const stranger = await newKey();

		for (const wrong of [
			{ ...good, out: [] },
			{ ...good, order: "0".repeat(32) },
			{ ...good, seen: await mac.seen(3) },
			{ ...good, signature: await mac.removed(good.order, good.out, seen, stranger) },
			{ ...good, seen: await mac.seen(2, seen.print, stranger) },
		]) {
			// oxlint-disable-next-line no-await-in-loop -- each on a connection of its own
			const line = await mac.connect();
			line.say(wrong);
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await line.closed).toBe(4005);
		}

		expect((await ada.devices()).removals[0]?.answer).toBeUndefined();
	});

	it("isn't finished by another Mac", async () => {
		const { ada, device, phone } = await household();
		const work = macOn(ada, await ada.add("mac", "Work Mac"));
		const { orders } = await ada.remove({ device: phone.id });
		const theirs = orders.find((order) => order.mac === device.id)?.id ?? "";
		const line = await work.connect();
		await line.take();
		await line.take();
		line.say(await removedFor(work, theirs, [phone], await work.seen(1)));
		await line.take();

		expect((await ada.devices()).removals.filter(({ answer }) => answer !== undefined)).toEqual([]);
	});

	it("isn't finished beside a `seen` that isn't kept: the Mac is sent ours, and the order again", async () => {
		const { ada, phone, mac } = await household();
		const line = await mac.connect();
		await line.take();
		const held = await mac.seen(5);
		line.say({ type: "state", doing: "awake", version: "1", seen: held });
		await line.take();
		await ada.remove({ device: phone.id });
		const removal = removalIn(await line.take());

		for (const [seen, named] of [
			[await mac.seen(4), held],
			[await mac.seen(6), undefined],
			[await mac.seen(6), await mac.seen(3)],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one after another, on one connection
			line.say(await removedFor(mac, removal.order, [phone], seen, named));
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await line.take()).toEqual({ type: "seen", seen: held });
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await line.take()).toEqual(removal);
		}

		expect((await ada.devices()).removals[0]?.answer).toBeUndefined();

		// The device was gone already, so the Mac's list is as it was, and so is its `seen`.
		line.say(await removedFor(mac, removal.order, [], held, held));
		await line.take();
		expect((await ada.devices()).removals[0]?.answer).toBeDefined();
	});

	it("still waits when the device is registered again", async () => {
		const { ada, phone } = await household();
		await ada.remove({ device: phone.id });
		expect((await ada.register(phone)).status).toBe(200);

		const { devices, removals } = await ada.devices();

		expect(devices.find(({ id }) => id === phone.id)?.leaving).toBe(false);
		expect(removals).toHaveLength(1);
	});

	it("takes a removed device's place: it may come back under another name", async () => {
		const { ada, phone } = await household();
		await ada.remove({ device: phone.id });

		expect((await ada.register({ ...phone, name: "Renamed" })).status).toBe(200);
		expect((await ada.devices()).devices.find(({ id }) => id === phone.id)?.name).toBe("Renamed");
	});

	it("still reaches a Mac after the store has slept", async () => {
		const { ada, phone, mac } = await household();
		const line = await mac.connect();
		await line.take();
		await evictDurableObject(ada.stub());
		await ada.remove({ device: phone.id });

		expect(await line.take()).toMatchObject({ type: "removal", device: phone.id });
	});
});

describe("removing a Mac", () => {
	it("closes its connection, drops the orders waiting for it, and removes it from every other Mac", async () => {
		const { ada, device, phone, mac } = await household();
		const work = await ada.add("mac", "Work Mac");
		const line = await mac.connect();
		await line.take();
		await ada.remove({ device: phone.id });
		const { orders } = await ada.remove({ device: device.id });

		expect(orders.map((order) => order.mac)).toEqual([work.id]);
		expect(await line.closed).toBe(4006);
		expect((await ada.devices()).removals.map((removal) => removal.mac)).toEqual([
			work.id,
			work.id,
		]);
	});

	it("lets go of everything that waited for it alone", async () => {
		const { ada, device, phone } = await household();
		await ada.remove({ device: phone.id });
		expect(await ada.remove({ device: device.id })).toEqual({ orders: [] });
		expect(await ada.devices()).toMatchObject({ devices: [], removals: [] });
	});
});

describe("a removal", () => {
	it("may be of an entry on one Mac", async () => {
		const { ada, device, mac } = await household();
		const entry = "0f8fad5b-d9cb-469f-a165-70867728950e";
		const line = await mac.connect();
		await line.take();
		const { orders } = await ada.remove({ mac: device.id, entry });

		expect(await line.take()).toEqual({ type: "removal", order: orders[0]?.id, entry });
	});

	it("names a device, or a Mac and an entry on it, and nothing else", async () => {
		const { ada, device, phone } = await household();
		const entry = "0f8fad5b-d9cb-469f-a165-70867728950e";

		for (const [body, code] of [
			[{}, "400 request.invalid"],
			[{ mac: device.id }, "400 request.invalid"],
			[{ entry }, "400 request.invalid"],
			[{ mac: device.id, device: phone.id }, "400 request.invalid"],
			[{ mac: device.id, entry: entry.toUpperCase() }, "400 request.invalid"],
			[{ mac: phone.id, entry }, "404 device.not_found"],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await refusal(await ada.ask("POST", "/removals", body))).toBe(code);
		}
	});

	it("may be of a device never registered, up to 50 waiting, which never stops a registered one's", async () => {
		const { ada, device, phone } = await household();
		const strangers = await Promise.all(Array.from({ length: 50 }, newKey));

		for (const { id } of strangers) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect((await ada.remove({ device: id })).orders).toHaveLength(1);
		}

		const more = { device: (await newKey()).id };

		expect(await refusal(await ada.ask("POST", "/removals", more))).toBe("409 removals.full");
		expect((await ada.remove({ device: strangers[0]?.id })).orders).toHaveLength(1);
		expect((await ada.remove({ device: phone.id })).orders).toMatchObject([{ mac: device.id }]);
	});

	it("is listed for 30 days once it is finished", async () => {
		const { ada, phone, mac } = await household();
		await ada.remove({ device: phone.id });
		const line = await mac.connect();
		await line.take();
		const { order } = removalIn(await line.take());
		line.say(await removedFor(mac, order, [phone], await mac.seen(1)));
		await line.take();
		await until(async () => (await ada.devices()).removals[0]?.answer !== undefined);
		moveOn(ada.store, 29 * 86_400_000);
		await ada.alarm();
		expect((await ada.devices()).removals).toHaveLength(1);
		moveOn(ada.store, 2 * 86_400_000);
		await ada.alarm();
		expect((await ada.devices()).removals).toEqual([]);
	});
});
