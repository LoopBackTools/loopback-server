import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type {
	Devices,
	RemovalAnswer,
	RemovalMessage,
	Removals,
	Seen,
	ToMac,
} from "../../src/contract/index.ts";
import { close } from "../../src/store/sockets.ts";
import { machineOf, newDevice } from "../devices/device.ts";
import type { Device } from "../devices/device.ts";
import { madeId } from "../devices/between.ts";
import { newKey } from "../devices/keys.ts";
import { Press } from "../devices/removing.ts";
import { askedIn } from "../devices/signed.ts";
import type { Removing } from "../devices/signed.ts";
import { moveOn } from "./clock.ts";
import { answerTo, failingAt, macOn, newPerson, refusal, stranger, until } from "./service.ts";
import type { Person } from "./service.ts";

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
	asked: Removing,
	out: ReadonlyArray<Device>,
	seen: Seen,
	held?: Seen,
) => {
	const gone = out.map(({ id, name }) => ({ id, name }));

	return {
		type: "removed",
		...askedIn(asked),
		out: gone,
		seen,
		...(held !== undefined && { held: held.print }),
		signature: await mac.removed(asked, gone, seen),
	};
};

/** Answers each of these orders, with nothing shut out. */
const finish = async (
	mac: Mac,
	line: Awaited<ReturnType<Mac["connect"]>>,
	removals: ReadonlyArray<RemovalMessage>,
) => {
	const seen = await mac.seen(1, "A".repeat(43));
	let held: Seen | undefined;

	for (const removal of new Map(removals.map((each) => [each.order, each])).values()) {
		// oxlint-disable-next-line no-await-in-loop -- one after another, on one connection
		line.say(await removedFor(mac, removal, [], seen, held));
		held = seen;
	}

	line.socket.close();
};

/** Expects a connection to be closed as one whose message couldn't be read, and soon. */
const isUnreadable = async ({ closed }: Awaited<ReturnType<Mac["connect"]>>) => {
	let code: number | undefined;

	void closed.then((closedWith) => {
		code = closedWith;
	});
	await expect.poll(() => code).toBe(4005);
};

/** How a person is refused a removal's answer, by an app's call and by the web's. */
const refusedAnswer = async (who: Person, id: string) =>
	Promise.all(
		[false, true].map(async (web) =>
			refusal(await who.ask("GET", `/removals/${id}`, undefined, web)),
		),
	);

describe("removing a device", () => {
	it("makes an order for every Mac, sent each time it connects until it answers", async () => {
		const { ada, device, phone, mac } = await household();
		const work = await ada.add("mac", "Work Mac");
		const ask = madeId();
		const { orders } = await ada.remove({ ask, device: phone.id });

		expect(orders.map((order) => order.mac).toSorted()).toEqual([device.id, work.id].toSorted());

		const mine = orders.find((order) => order.mac === device.id)?.id;
		const expected = { type: "removal", order: mine, ask, device: phone.id };
		const first = await mac.connect();
		await first.take();
		expect(await first.take()).toEqual(expected);
		first.socket.close();

		const second = await mac.connect();
		await second.take();
		expect(await second.take()).toEqual(expected);
	});

	it("is named in the first message of a connection, and those named follow, oldest first", async () => {
		const { ada, device, phone, mac } = await household();

		const first = await ada.remove({
			mac: device.id,
			device: stranger(),
		});

		moveOn(ada.store, 1000);
		const second = await ada.remove({ device: phone.id });
		const line = await mac.connect();

		const waiting = [...first.orders, ...second.orders].map(({ id }) => id);

		expect(waiting).toHaveLength(2);
		expect(await line.take()).toEqual({ type: "seen", waiting });

		for (const order of waiting) {
			// oxlint-disable-next-line no-await-in-loop -- one message after another
			expect(removalIn(await line.take()).order).toBe(order);
		}
	});

	it("is named no more once it was answered, or a later one took its place", async () => {
		const { ada, device, phone, mac } = await household();
		const { id: theirs } = phone;
		const { orders: one } = await ada.remove({ mac: device.id, device: stranger() });
		const pressed: Array<string> = [];

		// The ninth for one device goes for the eighth, also where the Mac was sent that before.
		for (let press = 1; press <= 9; press += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const { orders } = await ada.remove({ mac: device.id, device: theirs });
			pressed.push(...orders.map(({ id }) => id));
		}

		const line = await mac.connect();
		const left = pressed.filter((_, at) => at !== 7);
		expect(left).toHaveLength(8);
		expect(await line.take()).toEqual({
			type: "seen",
			waiting: [...one.map(({ id }) => id), ...left],
		});
		const removal = removalIn(await line.take());
		expect(removal.order).toBe(one[0]?.id);
		line.say(await removedFor(mac, removal, [], await mac.seen(1)));
		expect(removalIn(await line.take()).order).toBe(left[0]);
		await vi.waitFor(async () => {
			expect((await ada.devices()).removals[0]?.finished).toBeDefined();
		});
		line.socket.close();

		expect(await (await mac.connect()).take()).toMatchObject({ type: "seen", waiting: left });
	});

	it("asked for while a Mac connects is named or sent after, and never lost", async () => {
		const { ada, device, mac } = await household();

		for (let round = 0; round < 10; round += 1) {
			const strangers = Array.from({ length: 4 }, stranger);

			// oxlint-disable-next-line no-await-in-loop -- a round at a time
			const [line, ...asked] = await Promise.all([
				mac.connect(),
				...strangers.map(async (each) => ada.remove({ mac: device.id, device: each })),
			]);

			const ours = new Set(asked.flatMap(({ orders }) => orders.map(({ id }) => id)));
			// oxlint-disable-next-line no-await-in-loop -- as above
			const first = await line.take();

			expect(first.type).toBe("seen");

			const heard: Array<RemovalMessage> = [];

			while (ours.size > 0) {
				// oxlint-disable-next-line no-await-in-loop -- as above
				const removal = removalIn(await line.take());
				heard.push(removal);
				ours.delete(removal.order);
			}

			// Those that were named came first, each once and in that order.
			const named = ("waiting" in first ? first.waiting : undefined) ?? [];
			expect(heard.slice(0, named.length).map(({ order }) => order)).toEqual(named);
			expect(new Set(named).size).toBe(named.length);
			// oxlint-disable-next-line no-await-in-loop -- as above
			await finish(mac, line, heard);
		}
	});

	it("asked for again with the same number is the same orders, and no more of them", async () => {
		const { ada, device, phone, mac } = await household();
		await ada.add("mac", "Work Mac");
		const ask = madeId();
		const once = await ada.remove({ ask, device: phone.id });

		expect(once.orders).toHaveLength(2);
		expect(await ada.remove({ ask, device: phone.id })).toEqual(once);
		const line = await mac.connect();
		const waiting = once.orders.filter(({ mac: at }) => at === device.id).map(({ id }) => id);
		expect(waiting).toHaveLength(1);
		expect(await line.take()).toEqual({ type: "seen", waiting });
		expect(await ada.remove({ ask, device: phone.id })).toEqual(once);
		expect((await ada.devices()).removals).toHaveLength(2);
	});

	it.each([false, true])(
		"asked for again with the same number is the same once the device has gone, and takes out none that came back: web %s",
		async (web) => {
			const { ada, phone, mac } = await household();
			const body = { ask: madeId(), device: phone.id };
			const press = async () => (await ada.ask("POST", "/removals", body, web)).json<Removals>();
			const once = await press();
			const line = await mac.connect();
			await line.take();
			line.say(await removedFor(mac, removalIn(await line.take()), [phone], await mac.seen(1)));
			await line.take();
			expect((await ada.devices()).devices.map(({ id }) => id)).not.toContain(phone.id);

			expect(once.orders).toHaveLength(1);
			expect(await press()).toEqual(once);

			expect((await ada.register(phone)).status).toBe(200);
			expect(await press()).toEqual(once);
			const { devices } = await ada.devices();
			expect(devices.find(({ id }) => id === phone.id)).toMatchObject({ leaving: false });
		},
	);

	it("asked for again with a number whose orders are partly gone is those that are left", async () => {
		const { ada, device, phone, mac } = await household();
		const work = await ada.add("mac", "Work Mac");
		const line = await mac.connect();
		await line.take();
		await ada.remove({ device: phone.id });
		// This Mac has one fewer waiting from here on, so only the other's eighth makes room for a ninth.
		line.say(await removedFor(mac, removalIn(await line.take()), [phone], await mac.seen(1)));
		await line.take();

		for (let n = 0; n < 6; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await ada.remove({ device: phone.id });
		}

		const ask = madeId();
		const { orders } = await ada.remove({ ask, device: phone.id });
		expect(orders.map((order) => order.mac).toSorted()).toEqual([device.id, work.id].toSorted());
		await ada.remove({ device: phone.id });

		expect((await ada.remove({ ask, device: phone.id })).orders).toEqual(
			orders.filter((order) => order.mac === device.id),
		);

		// None is left once this Mac is removed and the other one's is gone already. Ten minutes on it is a
		// removal of its own.
		await ada.remove({ device: device.id });
		expect(await ada.remove({ ask, device: phone.id })).toEqual({
			orders: [],
			wasRegistered: false,
		});
		moveOn(ada.store, 600_001);
		const [anew] = (await ada.remove({ ask, device: phone.id })).orders;
		expect(anew).toMatchObject({ mac: work.id });
		expect(orders.map(({ id }) => id)).not.toContain(anew?.id);
	});

	it("says whether the person had the device as its number first came, whatever orders there are", async () => {
		const { ada, device, phone } = await household();

		const removing = async (id: string, ask = madeId()) => {
			const { orders, wasRegistered } = await ada.remove({ ask, device: id });

			return { ask, orders: orders.length, wasRegistered };
		};

		const first = await removing(phone.id);
		expect(first).toMatchObject({ orders: 1, wasRegistered: true });
		// On its way out, as the Mac has still to answer.
		expect(await removing(phone.id)).toMatchObject({ orders: 1, wasRegistered: false });
		expect(await removing(phone.id, first.ask)).toEqual(first);

		const only = await removing(device.id);
		expect(only).toMatchObject({ orders: 0, wasRegistered: true });
		expect(await removing(device.id)).toMatchObject({ orders: 0, wasRegistered: false });
		expect(await removing(device.id, only.ask)).toEqual(only);
	});

	it.each([
		["that took it out", true],
		["that found it gone", false],
	])(
		"sent again %s takes out no Mac that was added back, for ten minutes",
		async (_which, wasRegistered) => {
			const ada = newPerson();
			const mac = await ada.add("mac", "Study Mac");

			if (!wasRegistered) {
				await ada.remove({ device: mac.id });
			}

			const body = { ask: madeId(), device: mac.id };
			const once = await ada.remove(body);
			expect(once).toEqual({ orders: [], wasRegistered });
			expect((await ada.register(mac)).status).toBe(200);

			moveOn(ada.store, 590_000);
			expect(await ada.remove(body)).toEqual(once);
			expect((await ada.devices()).devices).toMatchObject([{ id: mac.id, leaving: false }]);

			moveOn(ada.store, 10_001);
			expect(await ada.remove(body)).toEqual({ orders: [], wasRegistered: true });
			expect((await ada.devices()).devices).toEqual([]);
		},
	);

	it("says so of one Mac's too, and a refused one isn't remembered", async () => {
		const { ada, device, phone } = await household();
		const ask = madeId();
		const nowhere = { ask, mac: stranger(), device: phone.id };
		expect(await refusal(await ada.ask("POST", "/removals", nowhere))).toBe("404 device.not_found");

		const once = await ada.remove({ ask, mac: device.id, device: phone.id });
		expect(once).toMatchObject({ orders: [{ mac: device.id }], wasRegistered: true });
		expect(await ada.remove({ ask, mac: device.id, device: phone.id })).toEqual(once);

		const never = await ada.remove({ mac: device.id, device: stranger() });
		expect(never).toMatchObject({ orders: [{ mac: device.id }], wasRegistered: false });
	});

	it("is refused under a number that was for anything else, and another person's is nobody's here", async () => {
		const { ada, device, phone } = await household();
		const work = await ada.add("mac", "Work Mac");
		const bo = newPerson();
		const theirs = await bo.add("phone", "Phone");
		await bo.add("mac", "Bo's Mac");
		const [ask, askOfOne] = [madeId(), madeId()];
		await ada.remove({ ask, device: phone.id });
		await ada.remove({ ask: askOfOne, mac: device.id, device: phone.id });
		// One from the web that isn't there: no order is made.
		const askOfNone = madeId();
		const none = { ask: askOfNone, device: theirs.id };
		const { orders } = await (await ada.ask("POST", "/removals", none, true)).json<Removals>();
		expect(orders).toEqual([]);

		for (const body of [
			{ ask, device: work.id },
			// The same device, and one Mac where it was every one, or the other way round.
			{ ask, mac: device.id, device: phone.id },
			{ ask: askOfOne, device: phone.id },
			{ ask: askOfOne, mac: device.id, device: stranger() },
			{ ask: askOfOne, mac: work.id, device: phone.id },
			{ ask: askOfNone, device: work.id },
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await refusal(await ada.ask("POST", "/removals", body))).toBe("409 removal.ask_used");
		}

		const { devices, removals } = await ada.devices();
		expect(removals).toHaveLength(3);
		expect(devices.find(({ id }) => id === work.id)).toMatchObject({ leaving: false });
		expect((await bo.remove({ ask, device: theirs.id })).orders).toHaveLength(1);
	});

	it.each([
		["none", {}],
		["one in capitals", { ask: "A".repeat(32) }],
		["one too short", { ask: "a".repeat(31) }],
	])("is refused without a number of its own: %s", async (_what, given) => {
		const { ada, phone } = await household();
		const body = { device: phone.id, ...given };

		for (const web of [false, true]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await refusal(await ada.ask("POST", "/removals", body, web))).toBe(
				"400 request.invalid",
			);
		}
	});

	it("pressed again is another order, though no Mac was ever sent the first", async () => {
		const { ada, phone, mac } = await household();
		const [once] = (await ada.remove({ device: phone.id })).orders;
		const [twice] = (await ada.remove({ device: phone.id })).orders;

		expect(twice?.id).not.toBe(once?.id);
		expect(await (await mac.connect()).take()).toEqual({
			type: "seen",
			waiting: [once?.id, twice?.id],
		});
	});

	it("pressed again is another order for a Mac that was sent the first, and both wait", async () => {
		const { ada, phone, mac } = await household();
		const line = await mac.connect();
		await line.take();
		const [once] = (await ada.remove({ device: phone.id })).orders;
		const [twice] = (await ada.remove({ device: phone.id })).orders;

		expect(twice?.id).not.toBe(once?.id);
		expect(removalIn(await line.take()).order).toBe(once?.id);
		expect(removalIn(await line.take()).order).toBe(twice?.id);
		line.socket.close();

		// One it was sent on an earlier connection is as much sent as one on this.
		const again = await mac.connect();
		expect(await again.take()).toEqual({ type: "seen", waiting: [once?.id, twice?.id] });
		expect(removalIn(await again.take()).order).toBe(once?.id);
		expect(removalIn(await again.take()).order).toBe(twice?.id);
		const { orders } = await ada.remove({ device: phone.id });
		expect([once?.id, twice?.id]).not.toContain(orders[0]?.id);
		expect((await ada.devices()).removals).toHaveLength(3);
	});

	it("pressed again is another order for a Mac that was sent the first only as it connected", async () => {
		const { ada, phone, mac } = await household();
		const [once] = (await ada.remove({ device: phone.id })).orders;
		const line = await mac.connect();
		await line.take();
		expect(removalIn(await line.take()).order).toBe(once?.id);
		const [twice] = (await ada.remove({ device: phone.id })).orders;

		expect(twice?.id).not.toBe(once?.id);
		expect(removalIn(await line.take()).order).toBe(twice?.id);
	});

	it("keeps whom the first order shut out, though a second one was asked for and shut out nobody", async () => {
		const { ada, phone, mac } = await household();
		const other = await newDevice("mac", "A Mac the phone approved");
		const line = await mac.connect();
		await line.take();
		await ada.remove({ device: phone.id });
		await ada.remove({ device: phone.id });
		const first = removalIn(await line.take());
		const second = removalIn(await line.take());
		const seen = await mac.seen(1);
		const gone = [phone, other];
		line.say(await removedFor(mac, first, gone, seen));
		await line.take();

		// It leaves once every order for it was answered, and not with the first.
		expect((await ada.devices()).devices.map(({ id }) => id)).toContain(phone.id);
		line.say(await removedFor(mac, second, [], seen, seen));
		await line.take();

		const { devices, removals } = await ada.devices();

		expect(devices.map(({ id }) => id)).not.toContain(phone.id);
		expect(Object.fromEntries(removals.map(({ id, finished }) => [id, finished?.out]))).toEqual({
			[first.order]: 2,
			[second.order]: 0,
		});
		expect((await answerTo(ada, first.order)).out).toEqual(
			gone.map(({ id, name }) => ({ id, name })),
		);
		expect((await answerTo(ada, second.order)).out).toEqual([]);
	});

	it("waits as 8 orders at most for one Mac, the newest of which the next takes the place of", async () => {
		const { ada, phone, mac } = await household();
		const line = await mac.connect();
		await line.take();
		const asked: Array<Removing> = [];

		for (let n = 0; n < 10; n += 1) {
			const ask = madeId();
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const { orders } = await ada.remove({ ask, device: phone.id });
			asked.push(...orders.map(({ id }) => ({ order: id, ask, device: phone.id })));
		}

		expect((await ada.devices()).removals.map(({ id }) => id)).toEqual([
			...asked.slice(0, 7).map(({ order }) => order),
			asked[9]?.order,
		]);

		// The Mac was sent all ten, so it may answer all ten, and those that are gone finish nothing.
		const seen = await mac.seen(1);

		for (const [n, each] of asked.entries()) {
			// oxlint-disable-next-line no-await-in-loop -- one after another, on one connection
			line.say(await removedFor(mac, each, [], seen, n === 0 ? undefined : seen));
		}

		await expect
			.poll(async () =>
				(await ada.devices()).removals.filter(({ finished }) => finished !== undefined),
			)
			.toHaveLength(8);
	});

	it("reaches the Macs that are connected, whatever of it fails once it was written", async () => {
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		const untold: Array<string> = [];
		let isWhole = false;

		for (let at = 1; !isWhole; at += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one statement at a time
			const { ada, phone, mac } = await household();
			// oxlint-disable-next-line no-await-in-loop -- as above
			const line = await mac.connect();
			// oxlint-disable-next-line no-await-in-loop -- as above
			await line.take();

			// oxlint-disable-next-line no-await-in-loop -- as above
			const failed = await failingAt(ada, at, async () => {
				await ada.ask("POST", "/removals", { ask: madeId(), device: phone.id });
			});

			isWhole = failed === undefined;
			// oxlint-disable-next-line no-await-in-loop -- as above
			const waits = (await ada.devices()).removals.length > 0;
			line.socket.send("ping");
			const heard: Array<string> = [];

			while (heard.at(-1) !== "pong") {
				// oxlint-disable-next-line no-await-in-loop -- as above
				heard.push(await line.next());
			}

			if (waits && !heard.some((text) => text.includes('"removal"'))) {
				untold.push(`${at}: ${failed}`);
			}
		}

		vi.restoreAllMocks();
		expect(untold).toEqual([]);
	});

	it("is finished by the Mac's signed answer, and the device goes", async () => {
		const { ada, device, phone, mac } = await household();
		const other = await newDevice("mac", "A Mac the phone approved");
		const { orders } = await ada.remove({ device: phone.id });

		expect((await ada.devices()).devices.find(({ id }) => id === phone.id)?.leaving).toBe(true);

		const line = await mac.connect();
		await line.take();
		const removal = removalIn(await line.take());
		const seen = await mac.seen(2);
		const answer = await removedFor(mac, removal, [phone, other], seen);
		line.say(answer);
		expect(await line.take()).toEqual({ type: "seen" });

		const { devices, removals } = await ada.devices();

		expect(devices.map(({ id }) => id)).not.toContain(phone.id);
		expect(removals).toMatchObject([
			{
				id: orders[0]?.id,
				device: phone.id,
				finished: { at: expect.any(String), out: 2 },
			},
		]);

		// An app is given the answer exactly as the Mac signed it, and what to check it with.
		expect(await answerTo(ada, removal.order)).toEqual({
			id: removal.order,
			mac: device.id,
			ask: removal.ask,
			device: phone.id,
			at: removals[0]?.finished?.at,
			out: answer.out,
			proof: {
				alg: "ML-DSA-87",
				machine: machineOf(device).public,
				seen,
				signature: answer.signature,
			},
		});
	});

	it("names whom it shut out nowhere but in its answer, where the web is given the names alone", async () => {
		const { ada, phone, mac } = await household();
		const other = await newDevice("mac", "A Mac the phone approved");
		await ada.remove({ device: phone.id });
		const line = await mac.connect();
		await line.take();
		const removal = removalIn(await line.take());
		line.say(await removedFor(mac, removal, [phone, other], await mac.seen(1)));
		await line.take();

		for (const web of [false, true]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const listed = await (await ada.ask("GET", "/devices", undefined, web)).text();
			expect(listed).not.toContain(other.name);
			expect(listed).not.toContain(other.id);
		}

		const { proof: _, ...rest } = await answerTo(ada, removal.order);
		const onWeb = await ada.ask("GET", `/removals/${removal.order}`, undefined, true);

		expect(rest.out).toHaveLength(2);
		expect(await onWeb.json()).toEqual(rest);
	});

	it("that waits, is unknown, or is another person's has no answer", async () => {
		const { ada, phone, mac } = await household();
		const bo = newPerson();
		await bo.add("phone", "Bo's phone");
		const [waiting] = (await ada.remove({ device: phone.id })).orders;
		const order = waiting?.id ?? "";

		const none = ["404 removal.not_found", "404 removal.not_found"];

		expect(await refusedAnswer(ada, order)).toEqual(none);
		expect(await refusedAnswer(ada, "0".repeat(32))).toEqual(none);
		expect(await refusedAnswer(newPerson(), order)).toEqual(none);
		expect(await refusedAnswer(ada, "not-an-order")).toEqual([
			"400 request.invalid",
			"400 request.invalid",
		]);

		const line = await mac.connect();
		await line.take();
		line.say(await removedFor(mac, removalIn(await line.take()), [phone], await mac.seen(1)));
		await line.take();

		expect((await answerTo(ada, order)).out).toHaveLength(1);
		expect(await refusedAnswer(bo, order)).toEqual(none);
	});

	it("can be checked for as long as it is kept, though its Mac was removed", async () => {
		const { ada, device, phone, mac } = await household();
		await ada.remove({ device: phone.id });
		const line = await mac.connect();
		await line.take();
		const removal = removalIn(await line.take());
		line.say(await removedFor(mac, removal, [phone], await mac.seen(1)));
		await line.take();
		const { order } = removal;
		const before = await answerTo(ada, order);

		const signers = async () =>
			(await ada.everything())
				.find(({ table }) => table === "signers")
				?.rows.map(({ mac: id }) => id);

		expect(before.proof?.machine).toBe(machineOf(device).public);
		expect(await signers()).toEqual([device.id]);
		await ada.remove({ device: device.id });
		expect((await ada.devices()).devices).toEqual([]);
		expect(await answerTo(ada, order)).toEqual(before);

		moveOn(ada.store, 31 * 86_400_000);
		await ada.alarm();
		expect(await refusal(await ada.ask("GET", `/removals/${order}`))).toBe("404 removal.not_found");
		expect(await signers()).toEqual([]);
	});

	it("isn't finished by a signature that isn't that Mac's, over all of it", async () => {
		const { ada, device, phone, mac } = await household();
		const ask = madeId();
		const [order] = (await ada.remove({ ask, device: phone.id })).orders;
		const seen = await mac.seen(2);
		const asked = { order: order?.id ?? "", ask, device: phone.id };
		const good = await removedFor(mac, asked, [phone], seen);
		const another = await newKey();

		for (const wrong of [
			{ ...good, out: [] },
			{ ...good, order: "0".repeat(32) },
			{ ...good, ask: madeId() },
			{ ...good, ask: undefined },
			{ ...good, seen: await mac.seen(3) },
			{ ...good, signature: await mac.removed(good, good.out, seen, another) },
			{ ...good, seen: await mac.seen(2, seen.print, another) },
			{ ...good, device: device.id },
			{ ...good, device: undefined, entry: crypto.randomUUID() },
			{ ...good, device: undefined },
		]) {
			// oxlint-disable-next-line no-await-in-loop -- each on a connection of its own
			const line = await mac.connect();
			line.say(wrong);
			// oxlint-disable-next-line no-await-in-loop -- as above
			await isUnreadable(line);
		}

		expect((await ada.devices()).removals[0]?.finished).toBeUndefined();
	});

	it("isn't finished by a true answer to another removal under its number", async () => {
		const { ada, device, phone, mac } = await household();
		const never = stranger();
		const [ask, another] = [madeId(), madeId()];

		const [order = "", orderOfAnother = ""] = [
			await ada.remove({ ask, device: phone.id }),
			await ada.remove({ ask: another, mac: device.id, device: never }),
		].map(({ orders }) => orders[0]?.id);

		for (const other of [
			{ order, ask, device: device.id },
			{ order, ask, device: never },
			{ order, ask: another, device: phone.id },
			{ order: orderOfAnother, ask: another, device: phone.id },
			{ order: orderOfAnother, ask, device: never },
		]) {
			// oxlint-disable-next-line no-await-in-loop -- each on a connection of its own
			const line = await mac.connect();
			// oxlint-disable-next-line no-await-in-loop -- as above
			line.say(await removedFor(mac, other, [], await mac.seen(1)));
			// oxlint-disable-next-line no-await-in-loop -- as above
			await isUnreadable(line);
		}

		const { removals } = await ada.devices();
		expect(removals.map(({ finished }) => finished)).toEqual([undefined, undefined]);
		// Nothing of them was kept, the `seen` beside them included.
		const line = await mac.connect();
		expect(await line.take()).toEqual({ type: "seen", waiting: removals.map(({ id }) => id) });
	});

	it("says which device was to go, to an app and to the web", async () => {
		const { ada, device, phone, mac } = await household();
		await ada.remove({ mac: device.id, device: phone.id });
		const line = await mac.connect();
		await line.take();
		const removal = removalIn(await line.take());
		line.say(await removedFor(mac, removal, [], await mac.seen(1)));
		await line.take();
		const onWeb = await ada.ask("GET", `/removals/${removal.order}`, undefined, true);

		for (const answer of [await answerTo(ada, removal.order), await onWeb.json()]) {
			expect(answer).toMatchObject({
				id: removal.order,
				ask: removal.ask,
				device: phone.id,
			});
		}
	});

	it("is confirmed to an app for each Mac that truly did it, and for no other", async () => {
		const { ada, device, phone, mac } = await household();
		const work = await ada.add("mac", "Work Mac");
		const old = await ada.add("mac", "Old Mac");
		const known = [device, work, old];
		const press = new Press(known, phone.id);
		const { orders } = await ada.remove({ ask: press.ask, device: phone.id });
		const line = await mac.connect();
		await line.take();
		const removal = removalIn(await line.take());
		line.say(await removedFor(mac, removal, [phone], await mac.seen(1)));
		await line.take();

		const read = async (id: string) => {
			const response = await ada.ask("GET", `/removals/${id}`);

			return response.ok ? response.json<RemovalAnswer>() : undefined;
		};

		// The Work Mac is off, and the service leaves the Old Mac out of its orders.
		const given = orders.filter((order) => order.mac !== old.id);
		const out = [{ id: phone.id, name: phone.name }];
		const nothing = ["not confirmed", "not confirmed", "not confirmed"];
		expect(await press.told(given, read)).toEqual([out, ...nothing.slice(1)]);

		const { proof, ...rest } = await answerTo(ada, removal.order);

		if (proof === undefined) {
			throw new Error("An app is given the proof.");
		}

		// The phone is added back and removed again, and the service hands out the old order with its answer.
		const again = new Press(known, phone.id);
		expect(await again.told(given, read)).toEqual(nothing);

		// It gives one order for every Mac, and the answer of the one that truly did it.
		const forAll = known.map(({ id }) => ({ id: removal.order, mac: id }));
		expect(await press.told(forAll, read)).toEqual([out, ...nothing.slice(1)]);

		// It asks the Mac for another device under the app's own order and number, and the Mac truly says that
		// it shut out nobody. Whatever the service says was asked for, that is what was signed.
		const seen = await mac.seen(2);
		const other = { order: removal.order, ask: again.ask, device: old.id };
		const signature = await mac.removed(other, [], seen);
		const lie = { ...rest, ask: again.ask, out: [], proof: { ...proof, seen, signature } };
		expect(await again.told(given, async () => lie)).toEqual(nothing);

		// A true "nobody" to what was asked is an answer: the phone isn't on that list.
		const truly = await mac.removed({ ...other, device: phone.id }, [], seen);
		const good = { ...lie, proof: { ...proof, seen, signature: truly } };
		expect(await again.told(given, async () => good)).toEqual([[], ...nothing.slice(1)]);
	});

	it("isn't finished by another Mac", async () => {
		const { ada, device, phone } = await household();
		const work = macOn(ada, await ada.add("mac", "Work Mac"));
		const ask = madeId();
		const { orders } = await ada.remove({ ask, device: phone.id });
		const theirs = orders.find((order) => order.mac === device.id)?.id ?? "";
		const line = await work.connect();
		await line.take();
		await line.take();
		line.say(
			await removedFor(work, { order: theirs, ask, device: phone.id }, [phone], await work.seen(1)),
		);
		await line.take();

		expect((await ada.devices()).removals.filter(({ finished }) => finished !== undefined)).toEqual(
			[],
		);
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
			line.say(await removedFor(mac, removal, [phone], seen, named));
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await line.take()).toEqual({ type: "seen", seen: held });
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await line.take()).toEqual(removal);
		}

		expect((await ada.devices()).removals[0]?.finished).toBeUndefined();

		// The device was gone already, so the Mac's list is as it was, and so is its `seen`.
		line.say(await removedFor(mac, removal, [], held, held));
		await line.take();
		expect((await ada.devices()).removals[0]?.finished).toBeDefined();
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
		const late = await removedFor(mac, removal, [phone], await mac.seen(4));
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
		expect(await again.take()).toMatchObject({ type: "seen", waiting: [removal.order] });
		expect(await again.take()).toEqual(removal);
		again.say(late);
		await again.take();
		expect(await again.take()).toEqual(removal);
	});

	it("still waits when the device is registered again, and its answer leaves that registration be", async () => {
		const { ada, phone, mac } = await household();
		const listed = async () => (await ada.devices()).devices.find(({ id }) => id === phone.id);
		const first = await listed();
		const line = await mac.connect();
		await line.take();
		await ada.remove({ device: phone.id });
		const removal = removalIn(await line.take());
		moveOn(ada.store, 1000);
		expect((await ada.register(phone)).status).toBe(200);

		const again = await listed();
		expect(again?.leaving).toBe(false);
		expect(Date.parse(again?.registeredAt ?? "")).toBeGreaterThan(
			Date.parse(first?.registeredAt ?? ""),
		);
		expect((await ada.devices()).removals).toMatchObject([{ device: phone.id }]);
		expect((await ada.devices()).removals[0]).not.toHaveProperty("finished");

		line.say(await removedFor(mac, removal, [phone], await mac.seen(1)));
		await line.take();

		expect((await ada.devices()).removals).toMatchObject([{ finished: { out: 1 } }]);
		expect(await listed()).toEqual(again);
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
		expect(await ada.remove({ device: device.id })).toEqual({ orders: [], wasRegistered: true });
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

		expect(await again.take()).toEqual({ type: "seen", waiting: [] });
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
	it("may be from one Mac alone, and the device stays the person's", async () => {
		const { ada, device, phone, mac } = await household();
		const work = await ada.add("mac", "Work Mac");
		const line = await mac.connect();
		await line.take();
		const ask = madeId();
		const { orders } = await ada.remove({ ask, mac: device.id, device: phone.id });

		expect(orders).toMatchObject([{ mac: device.id }]);
		const removal = removalIn(await line.take());
		expect(removal).toEqual({ type: "removal", order: orders[0]?.id, ask, device: phone.id });

		line.say(await removedFor(mac, removal, [phone], await mac.seen(1)));
		await line.take();
		const { devices, removals } = await ada.devices();
		expect(removals).toMatchObject([{ device: phone.id, finished: { out: 1 } }]);
		expect(devices.map(({ id, leaving }) => [id, leaving])).toEqual([
			[device.id, false],
			[phone.id, false],
			[work.id, false],
		]);
	});

	it("from one Mac alone closes neither its connection nor its windows", async () => {
		const { ada, device } = await household();
		const work = await ada.add("mac", "Work Mac");
		const mac = macOn(ada, work);
		const line = await mac.connect();
		await line.take();
		const { id } = await ada.openWindow(work);
		await ada.remove({ mac: device.id, device: work.id });

		line.say({ type: "state", doing: "awake", version: "1", seen: await mac.seen(1) });
		expect(await line.take()).toEqual({ type: "seen" });
		expect((await ada.devices()).windows).toMatchObject([{ id, holder: work.id }]);
	});

	it.each([
		["and then from every Mac", ["one", "every"]],
		["where it is on its way out already", ["every", "one"]],
	] as const)(
		"from one Mac %s lets the device go once each order has its answer, and not before",
		async (_when, presses) => {
			const { ada, device, phone, mac } = await household();
			const line = await mac.connect();
			await line.take();
			let held: Seen | undefined;

			for (const press of presses) {
				// oxlint-disable-next-line no-await-in-loop -- one after another
				await ada.remove({ device: phone.id, ...(press === "one" && { mac: device.id }) });
			}

			const phones = async () =>
				(await ada.devices()).devices
					.filter(({ id }) => id === phone.id)
					.map(({ leaving }) => leaving);

			// An order waits for no other, so both are there before either has its answer.
			const orders = [removalIn(await line.take()), removalIn(await line.take())];

			for (const [at, removal] of orders.entries()) {
				// oxlint-disable-next-line no-await-in-loop -- as above
				const seen = await mac.seen((held?.number ?? 0) + 1);
				// oxlint-disable-next-line no-await-in-loop -- as above
				line.say(await removedFor(mac, removal, [phone], seen, held));
				// oxlint-disable-next-line no-await-in-loop -- as above
				await line.take();
				held = seen;
				// oxlint-disable-next-line no-await-in-loop -- as above
				expect(await phones()).toEqual(at === 0 ? [true] : []);
			}
		},
	);

	it("names a device, and perhaps a Mac to take it off, and nothing else", async () => {
		const { ada, device, phone } = await household();
		const entry = "0f8fad5b-d9cb-469f-a165-70867728950e";

		for (const [body, code] of [
			[{}, "400 request.invalid"],
			[{ mac: device.id }, "400 request.invalid"],
			[{ entry }, "400 request.invalid"],
			[{ mac: device.id, entry }, "400 request.invalid"],
			[{ mac: phone.id, device: device.id }, "404 device.not_found"],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await refusal(await ada.ask("POST", "/removals", { ask: madeId(), ...body }))).toBe(
				code,
			);
		}
	});

	it.each([
		["from one Mac", true],
		["from every Mac", false],
	])(
		"%s may be of 50 devices never registered, however often, and that never stops a registered one's",
		async (_where, isOfOne) => {
			const { ada, device, phone } = await household();
			const off = isOfOne ? { mac: device.id } : {};
			// One of the person's own takes nobody's place among the 50.
			await ada.remove({ mac: device.id, device: phone.id });
			const strangers = Array.from({ length: 50 }, stranger);

			for (const each of [...strangers.slice(0, 10), ...strangers]) {
				// oxlint-disable-next-line no-await-in-loop -- one after another
				expect((await ada.remove({ ...off, device: each })).orders).toHaveLength(1);
			}

			// They count together, whether a Mac was named for them or not.
			for (const named of [{}, { mac: device.id }]) {
				const more = { ask: madeId(), device: stranger(), ...named };
				// oxlint-disable-next-line no-await-in-loop -- one after another
				expect(await refusal(await ada.ask("POST", "/removals", more))).toBe("409 removals.full");
			}

			expect((await ada.remove({ ...off, device: strangers[0] ?? "" })).orders).toHaveLength(1);

			for (const named of [{ mac: device.id }, {}]) {
				// oxlint-disable-next-line no-await-in-loop -- as above
				expect((await ada.remove({ ...named, device: phone.id })).orders).toMatchObject([
					{ mac: device.id },
				]);
			}
		},
	);

	it("is held back by no other Mac's, where it is from one Mac alone", async () => {
		const { ada, device } = await household();
		const work = await ada.add("mac", "Work Mac");

		for (let n = 0; n < 50; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await ada.remove({ mac: device.id, device: stranger() });
		}

		const more = { ask: madeId(), device: stranger() };
		expect(await refusal(await ada.ask("POST", "/removals", more))).toBe("409 removals.full");
		expect((await ada.remove({ mac: work.id, device: stranger() })).orders).toHaveLength(1);
	});

	it("leaves room for 50 devices on their way out, and then no other is registered until one has gone", async () => {
		const { ada, device } = await household();

		for (let n = 0; n < 50; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another: ten at most are registered at once
			const { id } = await ada.add("phone", `Phone ${n}`);
			// oxlint-disable-next-line no-await-in-loop -- as above
			await ada.remove({ device: id });
		}

		const more = await newDevice("phone", "One more");
		expect(await refusal(await ada.register(more))).toBe("409 devices.leaving");

		// Nobody has still to answer for them once the Mac that didn't is removed.
		await ada.remove({ device: device.id });
		expect((await ada.register(more)).status).toBe(200);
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
			// The other Mac never answers, and what waits for it is capped: so each is asked of this one alone.
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await ada.remove({ mac: device.id, device: stranger() });
			// oxlint-disable-next-line no-await-in-loop -- as above
			const removal = removalIn(await line.take());
			// oxlint-disable-next-line no-await-in-loop -- as above
			line.say(await removedFor(mac, removal, [], seen, n === 0 ? undefined : seen));
			// oxlint-disable-next-line no-await-in-loop -- as above
			await line.take();
			finished.push(removal.order);

			if (n === 0) {
				// oxlint-disable-next-line no-await-in-loop -- as above
				await ada.remove({ mac: off.id, device: stranger() });
			}
		}

		const { removals } = await ada.devices();
		const answered = removals.filter((one) => one.finished !== undefined).map(({ id }) => id);

		expect(answered.toSorted()).toEqual(finished.slice(2).toSorted());
		expect(removals.filter((one) => one.finished === undefined)).toMatchObject([{ mac: off.id }]);
	});

	it.each([
		["of signs outside the first plane", "\u{1F511}"],
		["of a letter and its accent in one", "\u00E9"],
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
			const removal = removalIn(await line.take());
			// oxlint-disable-next-line no-await-in-loop -- as above
			line.say(await removedFor(mac, removal, [named], await mac.seen(1)));
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(closes ? await line.closed : await line.take()).toEqual(
				closes ? 4005 : { type: "seen" },
			);
		}

		const [kept] = (await ada.devices()).removals;
		expect((await answerTo(ada, kept?.id)).out).toEqual([{ id: phone.id, name: longest.name }]);
	});

	it.each([
		["nothing", ""],
		["half a letter", "\ud800"],
		["half a letter within others", "Ada\udc00's phone"],
		["a control character", "a\u0000b"],
		["a line break", "a\nb"],
		["a line separator", "a\u2028b"],
	])("can't be answered with a name that no device could have: %s", async (_what, name) => {
		const { ada, device, phone, mac } = await household();
		await ada.remove({ device: phone.id });
		const line = await mac.connect();
		await line.take();
		const removal = removalIn(await line.take());
		line.say(await removedFor(mac, removal, [{ ...phone, name }], await mac.seen(1)));

		expect(await line.closed).toBe(4005);
		const { removals } = await ada.devices();
		expect(removals).toMatchObject([{ id: removal.order, mac: device.id }]);
		expect(removals[0]?.finished).toBeUndefined();
	});

	it("that shut somebody out isn't pushed out by any number that shut out nobody", async () => {
		const { ada, device, phone, mac } = await household();
		const line = await mac.connect();
		await line.take();
		const seen = await mac.seen(1);
		await ada.remove({ device: phone.id });
		const first = removalIn(await line.take());
		const own = first.order;
		line.say(await removedFor(mac, first, [phone], seen));
		await line.take();

		const answerNext = async (out: ReadonlyArray<Device> = []) => {
			moveOn(ada.store, 1000);
			const removal = removalIn(await line.take());
			line.say(await removedFor(mac, removal, out, seen, seen));
			await line.take();

			return removal.order;
		};

		// More of them than the newest 10 that a Mac keeps in any case.
		const named = [own];

		for (let n = 0; n < 11; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await ada.remove({ mac: device.id, device: stranger() });
			// oxlint-disable-next-line no-await-in-loop -- as above
			named.push(await answerNext([phone]));
		}

		const entries: Array<string> = [];

		for (let n = 0; n < 102; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await ada.remove({ mac: device.id, device: stranger() });
			// oxlint-disable-next-line no-await-in-loop -- as above
			entries.push(await answerNext());
		}

		const kept = async () => (await ada.devices()).removals.map(({ id }) => id);
		expect(await kept()).toEqual([...named, ...entries.slice(2)]);

		// Phones of a thief's own, each registered and then removed, are as little.
		const phones: Array<string> = [];

		for (let n = 0; n < 100; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const theirs = await ada.add("phone", "Phone");
			// oxlint-disable-next-line no-await-in-loop -- as above
			await ada.remove({ device: theirs.id });
			// oxlint-disable-next-line no-await-in-loop -- as above
			phones.push(await answerNext());
		}

		expect(await kept()).toEqual([...named, ...phones]);
		expect((await answerTo(ada, own)).out).toEqual([{ id: phone.id, name: phone.name }]);
	});

	it("that shut somebody out is among its Mac's newest 10, whatever another Mac says it shut out", async () => {
		const { ada, device, phone } = await household();
		const theirs = await ada.add("mac", "A thief's Mac");

		/** A Mac that answers the next removal it is sent by naming whoever it likes, or nobody. */
		const naming = async (of: Device) => {
			const mac = macOn(ada, of);
			const line = await mac.connect();
			await line.take();
			let held: Seen | undefined;

			return async (names = true) => {
				moveOn(ada.store, 1000);
				const removal = removalIn(await line.take());
				const seen = await mac.seen((held?.number ?? 0) + 1);
				const out = names ? [{ ...phone, name: `${of.name} ${seen.number}` }] : [];
				line.say(await removedFor(mac, removal, out, seen, held));
				await line.take();
				held = seen;

				return removal.order;
			};
		};

		const finishes = async (of: Device, next: () => Promise<string>, times: number) => {
			const orders: Array<string> = [];

			for (let n = 0; n < times; n += 1) {
				// oxlint-disable-next-line no-await-in-loop -- one after another
				await ada.remove({ mac: of.id, device: stranger() });
				// oxlint-disable-next-line no-await-in-loop -- as above
				orders.push(await next());
			}

			return orders;
		};

		const kept = async () => (await ada.devices()).removals;
		const answers = await naming(device);
		const own = await finishes(device, answers, 12);
		// As many again that shut out nobody take no part of its share.
		const quiet = await finishes(device, async () => answers(false), 12);
		const oldest = (await kept()).find(({ id }) => id === own[2]);
		const thief = await naming(theirs);
		const made = await finishes(theirs, thief, 101);

		expect((await kept()).map(({ id }) => id)).toEqual([
			...own.slice(2),
			...quiet,
			...made.slice(1),
		]);
		expect((await kept()).find(({ id }) => id === own[2])).toEqual(oldest);
		expect(oldest?.finished?.out).toBe(1);

		// One that was removed and came back has the one share still, and one that was only removed has none.
		await ada.remove({ device: device.id });
		expect((await ada.register(device)).status).toBe(200);
		made.push(await thief());
		expect((await kept()).map(({ id }) => id)).toEqual([
			...own.slice(2),
			...quiet,
			...made.slice(2),
		]);

		await ada.remove({ device: device.id });
		made.push(await thief());
		expect((await kept()).map(({ id }) => id)).toEqual([...quiet, ...made.slice(3)]);
		// Those that shut out nobody are still kept, and so is what they are checked with.
		expect((await answerTo(ada, quiet[0])).proof?.machine).toBe(machineOf(device).public);
	}, 60_000);

	it("goes out with every other in one small answer, though each is as long as one may be", async () => {
		const { ada } = await household();

		for (let n = 1; n < 10; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await ada.add("mac", `Mac ${n}`);
		}

		const macs = (await ada.devices()).devices.filter(({ kind }) => kind === "mac");
		const { id } = await newKey();
		const out = Array.from({ length: 64 }, () => ({ id, name: "\u{1F511}".repeat(64) }));
		const { print, sig } = await macOn(ada, await newDevice("mac", "Mac")).seen(1);

		// The newest 100 of one Mac's, 10 of each of the others', and 100 that shut out nobody.
		await runInDurableObject(ada.stub(), (_store, { storage }) => {
			const add = (mac: string, whom: ReadonlyArray<object>, times: number) => {
				for (let n = 0; n < times; n += 1) {
					storage.sql.exec(
						`INSERT INTO orders (id, mac, ask, device, asked_at, answered_at, shut_out, seen_number, seen_print, seen_sig, signature)
						VALUES (?, ?, ?, ?, 1, ?, ?, 1, ?, ?, ?)`,
						madeId(),
						mac,
						madeId(),
						stranger(),
						Date.now(),
						JSON.stringify(whom),
						print,
						sig,
						sig,
					);
				}
			};

			for (const [n, mac] of macs.entries()) {
				add(mac.id, out, n === 0 ? 100 : 10);
			}

			add(macs[0]?.id ?? "", [], 100);
		});

		const response = await ada.ask("GET", "/devices", undefined, true);
		const text = await response.clone().text();
		const { removals }: Devices = await response.json();

		expect(response.status).toBe(200);
		expect(removals).toHaveLength(290);
		expect(removals.filter(({ finished }) => finished?.out === 64)).toHaveLength(190);
		expect(text.length).toBeLessThan(100_000);
	}, 60_000);

	it("is listed for 30 days once it is finished", async () => {
		const { ada, phone, mac } = await household();
		await ada.remove({ device: phone.id });
		const line = await mac.connect();
		await line.take();
		const removal = removalIn(await line.take());
		line.say(await removedFor(mac, removal, [phone], await mac.seen(1)));
		await line.take();
		await until(async () => (await ada.devices()).removals[0]?.finished !== undefined);
		moveOn(ada.store, 29 * 86_400_000);
		await ada.alarm();
		expect((await ada.devices()).removals).toHaveLength(1);
		moveOn(ada.store, 2 * 86_400_000);
		await ada.alarm();
		expect((await ada.devices()).removals).toEqual([]);
	});
});
