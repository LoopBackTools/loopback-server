import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { RemovalMessage, Seen, ToMac } from "../../src/contract/index.ts";
import { close } from "../../src/store/sockets.ts";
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

/** Answers each of these orders, with nothing shut out. */
const finish = async (
	mac: Mac,
	line: Awaited<ReturnType<Mac["connect"]>>,
	orders: ReadonlyArray<string>,
) => {
	const seen = await mac.seen(1, "A".repeat(43));
	let held: Seen | undefined;

	for (const order of new Set(orders)) {
		// oxlint-disable-next-line no-await-in-loop -- one after another, on one connection
		line.say(await removedFor(mac, order, [], seen, held));
		held = seen;
	}

	line.socket.close();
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

	it("is counted in the first message of a connection, and those that wait follow, oldest first", async () => {
		const { ada, device, phone, mac } = await household();

		const first = await ada.remove({
			mac: device.id,
			entry: "ffffffff-d9cb-469f-a165-70867728950e",
		});

		moveOn(ada.store, 1000);
		const second = await ada.remove({ device: phone.id });
		const line = await mac.connect();

		expect(await line.take()).toEqual({ type: "seen", waiting: 2 });
		expect(removalIn(await line.take()).order).toBe(first.orders[0]?.id);
		expect(removalIn(await line.take()).order).toBe(second.orders[0]?.id);
	});

	it("asked for while a Mac connects is counted or sent after, and never lost", async () => {
		const { ada, device, mac } = await household();

		for (let round = 0; round < 10; round += 1) {
			const entries = Array.from({ length: 4 }, () => crypto.randomUUID());

			// oxlint-disable-next-line no-await-in-loop -- a round at a time
			const [line, ...asked] = await Promise.all([
				mac.connect(),
				...entries.map(async (entry) => ada.remove({ mac: device.id, entry })),
			]);

			const ours = new Set(asked.flatMap(({ orders }) => orders.map(({ id }) => id)));
			// oxlint-disable-next-line no-await-in-loop -- as above
			const first = await line.take();

			expect(first.type).toBe("seen");

			const heard: Array<string> = [];

			while (ours.size > 0) {
				// oxlint-disable-next-line no-await-in-loop -- as above
				const { order } = removalIn(await line.take());
				heard.push(order);
				ours.delete(order);
			}

			// Those that were counted came first, each once.
			const counted = heard.slice(0, "waiting" in first ? first.waiting : 0);
			expect(new Set(counted).size).toBe(counted.length);
			// oxlint-disable-next-line no-await-in-loop -- as above
			await finish(mac, line, heard);
		}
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

	it("is sent again 5 times on one connection, with one error, and then not until the next", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const { ada, phone, mac } = await household();
		const line = await mac.connect();
		await line.take();
		line.say({ type: "state", doing: "awake", version: "1", seen: await mac.seen(5) });
		await line.take();
		await ada.remove({ device: phone.id });
		const removal = removalIn(await line.take());
		const late = await removedFor(mac, removal.order, [phone], await mac.seen(4));
		const heard: Array<string> = [];

		for (let n = 0; n < 8; n += 1) {
			line.say(late);
		}

		line.socket.send("ping");

		// A `pong` needs no store, so it may come at any time: what counts is each answer's own `seen`.
		while (heard.filter((type) => type === "seen").length < 8) {
			// oxlint-disable-next-line no-await-in-loop -- one after another, on one connection
			const text = await line.next();
			heard.push(text === "pong" ? text : (/"type":"(\w+)"/.exec(text)?.[1] ?? ""));
		}

		const again = await mac.connect();
		expect(await line.closed).toBe(4004);
		const lines = errors.mock.calls.map((each) => JSON.stringify(each));
		errors.mockRestore();

		expect(heard.filter((type) => type === "removal")).toHaveLength(5);
		expect(lines.filter((each) => each.includes("connect.removal_stuck"))).toHaveLength(1);
		expect(lines.join("\n")).not.toContain(phone.id);
		expect(await again.take()).toMatchObject({ type: "seen", waiting: 1 });
		expect(await again.take()).toEqual(removal);
		again.say(late);
		await again.take();
		expect(await again.take()).toEqual(removal);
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

describe("a Mac that was removed and comes back", () => {
	it("is given an empty `seen`, though another Mac has still to answer for it", async () => {
		const { ada, device, phone, mac } = await household();
		await ada.add("mac", "A Mac that is off");
		const first = await mac.connect();
		await first.take();
		first.say({ type: "state", doing: "awake", version: "1", seen: await mac.seen(7) });
		await first.take();
		await ada.remove({ device: phone.id });
		await ada.remove({ device: device.id });

		// Its old registration again, as anybody who kept it could send.
		expect((await ada.register(device)).status).toBe(200);

		const again = await mac.connect();

		expect(await again.take()).toEqual({ type: "seen", waiting: 0 });
	});

	it("isn't heard on a connection that was closed when it was removed", async () => {
		const { ada, device, mac } = await household();
		const line = await mac.connect();
		await line.take();
		const late = { type: "state", doing: "awake", version: "late", seen: await mac.seen(9) };
		await runInDurableObject(ada.stub(), async (store, ctx) => {
			const [socket] = ctx.getWebSockets(`mac:${device.id}`);

			if (socket === undefined) {
				throw new Error("The Mac isn't connected.");
			}

			close(socket, 4006, "This Mac was removed.");
			await store.webSocketMessage(socket, JSON.stringify(late));
		});

		expect(
			(await ada.devices()).devices.find(({ id }) => id === device.id)?.mac,
		).not.toHaveProperty("version");
		expect(JSON.stringify(await ada.everything())).not.toContain(late.seen.print);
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

	it("leaves room for 50 devices on their way out, and then no other is registered until one has gone", async () => {
		const { ada } = await household();

		for (let n = 0; n < 50; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another: ten at most are registered at once
			const { id } = await ada.add("phone", `Phone ${n}`);
			// oxlint-disable-next-line no-await-in-loop -- as above
			await ada.remove({ device: id });
		}

		expect(await refusal(await ada.register(await newDevice("phone", "One more")))).toBe(
			"409 devices.full",
		);
	});

	it("leaves nothing of what a device was: one that comes back as a Mac is a Mac", async () => {
		const { ada } = await household();
		const phone = await ada.add("phone", "Phone");
		await ada.remove({ device: phone.id });

		const asMac: Device = {
			...(await newDevice("mac", "Laptop")),
			machine: phone.person,
			id: phone.id,
		};

		expect((await ada.register(asMac)).status).toBe(200);
		expect((await ada.devices()).devices.find(({ id }) => id === phone.id)).toMatchObject({
			kind: "mac",
			name: "Laptop",
		});

		const other = await ada.add("phone", "Another phone");
		const { orders } = await ada.remove({ device: other.id });
		expect(orders.map(({ mac }) => mac)).toContain(phone.id);
	});

	it("is one of the newest 100 finished ones that are kept, and one that waits is never dropped", async () => {
		const { ada, device, mac } = await household();
		const off = await ada.add("mac", "A Mac that is off");
		const line = await mac.connect();
		await line.take();
		const seen = await mac.seen(1);
		const finished: Array<string> = [];

		for (let n = 0; n < 102; n += 1) {
			moveOn(ada.store, 1000);
			// The other Mac never answers, and what waits for it is capped: so each is an entry of this one's.
			const entry = crypto.randomUUID();
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await ada.remove({ mac: device.id, entry });
			// oxlint-disable-next-line no-await-in-loop -- as above
			const { order } = removalIn(await line.take());
			// oxlint-disable-next-line no-await-in-loop -- as above
			line.say(await removedFor(mac, order, [], seen, n === 0 ? undefined : seen));
			// oxlint-disable-next-line no-await-in-loop -- as above
			await line.take();
			finished.push(order);

			if (n === 0) {
				// oxlint-disable-next-line no-await-in-loop -- as above
				await ada.remove({ mac: off.id, entry });
			}
		}

		const { removals } = await ada.devices();
		const answered = removals.filter(({ answer }) => answer !== undefined).map(({ id }) => id);

		expect(answered.toSorted()).toEqual(finished.slice(2).toSorted());
		expect(removals.filter(({ answer }) => answer === undefined)).toMatchObject([{ mac: off.id }]);
	});

	it.each([
		["of signs outside the first plane", "\u{1F511}"],
		["of letters and their accents written apart", "e\u0301"],
	])("can't be answered with a name longer than a name may be: %s", async (_what, letter) => {
		const { ada, phone, mac } = await household();
		await ada.remove({ device: phone.id });
		const longest = { ...phone, name: letter.repeat(64) };

		for (const [named, closes] of [
			[{ ...phone, name: `${longest.name}a` }, true],
			[longest, false],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- each on a connection of its own
			const line = await mac.connect();
			// oxlint-disable-next-line no-await-in-loop -- as above
			await line.take();
			// oxlint-disable-next-line no-await-in-loop -- as above
			const { order } = removalIn(await line.take());
			// oxlint-disable-next-line no-await-in-loop -- as above
			line.say(await removedFor(mac, order, [named], await mac.seen(1)));
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(closes ? await line.closed : await line.take()).toEqual(
				closes ? 4005 : { type: "seen" },
			);
		}

		expect((await ada.devices()).removals[0]?.answer?.out).toEqual([
			{ id: phone.id, name: longest.name },
		]);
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
