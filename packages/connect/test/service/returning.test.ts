// A Mac that comes back: started again, asleep, restored from a backup, removed, registered again, or
// told something its service shouldn't say. Its door opens only once it can't have missed a removal.
import { describe, expect, it } from "vitest";
import type { Device as Listed, Seen } from "../../src/contract/index.ts";
import { Between, madeId } from "../devices/between.ts";
import { machineOf, newDevice, statementOf } from "../devices/device.ts";
import {
	entryOf,
	Keeper,
	macAtHome,
	macWithPhone,
	newPhone,
	pair,
	reallyHome,
	soon,
	targetOf,
} from "../devices/household.ts";
import { b64u, newKey, randomBytes } from "../devices/keys.ts";
import { Time } from "../devices/lines.ts";
import type { Wire } from "../devices/lines.ts";
import { Mac } from "../devices/mac.ts";
import { signGrant } from "../devices/phone.ts";
import type { Phone } from "../devices/phone.ts";
import type { Answered } from "../devices/pairing.ts";
import { readFromMac } from "../devices/messages.ts";
import type { FromService } from "../devices/messages.ts";
import { onBytes, removedBytes, seenBytes, verified } from "../devices/signed.ts";
import type { Entry } from "../devices/signed.ts";
import { ProtectedStorage } from "../devices/stored.ts";
import type { Item } from "../devices/stored.ts";
import { through } from "../devices/through.ts";
import { newPerson, until } from "./service.ts";

const give = async (wire: Wire, message: FromService) =>
	wire.give({ said: JSON.stringify(message) });

/** The `seen` an honest service holds. */
const heldBy = ({ held }: Keeper): Seen => {
	if (held === undefined) {
		throw new Error("It holds none.");
	}

	return held;
};

/** A Mac as the service lists it to its own app. */
const listing = ({ id, name, device }: Mac, pass: string): Listed => ({
	id,
	name,
	kind: "mac",
	keys: statementOf(device, "holder").keys,
	registeredAt: new Date(0).toISOString(),
	leaving: false,
	mac: { presence: "offline", pass },
});

/** Every item the Mac wrote since `from` items were written. */
const writtenSince = ({ storage }: Mac, from: number): ReadonlyArray<Item> =>
	// oxlint-disable-next-line typescript/no-unsafe-return -- what the storage wrote, from an `Item`
	storage.written.slice(from).map((item) => JSON.parse(item));

const item = ({ storage }: Mac): Item => {
	const now = storage.read();

	if (now === undefined) {
		throw new Error("Nothing is stored.");
	}

	return now;
};

/** A `seen` of a Mac's, of any version. */
const seenBy = async (mac: Mac, number: number, print = b64u(randomBytes(32))): Promise<Seen> => ({
	number,
	print,
	sig: await machineOf(mac.device).sign(seenBytes(number, print)),
});

/** A tick of everything that is ready to run. */
const settle = async () => {
	for (let n = 0; n < 5; n += 1) {
		// oxlint-disable-next-line no-await-in-loop -- one after another
		await new Promise((resolve) => {
			setTimeout(resolve, 1);
		});
	}
};

/** Moves the Mac's clocks on to its next try, once it waits to make one. */
const nextTry = async (time: Time, millis = 1000) => {
	await until(async () => time.isDue(millis));
	time.pass(millis);
};

describe("registering", () => {
	it("empties the list and those shut out before anything is signed, in the write that expects an empty `seen`", async () => {
		const { between, time, mac, phone, wire } = await macWithPhone();
		const tablet = await newPhone(between, time, "Tablet");
		await pair(phone, tablet, [await targetOf(phone, mac)]);
		await mac.remove(entryOf(mac, phone.device).entry);
		await pair(mac, phone, [mac]);

		expect([mac.listed.length, mac.shutOut.length]).toEqual([1, 1]);

		// Removed, with the phone's own removal still waiting for it, which the service then forgets.
		await wire.give({ closed: 4006 });
		const from = mac.storage.written.length;
		const atSigning: Array<Item> = [];

		between.answerRegistration = () => {
			atSigning.push(item(mac));

			return { silent: true };
		};

		expect(await mac.turnOn()).toBe("silence");
		expect(atSigning).toMatchObject([{ listed: [], shutOut: [], expecting: item(mac).number }]);

		const [first] = writtenSince(mac, from);

		expect(first).toMatchObject({ listed: [], shutOut: [], expecting: first?.number });
		expect(mac.storage.written.slice(from).join("")).not.toContain(phone.device.id);
	});

	it("is sent again as it was when its answer was lost, and dropped once it is answered", async () => {
		const { between, mac, wire } = await macAtHome();
		await wire.give({ closed: 4006 });
		between.registrations.length = 0;
		between.answerRegistration = () => ({ silent: true });
		await mac.turnOn();
		await mac.turnOn();
		between.answerRegistration = () => ({ status: 403, code: "auth.not_allowed" });
		await mac.turnOn();
		await mac.turnOn();
		const [one, two, three, four] = between.registrations.map((sent) => JSON.stringify(sent));

		expect([two, three]).toEqual([one, one]);
		expect(four).not.toBe(one);
	});

	it("is all it says to the service until that is answered", async () => {
		const { between, time, mac, wire, keeper } = await macAtHome();
		await wire.give({ closed: 1011 });
		await nextTry(time);
		(await between.call()).refuse(401, "mac.unknown");
		await until(async () => time.isDue(4000));
		const answer = Promise.withResolvers<void>();
		const asked = Promise.withResolvers<void>();

		between.answerRegistration = async () => {
			asked.resolve();
			await answer.promise;

			return { done: true, pass: between.pass };
		};

		const on = mac.turnOn();
		await asked.promise;
		time.pass(300_000);
		await settle();
		expect(between.calls).toBe(0);
		answer.resolve();
		keeper.held = undefined;
		await keeper.serve(await between.call());
		expect(await on).toBe("known");
	});

	it("removes what the service has under this Mac's id first, when it says there is one", async () => {
		const { between, mac, wire, keeper } = await macAtHome();
		await wire.give({ closed: 4006 });
		keeper.held = undefined;
		between.answerRegistration = () =>
			between.removed.length === 0
				? { status: 409, code: "device.exists" }
				: { done: true, pass: between.pass };
		const on = mac.turnOn();
		await keeper.serve(await soon(between.call()));

		expect(await on).toBe("known");
		expect(between.removed).toEqual([mac.id]);
	});

	it("is followed by the same `state` twice, and adds no device before its `seen` has come back", async () => {
		const { between, time, mac, wire } = await macAtHome();
		await wire.give({ closed: 4006 });
		const on = mac.turnOn();
		const call = await between.call();
		const again = call.take();
		await give(again, { type: "seen", waiting: 0 });
		await on;

		expect(again.said).toHaveLength(2);
		expect(again.said[1]).toBe(again.said[0]);

		const { seen, held } = readFromMac(again.said[0] ?? "");

		expect(held).toBeUndefined();
		expect(seen.number).toBe(item(mac).number);

		const phone = await newPhone(between, time);
		const tooSoon = await pair(mac, phone, [mac]);

		expect(tooSoon.held.answers).toEqual(["the service hasn't given our `seen` back"]);
		await give(again, { type: "seen" });
		expect((await pair(mac, phone, [mac])).held.kept).toBe(false);
		await give(again, { type: "seen", seen });
		expect((await pair(mac, phone, [mac])).held.kept).toBe(true);
	});

	it("isn't over when the service gives back a `seen` from before it", async () => {
		const { between, mac, wire, keeper } = await macAtHome();
		const old = heldBy(keeper);
		await wire.give({ closed: 4006 });
		const on = mac.turnOn();
		const again = (await between.call()).take();
		await give(again, { type: "seen", seen: old, waiting: 0 });
		await on;

		expect(item(mac).expecting).toBeDefined();
	});
});

describe("turning Connect on", () => {
	it("takes this Mac's approval key, over a number used once, its service's address and the store", async () => {
		const { between, mac } = await macAtHome();
		await mac.turnOff();
		const before = mac.storage.copy();
		const { approval, person } = mac.device;
		const { address, store } = between;
		const number = mac.freshNumber();
		const good = onBytes(mac.id, number, address, store);

		expect(await soon(mac.turnOnWith(number, await person.sign(good)))).toBe("not approved");
		expect(await soon(mac.turnOnWith(number, await approval.sign(good)))).toBe("not approved");

		const { id } = await newKey();

		for (const bytes of [
			(other: string) => onBytes(id, other, address, store),
			(other: string) => onBytes(mac.id, other, "https://example.com", store),
			(other: string) => onBytes(mac.id, other, address, "0".repeat(64)),
		]) {
			const other = mac.freshNumber();
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const answer = await soon(mac.turnOnWith(other, await approval.sign(bytes(other))));

			expect(answer).toBe("not approved");
		}

		expect(mac.storage.copy()).toBe(before);
		expect(between.calls).toBe(0);
	});

	it("or off is a new version, which the service has before the connection closes", async () => {
		const { between, mac, wire, keeper } = await macWithPhone();
		const { number, print, listed } = item(mac);
		await mac.turnOff();

		expect(item(mac)).toMatchObject({ number: number + 1, on: false, listed });
		expect(item(mac).print).not.toBe(print);
		expect(wire.over).toBe(true);
		expect(keeper.held?.print).toBe(item(mac).print);

		const off = mac.storage.copy();
		await mac.turnOff();
		expect(mac.storage.copy()).toBe(off);

		const on = mac.turnOn();
		await keeper.serve(await between.call());
		await on;
		expect(item(mac)).toMatchObject({ number: number + 2, on: true, listed });
	});

	it("isn't undone by a paused copy of the daemon that had read it as on", async () => {
		const { mac } = await macWithPhone();
		const paused = item(mac);
		await mac.turnOff();
		const off = mac.storage.copy();

		expect(mac.storage.write(paused.stamp, paused)).toBe(false);
		expect(mac.storage.copy()).toBe(off);
	});

	it("isn't undone by an older stored item that says it is on", async () => {
		const { between, mac, keeper, phone } = await macWithPhone();
		const on = mac.storage.copy();
		await mac.turnOff();
		mac.storage.putBack(on);
		const again = mac.restarted();
		const starting = again.start();
		await keeper.serve(await between.call());
		await starting;

		expect([again.on, again.door, again.listed]).toEqual([false, "closed", []]);
		expect(await phone.reach(again)).toEqual({ why: "closed" });
	});
});

/** A Mac whose list had a phone on it, the list from then, and the phone removed since. */
const restored = async () => {
	const home = await macWithPhone();
	const old = home.mac.storage.copy();
	await home.mac.remove(entryOf(home.mac, home.phone.device).entry);
	await home.wire.quiet();

	return { ...home, old };
};

/** One more change to a list, by this Mac's own app. */
const raiseOrLower = async (mac: Mac, held: Entry) => {
	if (held.agents !== "no") {
		return mac.lower(held.entry, "no");
	}

	const number = mac.freshNumber();
	const entry: Entry = { ...held, agents: "read", agentsBy: "this-mac" };

	return mac.grant(entry, number, await signGrant(mac.device, mac.id, number, entry, ""));
};

describe("an old list put back", () => {
	it("is caught while the daemon runs, at the door's next use", async () => {
		const { mac, phone, old } = await restored();
		mac.storage.putBack(old);

		expect(await phone.reach(mac)).toEqual({ why: "closed" });
		expect([mac.on, mac.listed]).toEqual([false, []]);
	});

	it("is caught after a restart by the service's `seen`, and emptied and turned off in one write", async () => {
		const { between, keeper, mac, phone, old } = await restored();
		mac.storage.putBack(old);
		const again = mac.restarted();
		const from = again.storage.written.length;
		const starting = again.start();

		expect(await phone.reach(again)).toEqual({ why: "waiting" });

		await keeper.serve(await between.call());
		await starting;

		expect(writtenSince(again, from)).toMatchObject([{ listed: [], shutOut: [], on: false }]);

		// A restart straight after doesn't bring it back.
		const later = again.restarted();

		expect([later.on, later.listed, later.door]).toEqual([false, [], "closed"]);
	});

	it("is caught after one more change to it, and when a device has the newer `seen`", async () => {
		const { between, time, keeper, mac, phone, old } = await restored();
		await pair(mac, phone, [mac]);
		await phone.reach(mac);
		const given = phone.macs.seenOf(mac.id);
		mac.storage.putBack(old);

		// The old list goes on by itself, with a service that says nothing of it.
		const strayed = mac.restarted();
		const starting = strayed.start();
		time.pass(10_000);
		await starting;
		await pair(strayed, await newPhone(between, time, "Tablet"), [strayed]);

		expect(strayed.listed).toHaveLength(2);
		expect(await strayed.knock(phone.device.person.public, given)).toEqual({ why: "closed" });
		expect([strayed.on, strayed.listed]).toEqual([false, []]);
		expect(keeper.held).toBeDefined();
	});

	it("shows itself to a newer device that isn't on it, as it is told so with this Mac's `seen`", async () => {
		const { between, time, mac, old } = await restored();
		const tablet = await newPhone(between, time, "Tablet");
		await pair(mac, tablet, [mac]);
		await tablet.reach(mac);
		const last = tablet.macs.seenOf(mac.id);
		mac.storage.putBack(old);
		const strayed = mac.restarted();
		const starting = strayed.start();
		time.pass(10_000);
		await starting;

		expect(await tablet.reach(strayed)).toEqual({ why: "it uses an old list" });
		expect(tablet.macs.seenOf(mac.id)).toBe(last);
	});

	it.each([0, 3])(
		"lets the Mac come back with an empty list and stay on, after %i more changes to it",
		async (changes) => {
			const { between, keeper, mac, phone, old } = await restored();
			const held = keeper.held;
			mac.storage.putBack(old);
			const strayed = mac.restarted();

			for (let n = 0; n < changes; n += 1) {
				// oxlint-disable-next-line no-await-in-loop -- one after another
				await raiseOrLower(strayed, entryOf(strayed, phone.device));
			}

			const starting = strayed.start();
			const { number } = item(strayed);
			await keeper.serve(await between.call());
			await starting;

			expect(strayed.on).toBe(false);
			expect(item(strayed).number).toBe(Math.max(number, held?.number ?? 0) + 1);

			// Whichever `seen` it is given next: the one from before, or the one it was emptied with.
			for (const given of [held, keeper.held]) {
				const next = new Keeper();
				next.held = given;
				const on = strayed.turnOn();
				// oxlint-disable-next-line no-await-in-loop -- one after another
				await next.serve(await between.call());
				// oxlint-disable-next-line no-await-in-loop -- as above
				expect(await on).toBe("known");
				expect([strayed.on, strayed.door, strayed.listed]).toEqual([true, "open", []]);
				// oxlint-disable-next-line no-await-in-loop -- as above
				await strayed.turnOff();
			}

			// The same old list, put back once more, is still caught.
			strayed.storage.putBack(old);
			const once = strayed.restarted();
			const last = once.start();
			await keeper.serve(await between.call());
			await last;
			expect([once.on, once.listed]).toEqual([false, []]);
		},
	);

	it("isn't what a newer list is, made by another copy of the daemon", async () => {
		const { mac, phone } = await macWithPhone();
		const second = new Mac({ ...mac.setup, storage: mac.storage });
		await second.lower(entryOf(mac, phone.device).entry, "no");
		await second.clear();
		await settle();

		expect(await phone.reach(mac)).toEqual({ why: "not listed" });
		expect(mac.on).toBe(true);
	});

	it("isn't made of a `seen` with a bad signature, so nobody can turn Connect off with one", async () => {
		const { mac, phone, wire } = await macWithPhone();
		const before = mac.storage.copy();
		const good = await seenBy(mac, 99);
		const forged = { ...good, sig: await (await newKey()).sign(seenBytes(99, good.print)) };
		await give(wire, { type: "seen", seen: forged });

		expect(await mac.knock(phone.device.person.public, forged)).toHaveProperty("seen");
		expect(mac.storage.copy()).toBe(before);
	});

	it("is never answered by a new list, when storage can't be read: nothing passes meanwhile", async () => {
		const { mac, phone } = await macWithPhone();
		const open = await phone.reach(mac);

		if (!("visit" in open)) {
			throw new Error(open.why);
		}

		const before = mac.storage.copy();
		mac.storage.readable = false;

		expect(await open.visit.send()).toBe(false);
		expect(await open.visit.ask(async () => "done")).toBe("storage can't be read");
		expect(await mac.turnOn()).toBe("storage can't be read");
		await mac.clear();
		mac.storage.readable = true;
		expect(mac.storage.copy()).toBe(before);
	});
});

describe("a list that is gone while the daemon runs", () => {
	it("isn't taken for a Mac that never had one, as it looks the same as one that can't be read", async () => {
		const { mac, phone } = await macWithPhone();
		const from = mac.storage.written.length;
		mac.storage.lose();

		expect(await phone.reach(mac)).not.toHaveProperty("visit");
		expect(await soon(mac.turnOn())).toBe("storage can't be read");
		expect(mac.storage.written).toHaveLength(from);
	});
});

describe("a Mac the service doesn't know", () => {
	it.each([
		[401, "mac.unknown"],
		[410, "account.deleted"],
		[404, "not_found"],
	])(
		"closes its door at the first %i %s, writes it down, and remembers it",
		async (status, code) => {
			const { between, time, mac, phone, wire } = await macWithPhone();
			const open = await phone.reach(mac);
			await wire.give({ closed: 1011 });
			await nextTry(time);
			const { number } = item(mac);
			(await between.call()).refuse(status, code);
			await expect.poll(() => mac.refused).toBe(true);

			expect([mac.on, mac.door]).toEqual([true, "closed"]);
			expect("visit" in open && open.visit.isOpen()).toBe(false);
			expect(item(mac).number).toBe(number + 1);

			// Neither silence nor a restart opens it.
			time.pass(10_000);
			await settle();
			expect(mac.door).toBe("closed");

			const again = mac.restarted();
			const starting = again.start();
			time.pass(10_000);
			await starting;
			expect([again.on, again.refused, again.door]).toEqual([true, true, "closed"]);
			expect(await phone.reach(again)).toEqual({ why: "closed" });
		},
	);

	it("opens its door again once a later try is accepted", async () => {
		const { between, time, keeper, mac, phone, wire } = await macWithPhone();
		await wire.give({ closed: 1011 });
		await nextTry(time);
		(await between.call()).refuse(401, "mac.unknown");
		await expect.poll(() => mac.refused).toBe(true);
		await nextTry(time, 4000);
		await keeper.serve(await between.call());

		expect([mac.refused, mac.door]).toEqual([false, "open"]);
		expect(await phone.reach(mac)).toHaveProperty("visit");
	});

	it("tries again, waiting longer each time, and turns Connect off after an hour awake", async () => {
		const { between, time, mac, wire } = await macAtHome();
		await wire.give({ closed: 1011 });
		const at: Array<number> = [];

		while (mac.on && at.length < 100) {
			time.pass(500);
			// oxlint-disable-next-line no-await-in-loop -- one try after another
			await settle();

			if (between.calls > 0) {
				at.push(time.awake());
				// oxlint-disable-next-line no-await-in-loop -- as above
				(await between.call()).refuse(401, "mac.unknown");
				// oxlint-disable-next-line no-await-in-loop -- as above
				await settle();
			} else if (at.length > 4) {
				time.pass(60_000);
			}
		}

		const waits = at.slice(1, 5).map((each, n) => each - (at[n] ?? 0));

		expect(waits).toEqual(waits.toSorted((a, b) => a - b));
		expect(new Set(waits).size).toBe(4);
		expect((at.at(-1) ?? 0) - (at[0] ?? 0)).toBeGreaterThanOrEqual(3_600_000);
		expect((at.at(-2) ?? 0) - (at[0] ?? 0)).toBeLessThan(3_600_000);
		expect([mac.on, mac.refused]).toEqual([false, true]);
	});

	it("turns Connect off and writes that it was refused in one write, when closed with 4006", async () => {
		const { between, time, mac, phone, wire } = await macWithPhone();
		const from = mac.storage.written.length;
		await wire.give({ closed: 4006 });
		await expect.poll(() => mac.refused).toBe(true);

		expect(writtenSince(mac, from)).toMatchObject([{ on: false, refused: true }]);
		expect(mac.door).toBe("closed");
		time.pass(3_600_000);
		await settle();
		expect(between.calls).toBe(0);

		const again = mac.restarted();
		await again.start();
		expect([again.on, again.refused]).toEqual([false, true]);
		expect(await phone.reach(again)).toEqual({ why: "closed" });
	});

	it("counts an empty `seen` it didn't expect the same: it says nothing, and closes", async () => {
		const { between, time, mac, phone, wire } = await macWithPhone();
		await wire.give({ closed: 1011 });
		await nextTry(time);
		const next = (await between.call()).take();
		await give(next, { type: "seen", waiting: 0 });

		expect(next.over).toBe(true);
		expect(next.said).toEqual([]);
		await expect.poll(() => mac.refused).toBe(true);
		expect(await phone.reach(mac)).toEqual({ why: "closed" });
	});

	it("never has its empty `seen` expected because an old list was put back", async () => {
		const { mac } = await macWithPhone();

		const listed = mac.storage.written.filter(
			(one) => one.includes('"expecting"') && !one.includes('"listed":[]'),
		);

		expect(listed).toEqual([]);
	});
});

/** A Mac with a phone, its daemon started again and its service not yet answering. */
const beingAsked = async () => {
	const home = await macWithPhone();
	const mac = home.mac.restarted();
	const asked = mac.start();

	return { ...home, mac, asked, call: await home.between.call() };
};

describe("the door", () => {
	it("waits until the first `seen` has come and every order it said waits is carried out", async () => {
		const { mac, phone, call, keeper } = await beingAsked();
		const wire = call.take();
		await give(wire, { type: "seen", seen: heldBy(keeper), waiting: 2 });

		expect(mac.door).toBe("waiting");
		expect(await phone.reach(mac)).toEqual({ why: "waiting" });

		// The same order twice is one.
		const order = { type: "removal", order: madeId(), device: (await newKey()).id } as const;
		await give(wire, order);
		await give(wire, order);
		expect(mac.door).toBe("waiting");
		await give(wire, { type: "removal", order: madeId(), device: phone.device.id });
		expect(mac.door).toBe("open");
		expect(await phone.reach(mac)).toEqual({ why: "not listed" });
	});

	it("stays closed when the first `seen` doesn't say how many wait", async () => {
		const { mac, phone, call, keeper, time } = await beingAsked();
		const wire = call.take();
		await give(wire, { type: "seen", seen: heldBy(keeper) });
		expect(wire.over).toBe(true);
		time.pass(10_000);
		await settle();

		// It is badly formed, and still an answer, so it is no silence either.
		expect(mac.door).toBe("waiting");
		expect(await phone.reach(mac)).toEqual({ why: "waiting" });
	});

	it("does nothing that comes before the first `seen`", async () => {
		const { mac, phone, call } = await beingAsked();
		const wire = call.take();
		await give(wire, { type: "removal", order: madeId(), device: phone.device.id });

		expect(wire.said).toEqual([]);
		expect(mac.listed).toHaveLength(1);
	});

	it("opens after 10 seconds with no answer, or only a 5xx or a connection that closed at once", async () => {
		const { mac, asked, call, between, time } = await beingAsked();
		call.refuse(503, "retry_later");
		await nextTry(time);
		await (await between.call()).take().give({ closed: 1011 });
		time.pass(8999);
		await settle();
		expect(mac.door).toBe("waiting");
		time.pass(1);
		expect(await asked).toBe("silence");
		expect(mac.door).toBe("open");
	});

	it.each([
		[429, "rate.limited"],
		[403, "forbidden"],
		[401, "signature.invalid"],
		// What stands in front of the service names no code, so a 401 or 404 of its is no word on this Mac.
		[401, ""],
		[404, ""],
	])("stays closed after a %i %s, and the Mac says why", async (status, code) => {
		const { mac, asked, call, time } = await beingAsked();
		call.refuse(status, code);

		expect(await soon(asked)).toBe("another answer");
		time.pass(10_000);
		await settle();
		expect(mac.door).toBe("waiting");
		expect(mac.why).toContain(String(status));
		expect([mac.on, mac.refused]).toEqual([true, false]);
	});

	it("opens on silence after such an answer, counted from a later try that gets none at all", async () => {
		const { mac, call, between, time } = await beingAsked();
		call.refuse(429, "rate.limited");
		await nextTry(time);
		await soon(between.call());
		time.pass(9999);
		await settle();
		expect(mac.door).toBe("waiting");
		time.pass(1);
		await settle();
		expect(mac.door).toBe("open");
	});

	it.each([
		[429, "rate.limited"],
		[403, ""],
	])("that silence opened stays open after a %i", async (status, code) => {
		const { mac, phone, call, time } = await beingAsked();
		time.pass(10_000);
		await expect.poll(() => mac.door).toBe("open");
		call.refuse(status, code);
		await settle();

		expect(mac.door).toBe("open");
		expect(await phone.reach(mac)).toHaveProperty("visit");
	});

	it("that silence opened shuts when the service says a removal waits", async () => {
		const { mac, phone, call, time, keeper } = await beingAsked();
		time.pass(10_000);
		await expect.poll(() => mac.door).toBe("open");
		const open = await phone.reach(mac);
		const wire = call.take();
		await give(wire, { type: "seen", seen: heldBy(keeper), waiting: 1 });

		expect(mac.door).toBe("waiting");
		const sent = "visit" in open && open.visit.send();
		await give(wire, { type: "removal", order: madeId(), device: phone.device.id });
		expect(await sent).toBe(false);
		expect(mac.door).toBe("open");
	});

	it("that silence opened shuts at a first `seen` this Mac never signed, until a good one", async () => {
		const { mac, phone, call, time, between, keeper } = await beingAsked();
		time.pass(10_000);
		await expect.poll(() => mac.door).toBe("open");
		const { number, print } = heldBy(keeper);
		const sig = await (await newKey()).sign(seenBytes(number, print));
		const wire = call.take();
		await give(wire, { type: "seen", seen: { number, print, sig }, waiting: 0 });

		expect(mac.door).toBe("waiting");
		expect(wire.said).toEqual([]);

		// Silence doesn't open it from here on, on this connection or a later one.
		await wire.give({ closed: 1006 });
		mac.reconnect();
		const next = await soon(between.call());
		time.pass(10_000);
		await settle();
		expect(mac.door).toBe("waiting");
		expect(await phone.reach(mac)).toEqual({ why: "waiting" });
		await keeper.serve(next);
		expect(mac.door).toBe("open");
	});

	it("shuts when the Mac is told it said too much, and only a good first `seen` opens it", async () => {
		const { mac, phone, wire, time, between, keeper } = await macWithPhone();
		await wire.give({ closed: 4009 });

		expect([mac.on, mac.door]).toEqual([true, "waiting"]);
		expect(mac.why).toContain("too much");
		await nextTry(time);
		const next = await soon(between.call());
		time.pass(10_000);
		await settle();
		mac.networkIs(false);
		mac.networkIs(true);
		const last = await soon(between.call());
		time.pass(10_000);
		await settle();
		expect(mac.door).toBe("waiting");
		expect(await phone.reach(mac)).toEqual({ why: "waiting" });
		next.refuse(503, "");
		await keeper.serve(last);
		expect(mac.door).toBe("open");
	});

	it.each([1011, 4005, 4009])(
		"has the Mac wait longer each time it is closed with %i",
		async (code) => {
			const { wire, time, between, keeper } = await macAtHome();
			const waits: Array<number> = [];
			let last = wire;

			for (let n = 0; n < 4; n += 1) {
				// oxlint-disable-next-line no-await-in-loop -- one connection after another
				await last.give({ closed: code });
				let waited = 0;

				while (between.calls === 0 && waited < 60_000) {
					time.pass(500);
					waited += 500;
					// oxlint-disable-next-line no-await-in-loop -- as above
					await settle();
				}

				waits.push(waited);
				// oxlint-disable-next-line no-await-in-loop -- as above
				last = await keeper.serve(await soon(between.call()));
			}

			expect(new Set(waits).size).toBe(4);
			expect(waits).toEqual(waits.toSorted((a, b) => a - b));
		},
	);

	it("counts those 10 seconds only while there is a network, from when it came back", async () => {
		const { mac, time, between } = await beingAsked();
		time.pass(9000);
		mac.networkIs(false);
		time.pass(60_000);
		await settle();
		expect(mac.door).toBe("waiting");
		mac.networkIs(true);
		await between.call();
		time.pass(9999);
		await settle();
		expect(mac.door).toBe("waiting");
		time.pass(1);
		await settle();
		expect(mac.door).toBe("open");
	});

	it("doesn't open by itself where the Mac had no network to ask over", async () => {
		const { mac: before, between, time, keeper } = await macWithPhone();
		const mac = before.restarted();
		mac.networkIs(false);
		void mac.start();
		time.pass(60_000);
		await settle();
		expect(mac.door).toBe("waiting");
		mac.networkIs(true);
		// The call from before there was one, and then the one that counts.
		(await between.call()).refuse(503, "retry_later");
		await keeper.serve(await soon(between.call()));
		expect(mac.door).toBe("open");
	});

	it("believes no first `seen` that was on its way while the Mac slept", async () => {
		const { mac, time, call, between, keeper } = await beingAsked();
		const wire = call.take();
		time.sleep(60_000);
		await give(wire, { type: "seen", seen: heldBy(keeper), waiting: 0 });

		expect([mac.door, wire.said, wire.over]).toEqual(["waiting", [], true]);
		await keeper.serve(await soon(between.call()));
		expect(mac.door).toBe("open");
	});

	it("waits again once two pings have no answer, on connections that are open too", async () => {
		const { mac, phone, wire, time, between, keeper } = await macWithPhone();
		const open = await phone.reach(mac);

		if (!("visit" in open)) {
			throw new Error(open.why);
		}

		time.pass(30_000);
		await settle();
		time.pass(30_000);
		await settle();
		time.pass(30_000);
		await settle();
		expect(mac.door).toBe("open");
		wire.answersPings = false;

		for (let n = 0; n < 2; n += 1) {
			time.pass(30_000);
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await settle();
			expect(mac.door).toBe("open");
		}

		time.pass(30_000);
		await settle();

		expect(mac.door).toBe("waiting");
		expect(open.visit.isOpen()).toBe(true);

		// A use waits with it, for 15 seconds at most, and a short break cuts nobody off.
		const asked = open.visit.ask(async () => "done");
		await nextTry(time);
		await keeper.serve(await between.call());

		expect(await asked).toBe("done");
		expect(open.visit.isOpen()).toBe(true);
	});

	it("cuts off a connection whose use has waited 15 seconds with it", async () => {
		const { mac, phone, time, between, call } = await beingAsked();
		// A device that had come in before, as the door opened for want of an answer.
		time.pass(10_000);
		await expect.poll(() => mac.door).toBe("open");
		const open = await phone.reach(mac);

		if (!("visit" in open)) {
			throw new Error(open.why);
		}

		call.refuse(503, "retry_later");
		time.sleep(60_000);
		let done = 0;

		const asked = open.visit.ask(async () => {
			done += 1;

			return "done";
		});

		(await between.call()).refuse(403, "forbidden");
		await settle();
		time.pass(14_999);
		await settle();
		expect(open.visit.isOpen()).toBe(true);
		time.pass(1);

		expect(await asked).toBe("waiting");
		expect([open.visit.isOpen(), done]).toEqual([false, 0]);
	});

	it("waits after sleep, on a new connection, and counts nothing that came on the old one", async () => {
		const { mac, phone, wire, time, between, keeper } = await macWithPhone();
		const open = await phone.reach(mac);

		if (!("visit" in open)) {
			throw new Error(open.why);
		}

		time.sleep(60_000);
		const order = { type: "removal", order: madeId(), device: phone.device.id } as const;
		keeper.orders = [order];

		// What it had been sent before it slept, with the door's first use after.
		await give(wire, { type: "seen", seen: heldBy(keeper), waiting: 0 });
		const asked = open.visit.ask(async () => "done");
		const sent = open.visit.send();
		const call = await soon(between.call());
		expect([mac.door, wire.over]).toEqual(["waiting", true]);

		await keeper.serve(call);
		expect(await asked).toBe("not listed");
		expect(await sent).toBe(false);
		expect(mac.listed).toEqual([]);
		expect(open.visit.isOpen()).toBe(false);
	});

	it("reads at each use that Connect is on, that the Mac wasn't refused, and that the key is listed", async () => {
		for (const change of [
			async (second: Mac) => second.turnOff(),
			async (second: Mac) => {
				const { stamp, ...rest } = item(second);
				second.storage.write(stamp, { ...rest, refused: true });
			},
			async (second: Mac) => second.clear(),
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const { mac, phone } = await macWithPhone();
			// oxlint-disable-next-line no-await-in-loop -- as above
			const open = await phone.reach(mac);
			// Another copy of the daemon, on the same storage, which this one isn't told of.
			// oxlint-disable-next-line no-await-in-loop -- as above
			await change(new Mac({ ...mac.setup, storage: mac.storage }));

			// oxlint-disable-next-line no-await-in-loop -- as above
			expect("visit" in open && (await open.visit.send())).toBe(false);
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await phone.reach(mac)).not.toHaveProperty("visit");
		}
	});
});

/** The Mac was told that one waits, and lost the service before it heard which. */
const toldOfOne = async () => {
	const home = await beingAsked();
	const wire = home.call.take();
	await give(wire, { type: "seen", seen: heldBy(home.keeper), waiting: 1 });

	const order = {
		type: "removal",
		order: madeId(),
		device: home.phone.device.id,
	} as const;

	return { ...home, wire, order };
};

describe("a removal that waits", () => {
	it("is stored, and keeps the door shut through a lost connection, silence and a restart", async () => {
		const { mac, phone, wire, time, between, keeper, order } = await toldOfOne();
		expect(item(mac).waits).toBe(true);
		await wire.give({ closed: 1006 });
		await nextTry(time);
		await soon(between.call());
		time.pass(10_000);
		await settle();
		expect(mac.door).toBe("waiting");
		expect(await phone.reach(mac)).toEqual({ why: "waiting" });

		const again = mac.restarted();
		const asked = again.start();
		const call = await soon(between.call());
		time.pass(10_000);
		expect(await soon(asked)).toBe("silence");
		expect(again.door).toBe("waiting");
		expect(again.why).toContain("removed");
		expect(await phone.reach(again)).toEqual({ why: "waiting" });

		keeper.orders = [order];
		await keeper.serve(call);
		expect([again.door, again.listed, item(again).waits]).toEqual(["open", [], false]);
	});

	it("is stored even where the `seen` that brought it isn't one of this Mac's", async () => {
		const { mac, call, keeper } = await beingAsked();
		const { number, print } = heldBy(keeper);
		const sig = await (await newKey()).sign(seenBytes(number, print));
		await give(call.take(), { type: "seen", seen: { number, print, sig }, waiting: 1 });

		expect([mac.door, item(mac).waits]).toEqual(["waiting", true]);
	});

	it("is held in memory from the moment it is heard, though it can't be stored", async () => {
		const { mac, phone, call, time, between, keeper } = await beingAsked();
		mac.storage.readable = false;
		await give(call.take(), { type: "seen", seen: heldBy(keeper), waiting: 1 });
		mac.storage.readable = true;
		mac.reconnect();
		await soon(between.call());
		time.pass(10_000);
		await settle();

		expect(item(mac).waits).toBe(false);
		expect(mac.door).toBe("waiting");
		expect(await phone.reach(mac)).toEqual({ why: "waiting" });
	});

	it("is over in the last order's own write, or in one just for it", async () => {
		const { mac, phone, call, keeper } = await beingAsked();
		const wire = call.take();
		await give(wire, { type: "seen", seen: heldBy(keeper), waiting: 2 });
		const from = mac.storage.written.length;
		await give(wire, { type: "removal", order: madeId(), device: (await newKey()).id });
		expect([mac.door, item(mac).waits]).toEqual(["waiting", true]);
		await give(wire, { type: "removal", order: madeId(), device: phone.device.id });

		expect(writtenSince(mac, from).map(({ listed, waits }) => [listed.length, waits])).toEqual([
			[1, true],
			[0, false],
		]);
		expect(mac.door).toBe("open");

		// One that changes nothing, and that this Mac has answered before.
		const { call: next, mac: other, keeper: its } = await beingAsked();
		const last = next.take();
		const order = { type: "removal", order: madeId(), device: (await newKey()).id } as const;
		await give(last, { type: "seen", seen: heldBy(its), waiting: 2 });
		await give(last, order);
		const { number } = item(other);
		await give(last, { ...order, order: madeId() });
		expect([other.door, item(other).waits, item(other).number]).toEqual(["open", false, number]);
	});

	it("isn't over before its write is, so the door stays shut where that fails", async () => {
		const { mac, phone, wire, time, between, keeper, order } = await toldOfOne();
		mac.storage.readable = false;
		await give(wire, order);
		mac.storage.readable = true;

		expect([mac.door, item(mac).waits]).toEqual(["waiting", true]);
		expect(await phone.reach(mac)).toEqual({ why: "waiting" });
		keeper.orders = [order];
		await nextTry(time);
		await keeper.serve(await soon(between.call()));
		expect([mac.door, mac.listed]).toEqual(["open", []]);
	});

	it("takes as many different orders on one connection, and not some on each of two", async () => {
		const { mac, phone, call, time, between, keeper } = await beingAsked();
		const first = call.take();
		await give(first, { type: "seen", seen: heldBy(keeper), waiting: 2 });
		await give(first, { type: "removal", order: madeId(), device: (await newKey()).id });
		await first.give({ closed: 1006 });
		await nextTry(time);
		const second = (await soon(between.call())).take();
		await give(second, { type: "seen", seen: heldBy(keeper), waiting: 2 });
		await give(second, { type: "removal", order: madeId(), device: (await newKey()).id });

		expect([mac.door, item(mac).waits]).toEqual(["waiting", true]);
		await give(second, { type: "removal", order: madeId(), device: phone.device.id });
		expect([mac.door, item(mac).waits]).toEqual(["open", false]);
	});

	it("is over when a later first `seen` that is accepted says none does, and only then", async () => {
		const { mac, wire, time, between, keeper } = await toldOfOne();
		await wire.give({ closed: 1006 });
		await nextTry(time);
		const { number, print } = heldBy(keeper);
		const sig = await (await newKey()).sign(seenBytes(number, print));
		const unsigned = (await soon(between.call())).take();
		await give(unsigned, { type: "seen", seen: { number, print, sig }, waiting: 0 });
		expect([mac.door, item(mac).waits]).toEqual(["waiting", true]);

		mac.reconnect();
		await keeper.serve(await soon(between.call()));
		expect([mac.door, item(mac).waits]).toEqual(["open", false]);
	});

	it("starts at any order that can't be stored, with the door open and none said to wait", async () => {
		const { mac, phone, wire, time, between, keeper } = await macWithPhone();
		const order = { type: "removal", order: madeId(), device: phone.device.id } as const;
		mac.storage.readable = false;
		await give(wire, order);
		mac.storage.readable = true;

		expect(mac.door).toBe("waiting");
		await nextTry(time);
		const call = await soon(between.call());
		time.pass(10_000);
		await settle();
		expect(mac.door).toBe("waiting");
		expect(await phone.reach(mac)).toEqual({ why: "waiting" });

		keeper.orders = [order];
		await keeper.serve(call);
		expect([mac.door, mac.listed]).toEqual(["open", []]);
	});

	it("is over when the person clears the list, as nobody is left on it", async () => {
		const { mac, wire, time, between } = await toldOfOne();
		await mac.clear();
		expect(item(mac)).toMatchObject({ listed: [], waits: false });
		await wire.give({ closed: 1006 });
		await nextTry(time);
		await soon(between.call());
		time.pass(10_000);
		await settle();

		expect(mac.door).toBe("open");
	});
});

describe("a change asked of a list that is behind", () => {
	it("isn't made, whatever it was: the list is emptied and Connect turned off", async () => {
		const changes: ReadonlyArray<
			readonly [string, (mac: Mac, entry: Entry, phone: Phone) => Promise<Answered | undefined>]
		> = [
			["removing", async (mac, { entry }) => mac.remove(entry)],
			["lowering", async (mac, { entry }) => mac.lower(entry, "no")],
			["turning on", async (mac) => mac.turnOn()],
			["clearing", async (mac) => mac.clear()],
			["turning off", async (mac) => mac.turnOff()],
			[
				"granting",
				async (mac, held) => {
					const number = mac.freshNumber();
					const entry: Entry = { ...held, agents: "read", agentsBy: "this-mac" };

					return mac.grant(entry, number, await signGrant(mac.device, mac.id, number, entry, ""));
				},
			],
			[
				"approving",
				async (mac, _held, phone) => {
					const { held } = await pair(mac, phone, [mac]);

					return held.answers[0];
				},
			],
		];

		for (const [name, change] of changes) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const { between, time, mac, phone } = await macWithPhone();
			const { listed } = mac;
			const old = mac.storage.copy();
			const [held] = listed;

			if (held === undefined) {
				throw new Error("Nobody is listed.");
			}

			// oxlint-disable-next-line no-await-in-loop -- as above
			await mac.remove(held.entry);
			// oxlint-disable-next-line no-await-in-loop -- as above
			const tablet = await newPhone(between, time, "Tablet");
			const { number } = item(mac);
			mac.storage.putBack(old);
			const from = mac.storage.written.length;
			// oxlint-disable-next-line no-await-in-loop -- as above
			const answer = await soon(change(mac, held, name === "approving" ? tablet : phone));

			expect(answer, name).toBe("the list was an old one");
			expect(writtenSince(mac, from), name).toMatchObject([
				{ number: number + 1, listed: [], shutOut: [], on: false },
			]);
			expect(mac.door, name).toBe("closed");
		}
	});

	it("isn't made by an order either", async () => {
		const { between, time, mac, phone, wire } = await macWithPhone();
		const old = mac.storage.copy();
		await pair(mac, await newPhone(between, time, "Tablet"), [mac]);
		mac.storage.putBack(old);
		const from = mac.storage.written.length;
		await give(wire, { type: "removal", order: madeId(), device: phone.device.id });

		expect(writtenSince(mac, from)).toMatchObject([{ listed: [], on: false, answers: [] }]);
		expect(wire.over).toBe(true);
	});
});

/** A Mac with a phone on its list, and another service it can move to. */
const aboutToMove = async () => {
	const home = await macWithPhone();

	return { ...home, next: new Between("https://connect.example.com"), there: new Keeper() };
};

/** The same, moved without the old service having heard, and at home at the new one. */
const movedUnheard = async () => {
	const home = await aboutToMove();
	const { mac, wire, between, next, there } = home;
	await wire.give({ closed: 1006 });
	const moving = mac.turnOn(next, true);
	(await soon(between.call())).refuse(503, "");
	const at = await there.serve(await soon(next.call()));

	expect(await soon(moving)).toBe("known");

	return { ...home, at };
};

describe("a Mac that moves to another service", () => {
	it("is off at the old one first, and goes on once that one has given the `seen` of it back", async () => {
		const { mac, keeper, between, next, there } = await aboutToMove();
		const before = item(mac);
		const from = mac.storage.written.length;
		const moving = mac.turnOn(next);
		const call = await soon(between.call());

		expect(writtenSince(mac, from)).toMatchObject([
			{ number: before.number + 1, on: false, store: between.store },
		]);
		expect(next.registrations).toEqual([]);
		await keeper.serve(call);
		await there.serve(await soon(next.call()));

		expect(await soon(moving)).toBe("known");
		expect(heldBy(keeper).number).toBe(before.number + 1);
		expect(between.registrations).toHaveLength(1);
		expect(next.registrations).toHaveLength(1);
		expect(writtenSince(mac, from)[1]).toMatchObject({
			number: before.number + 2,
			address: next.address,
			store: next.store,
			listed: [],
			shutOut: [],
			expecting: before.number + 2,
			owed: [],
		});
		expect(item(mac).past).toEqual(expect.arrayContaining([...before.past, before.print]));
		expect(mac.door).toBe("open");
	});

	it("stays at the old one, turned off, where that can't be told", async () => {
		const { mac, between, next, time } = await aboutToMove();
		const refused = mac.turnOn(next);
		(await soon(between.call())).refuse(503, "");

		expect(await soon(refused)).toBe("the old service hasn't heard");

		const unanswered = mac.turnOn(next);
		await soon(between.call());
		await settle();
		time.pass(10_000);

		expect(await soon(unanswered)).toBe("the old service hasn't heard");
		expect(item(mac)).toMatchObject({
			address: between.address,
			store: between.store,
			on: false,
			owed: [],
		});
		expect(mac.listed).toHaveLength(1);
		expect(next.registrations).toEqual([]);
	});

	it("isn't taken as heard when the old one keeps another `seen`, or gives one never signed", async () => {
		const { mac, wire, keeper, between, next } = await aboutToMove();
		const { number, print } = heldBy(keeper);
		await wire.give({ closed: 1006 });

		const kept = mac.turnOn(next);
		const first = (await soon(between.call())).take();
		await give(first, { type: "seen", seen: heldBy(keeper), waiting: 0 });
		await give(first, { type: "seen", seen: await seenBy(mac, number - 1), waiting: 0 });
		expect(await soon(kept)).toBe("the old service hasn't heard");

		const unsigned = mac.turnOn(next);
		const second = (await soon(between.call())).take();
		const sig = await (await newKey()).sign(seenBytes(number + 9, print));
		await give(second, { type: "seen", seen: { number: number + 9, print, sig }, waiting: 0 });
		expect(await soon(unsigned)).toBe("the old service hasn't heard");
		expect(second.said).toEqual([]);
	});

	it("goes on at once where the old one doesn't know it", async () => {
		const { mac, between, next, there } = await aboutToMove();
		const moving = mac.turnOn(next);
		(await soon(between.call())).refuse(401, "mac.unknown");
		await there.serve(await soon(next.call()));

		expect(await soon(moving)).toBe("known");
		expect(item(mac).owed).toEqual([]);
	});

	it("goes on telling the old one after a restart, waiting longer, until that has heard", async () => {
		const { mac, between, next, there, keeper, time } = await movedUnheard();
		const off = item(mac).past.at(-1);
		expect(item(mac).owed).toMatchObject([
			{ address: between.address, store: between.store, seen: { print: off } },
		]);

		// It answers with what it held before, so what it gave last is one older than what it kept.
		expect(item(mac).owed[0]?.gave?.number).toBe(heldBy(keeper).number - 1);

		const again = mac.restarted();
		const asked = again.start();
		await there.serve(await soon(next.call()));
		expect(await soon(asked)).toBe("known");

		for (const wait of [1000, 2000, 4000]) {
			// oxlint-disable-next-line no-await-in-loop -- one try after another
			await settle();
			time.pass(wait - 1);
			// oxlint-disable-next-line no-await-in-loop -- as above
			await settle();
			expect(between.calls, String(wait)).toBe(0);
			time.pass(1);
			// oxlint-disable-next-line no-await-in-loop -- as above
			(await soon(between.call())).refuse(503, "");
		}

		await settle();
		time.pass(8000);
		await keeper.serve(await soon(between.call()));
		await until(async () => item(again).owed.length === 0);
		expect(heldBy(keeper).print).toBe(off);
		await settle();
		time.pass(60_000);
		await settle();
		expect(between.calls).toBe(0);
	});

	it("stops telling one that doesn't know it", async () => {
		const { mac, between, time } = await movedUnheard();
		await nextTry(time);
		(await soon(between.call())).refuse(401, "mac.unknown");
		await until(async () => item(mac).owed.length === 0);
		expect([mac.on, mac.refused, mac.door]).toEqual([true, false, "open"]);
	});

	it("does nothing else the old one says", async () => {
		const { mac, between, next, time, at, keeper } = await movedUnheard();
		const phone = await newPhone(next, time);
		await pair(mac, phone, [mac]);
		await at.quiet();
		await at.give({ closed: 1006 });
		expect(mac.door).toBe("waiting");
		await nextTry(time);
		const old = (await soon(between.call())).take();
		const { list } = mac;
		await give(old, { type: "removal", order: madeId(), device: phone.device.id });
		await give(old, { type: "seen", seen: heldBy(keeper), waiting: 0 });
		await give(old, { type: "removal", order: madeId(), device: phone.device.id });
		await settle();

		expect([mac.door, mac.list]).toEqual(["waiting", list]);
		expect(mac.carriedOut).toEqual([]);
	});

	it("asks the service its stored item names when it starts again, and no other", async () => {
		const { mac, between, next, there, keeper } = await aboutToMove();
		const moving = mac.turnOn(next);
		await keeper.serve(await soon(between.call()));
		await there.serve(await soon(next.call()));
		await soon(moving);
		const again = mac.restarted();
		const asked = again.start();
		await there.serve(await soon(next.call()));

		expect(await soon(asked)).toBe("known");
		expect(between.calls).toBe(0);
	});

	it("has at most 4 that are owed, and doesn't start a fifth such move", async () => {
		const { mac, between } = await aboutToMove();
		const all = [between, ...Array.from({ length: 5 }, () => new Between())];

		for (const [n, next] of all.slice(1, 5).entries()) {
			const moving = mac.turnOn(next, true);
			// oxlint-disable-next-line no-await-in-loop -- one move after another
			(await soon((all[n] ?? between).call())).refuse(503, "");
			// oxlint-disable-next-line no-await-in-loop -- as above
			await new Keeper().serve(await soon(next.call()));
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await soon(moving)).toBe("known");
		}

		expect(mac.owed).toHaveLength(4);
		const before = mac.storage.copy();
		expect(await soon(mac.turnOn(all[5], true))).toBe("too many services haven't heard yet");
		expect(mac.storage.copy()).toBe(before);
		expect(mac.on).toBe(true);
	});

	it("takes a finger for the service it names, and for no other", async () => {
		const { mac, next, between } = await aboutToMove();
		const before = mac.storage.copy();
		const number = mac.freshNumber();

		const signature = await mac.device.approval.sign(
			onBytes(mac.id, number, between.address, between.store),
		);

		expect(await soon(mac.turnOnWith(number, signature, next, true))).toBe("not approved");
		expect(mac.storage.copy()).toBe(before);
	});
});

/** A pass such as a service gives. */
const newPass = () => b64u(randomBytes(32));

describe("a Mac's pass", () => {
	it("is stored once a call with it was accepted, and lost at a restart before that", async () => {
		const between = new Between();
		const device = await newDevice("mac", "Study Mac");
		const mac = new Mac({ device, service: between, time: new Time() });
		void mac.turnOn();
		const call = await between.call();

		expect(call.pass).toBe(between.pass);
		expect(item(mac).passes).toBeUndefined();

		// Started again now it has none, and its app has to say it again.
		const early = mac.restarted();
		expect(await soon(early.start())).toBe("no pass");

		const keeper = new Keeper();
		await keeper.serve(call);
		expect(item(early).passes).toBeUndefined();
		between.listed = [listing(mac, between.pass)];
		expect(await early.openApp()).toBe(true);
		const next = await soon(between.call());
		expect([next.pass, item(early).passes]).toEqual([between.pass, undefined]);
		await keeper.serve(next);
		expect(item(early).passes).toEqual({ pass: between.pass, refused: false });
	});

	it("is needed for any call: without one the Mac makes none, and silence opens no door", async () => {
		const { mac, between, time } = await macAtHome();
		const bare = mac.storage.written.find((one) => !one.includes('"passes"'));
		mac.stop();
		const none = new Mac({ ...mac.setup, storage: new ProtectedStorage(bare) });

		expect(await soon(none.start())).toBe("no pass");
		time.pass(300_000);
		await settle();
		expect([none.on, none.refused, none.door, between.calls]).toEqual([true, false, "closed", 0]);
		expect(none.why).toContain("no pass");
	});

	it("that is refused shuts a door that silence opened, and only a good first `seen` opens it", async () => {
		const { mac, phone, call, time, between, keeper } = await beingAsked();
		time.pass(10_000);
		await expect.poll(() => mac.door).toBe("open");
		call.refuse(401, "pass.invalid");
		await expect.poll(() => mac.door).toBe("waiting");
		expect(await phone.reach(mac)).toEqual({ why: "waiting" });
		expect(mac.why).toContain("pass");

		// It is no refusal of the Mac, which tries on with the one it has. Silence opens nothing from here on.
		expect([mac.on, mac.refused, item(mac).passes?.refused]).toEqual([true, false, true]);
		await nextTry(time);
		const next = await soon(between.call());
		expect(next.pass).toBe(between.pass);
		time.pass(10_000);
		await settle();
		mac.networkIs(false);
		mac.networkIs(true);
		const last = await soon(between.call());
		time.pass(10_000);
		await settle();
		expect(mac.door).toBe("waiting");
		next.refuse(503, "");
		await keeper.serve(last);
		expect(mac.door).toBe("open");
		expect(item(mac).passes).toEqual({ pass: between.pass, refused: false });
	});

	it("that is newer is stored at once and tried first, and the older goes once it was accepted", async () => {
		const { mac, between, wire, time, keeper } = await macAtHome();
		const { pass } = between;
		const newer = newPass();
		keeper.pass = newer;
		await wire.give({ closed: 1011 });
		await nextTry(time);
		const first = await soon(between.call());
		expect(first.pass).toBe(pass);
		await keeper.serve(first);
		expect(item(mac).passes).toEqual({ pass, newer, refused: false });

		// Started again it still has it, perhaps after the service has dropped the older key.
		keeper.pass = undefined;
		const again = mac.restarted();
		void again.start();
		const next = await soon(between.call());
		expect(next.pass).toBe(newer);
		await keeper.serve(next);
		expect(item(again).passes).toEqual({ pass: newer, refused: false });
	});

	it("that is newer goes when it is refused, and the Mac goes on with the one it had", async () => {
		const { mac, between, wire, time, keeper } = await macAtHome();
		const { pass } = between;
		keeper.pass = newPass();
		await wire.give({ closed: 1011 });
		await nextTry(time);
		const second = await keeper.serve(await soon(between.call()));
		keeper.pass = undefined;
		await second.give({ closed: 1011 });
		await nextTry(time, 2000);
		(await soon(between.call())).refuse(401, "pass.invalid");
		await until(async () => item(mac).passes?.newer === undefined);
		expect(item(mac).passes).toEqual({ pass, refused: false });

		await nextTry(time, 4000);
		const last = await soon(between.call());
		expect(last.pass).toBe(pass);
		await keeper.serve(last);
		expect(mac.door).toBe("open");
	});

	it("is taken from the app only where the Mac has none, or the one it has was refused", async () => {
		const { mac, between, wire, time, keeper } = await macAtHome();
		const { pass } = between;
		const other = newPass();
		between.listed = [listing(mac, other)];
		expect(await mac.openApp()).toBe(true);
		await settle();
		expect([between.calls, item(mac).passes]).toEqual([0, { pass, refused: false }]);

		await wire.give({ closed: 1011 });
		await nextTry(time);
		(await soon(between.call())).refuse(401, "pass.invalid");
		await until(async () => item(mac).passes?.refused === true);
		await mac.openApp();
		const next = await soon(between.call());
		expect([next.pass, item(mac).passes]).toEqual([other, { pass, refused: true }]);
		await keeper.serve(next);
		expect(item(mac).passes).toEqual({ pass: other, refused: false });

		// One the service doesn't list was removed, or never registered, and has none to take.
		between.listed = [];
		expect(await mac.openApp()).toBe(false);
	});

	it("that is refused has the person's finger register the Mac anew, removed first", async () => {
		const { mac, between, wire, time, keeper } = await macWithPhone();
		await wire.give({ closed: 1011 });
		await nextTry(time);
		(await soon(between.call())).refuse(401, "pass.invalid");
		await until(async () => item(mac).passes?.refused === true);
		between.listed = [listing(mac, between.pass)];
		between.registrations.length = 0;

		between.answerRegistration = () => {
			expect(between.removed).toEqual([mac.id]);

			return { done: true, pass: between.pass };
		};

		const on = mac.turnOn();
		keeper.held = undefined;
		await keeper.serve(await soon(between.call()));
		expect(await soon(on)).toBe("known");
		expect([between.registrations.length, mac.listed]).toEqual([1, []]);
	});

	it("for a service it left is kept with what that is owed, and its refusal settles nothing", async () => {
		const { mac, between, next, time, keeper } = await movedUnheard();
		const { pass } = between;
		expect([item(mac).owed[0]?.passes, item(mac).passes]).toEqual([
			{ pass, refused: false },
			{ pass: next.pass, refused: false },
		]);

		await nextTry(time);
		const call = await soon(between.call());
		expect(call.pass).toBe(pass);
		call.refuse(401, "pass.invalid");
		await until(async () => item(mac).owed[0]?.passes?.refused === true);
		expect([mac.on, mac.door, item(mac).passes?.refused]).toEqual([true, "open", false]);

		await nextTry(time, 2000);
		const last = await soon(between.call());
		expect(last.pass).toBe(pass);
		await keeper.serve(last);
		await until(async () => item(mac).owed.length === 0);
	});
});

describe("a Mac whose clock is wrong", () => {
	it("signs again at once by the service's, and goes on so", async () => {
		const { between, time, mac, keeper } = await macAtHome();
		const again = mac.restarted();
		time.setWrong(-86_400_000);
		const starting = again.start();
		const first = await between.call();
		const now = new Date(Date.now() + 5000);
		first.refuse(401, "signature.clock", now.toISOString());
		const second = await soon(between.call());

		expect(Math.abs(second.at - now.getTime())).toBeLessThan(2000);
		const wire = await keeper.serve(second);
		expect(await starting).toBe("known");
		expect(again.door).toBe("open");

		await wire.give({ closed: 1011 });
		await nextTry(time);
		expect(Math.abs((await between.call()).at - now.getTime())).toBeLessThan(5000);
	});

	it("counts only a second such refusal as no answer", async () => {
		const { between, time, mac } = await macAtHome();
		const again = mac.restarted();
		const starting = again.start();
		const now = new Date().toISOString();
		(await between.call()).refuse(401, "signature.clock", now);
		(await soon(between.call())).refuse(401, "signature.clock", now);
		await settle();
		time.pass(10_000);

		expect(await starting).toBe("silence");
		expect(again.door).toBe("open");
	});
});

describe("an order that comes again", () => {
	it("is answered with the same names, and the `seen` as it is now", async () => {
		const { between, time, mac, phone, wire, keeper } = await macWithPhone();
		const order = { type: "removal", order: madeId(), device: phone.device.id } as const;
		// The answer to it is lost with the connection.
		wire.onSaid(() => undefined);
		await give(wire, order);
		await wire.give({ closed: 1011 });
		await pair(mac, await newPhone(between, time, "Tablet"), [mac]);
		await nextTry(time);
		keeper.orders = [order];
		const next = await keeper.serve(await between.call());

		const removed = next.said
			.map((text) => readFromMac(text))
			.find((one) => one.type === "removed");

		if (removed?.type !== "removed") {
			throw new Error("It wasn't answered.");
		}

		expect(removed.out).toEqual([{ id: phone.device.id, name: "Phone" }]);
		expect(removed.seen.number).toBe(item(mac).number);
		expect(
			await verified(
				mac.machine,
				removed.signature,
				removedBytes(order.order, removed.out, removed.seen),
			),
		).toBe(true);
		expect(keeper.orders).toEqual([]);
		// Finished, so what it shut out isn't kept any longer.
		expect(item(mac).answers).toEqual([]);
	});

	it("is answered with 64 names at most, the newest", async () => {
		const { mac, phone, wire } = await macWithPhone();
		const order = madeId();
		const { stamp, ...stored } = item(mac);

		const out = await Promise.all(
			Array.from({ length: 64 }, async (_, n) => ({ id: (await newKey()).id, name: `Old ${n}` })),
		);

		mac.storage.write(stamp, { ...stored, answers: [{ order, out }] });
		await give(wire, { type: "removal", order, device: phone.device.id });
		const answer = readFromMac(wire.said.at(-1) ?? "");
		const names = "out" in answer ? answer.out.map(({ name }) => name) : [];

		expect(names).toHaveLength(64);
		expect(names).toContain(phone.device.name);
	});

	it("is carried out afresh when what it names is on the list again", async () => {
		const { between, time, mac, phone, wire, keeper } = await macWithPhone();
		const order = { type: "removal", order: madeId(), device: phone.device.id } as const;
		wire.onSaid(() => undefined);
		await give(wire, order);
		expect(mac.listed).toEqual([]);
		await pair(mac, phone, [mac]);
		expect(mac.listed).toHaveLength(1);
		await wire.give({ closed: 1011 });
		await nextTry(time);
		keeper.orders = [order];
		await keeper.serve(await between.call());

		expect(mac.listed).toEqual([]);
		expect(keeper.orders).toEqual([]);
	});
});

describe("a phone whose person has signed in again", () => {
	it("registers anew while it is still among their devices, under the name it had", async () => {
		const { between, phone } = await macWithPhone();
		const { id, kind, keys } = statementOf(phone.device, "device");
		const registeredAt = "2026-12-19T10:00:00.000Z";
		between.listed = [{ id, name: "Old name", kind, keys, registeredAt, leaving: false }];
		between.registrations.length = 0;

		expect(await phone.signedInAgain()).toBe(true);
		expect(between.registrations).toMatchObject([{ statement: { id, name: "Old name", keys } }]);
	});

	it("stays out if it was removed, is leaving, or can't tell", async () => {
		const { between, phone } = await macWithPhone();
		const { id, name, kind, keys } = statementOf(phone.device, "device");
		const registeredAt = "2026-12-19T10:00:00.000Z";
		between.registrations.length = 0;

		for (const listed of [[], [{ id, name, kind, keys, registeredAt, leaving: true }], undefined]) {
			between.listed = listed;
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await phone.signedInAgain()).toBe(false);
		}

		expect(between.registrations).toEqual([]);
	});
});

describe("two copies of one Mac", () => {
	it("settle on the newer: the older gets 4004, stops, and stays stopped until it is started", async () => {
		const { between, time, mac, wire } = await macAtHome();
		const before = mac.storage.copy();
		// The reason is the `nonce` of the call that took its place, which none of its own had.
		await wire.give({ closed: 4004, reason: b64u(randomBytes(16)) });

		expect([mac.on, mac.door]).toEqual([false, "closed"]);
		time.pass(3_600_000);
		await settle();
		expect(between.calls).toBe(0);
		expect(mac.storage.copy()).toBe(before);
		const again = mac.restarted();
		void again.start();
		expect((await between.call()).mac.id).toBe(mac.id);
	});

	it("aren't what a Mac is that opened the newer connection itself", async () => {
		const { between, mac, wire, keeper } = await macAtHome();
		mac.reconnect();
		const call = await between.call();
		await wire.give({ closed: 4004, reason: call.nonce });
		await keeper.serve(call);

		expect([mac.on, mac.door]).toEqual([true, "open"]);
	});

	it("aren't either when a late try of its own takes the place of the one it has", async () => {
		const { between, time, mac, phone, wire, keeper } = await macWithPhone();
		mac.reconnect();
		const late = await between.call();
		mac.reconnect();
		const next = await keeper.serve(await between.call());
		expect([wire.over, mac.door]).toEqual([true, "open"]);
		await next.give({ closed: 4004, reason: late.nonce });

		expect([mac.on, mac.door]).toEqual([true, "waiting"]);
		await nextTry(time);
		await keeper.serve(await between.call());
		expect(await phone.reach(mac)).toHaveProperty("visit");
	});
});

describe("a list and those shut out", () => {
	it("keep the newest 64 of those shut out", async () => {
		const { mac, phone } = await macWithPhone();
		const now = item(mac);
		const one = entryOf(mac, phone.device);

		const shutOut = await Promise.all(
			Array.from({ length: 64 }, async (_, n) => {
				const device = await newDevice("phone", `Phone ${n}`);
				const { keys } = statementOf(device, "device");

				return {
					entry: { ...one, entry: crypto.randomUUID(), id: device.id, name: device.name, keys },
					approver: "",
				};
			}),
		);

		const child = await newDevice("phone", "Child");
		const { keys } = statementOf(child, "device");

		const listed = [
			one,
			{
				...one,
				entry: crypto.randomUUID(),
				id: child.id,
				name: "Child",
				keys,
				approvedBy: one.entry,
			},
		];

		mac.storage.write(now.stamp, { ...now, listed, shutOut });
		await mac.remove(one.entry);

		expect(mac.shutOut.map(({ name }) => name)).toEqual([
			...Array.from({ length: 63 }, (_, n) => `Phone ${n + 1}`),
			"Child",
		]);
	});

	it("are a new version when cleared, and none when they were empty", async () => {
		const { mac } = await macWithPhone();
		const { number, print } = item(mac);
		await mac.clear();
		expect(item(mac).number).toBe(number + 1);
		expect(item(mac).past).toContain(print);
		const cleared = mac.storage.copy();
		await mac.clear();
		expect(mac.storage.copy()).toBe(cleared);
	});
});

describe("through the real service", () => {
	it("a removed Mac closes its door, and comes back with an empty list, so a removed phone doesn't", async () => {
		const { ada, service, time, mac } = await reallyHome();
		const phone = await newPhone(service, time);
		await ada.register(phone.device);
		await pair(mac, phone, [mac]);
		mac.stop();

		// The phone's removal waits for the Mac, and goes when the Mac is removed.
		await ada.remove({ device: phone.device.id });
		await ada.remove({ device: mac.id });
		const again = mac.restarted();

		expect(await again.start()).toBe("unknown");
		expect([again.on, again.refused, again.door]).toEqual([true, true, "closed"]);
		expect(await phone.reach(again)).toEqual({ why: "closed" });
		expect(await again.turnOn()).toBe("known");
		expect([again.refused, again.door, again.listed]).toEqual([false, "open", []]);
		expect(await phone.reach(again)).toEqual({ why: "not listed" });
	});

	it("a Mac that is connected when it is removed is told so with 4006", async () => {
		const { ada, mac } = await reallyHome();
		await ada.remove({ device: mac.id });
		await until(async () => mac.refused);

		expect([mac.on, mac.door, mac.why]).toEqual([false, "closed", "This Mac was removed."]);
	});

	it("an order that waited is carried out before the door opens", async () => {
		const { ada, service, time, mac } = await reallyHome();
		const phone = await newPhone(service, time);
		await ada.register(phone.device);
		await pair(mac, phone, [mac]);
		mac.stop();
		await ada.remove({ device: phone.device.id });
		const again = mac.restarted();

		expect(await again.start()).toBe("known");
		expect([again.door, again.listed]).toEqual(["open", []]);
		await until(async () => (await ada.devices()).removals[0]?.answer !== undefined);
	});

	it("an old list put back is caught, and the Mac then stays on with an empty one", async () => {
		const { ada, service, time, mac } = await reallyHome();
		const phone = await newPhone(service, time);
		await pair(mac, phone, [mac]);
		const old = mac.storage.copy();
		await mac.remove(entryOf(mac, phone.device).entry);
		const { print } = item(mac);
		await until(async () => JSON.stringify(await ada.everything()).includes(print));
		mac.storage.putBack(old);
		const again = mac.restarted();
		await again.start();
		await until(async () => !again.on);

		expect(again.listed).toEqual([]);
		expect(await again.turnOn()).toBe("known");
		expect([again.on, again.door]).toEqual([true, "open"]);
	});

	// The service drops a message that is followed at once by the connection closing, so it never has the
	// version the Mac sends it as it turns Connect off. Once it keeps it, this goes red, and is to be a
	// plain test.
	it("has the version that turned Connect off, sent just before the connection closed", async () => {
		const { ada, mac } = await reallyHome();
		await mac.turnOff();
		const { print } = item(mac);

		await expect(
			until(async () => JSON.stringify(await ada.everything()).includes(print)),
		).resolves.toBeUndefined();
	});

	it("an order with nothing to take out is finished by a Mac started again, its `seen` signed anew", async () => {
		const { ada, mac } = await reallyHome();
		mac.stop();
		const stranger = await newDevice("phone", "Never listed");
		await ada.remove({ device: stranger.id });
		const again = mac.restarted();
		await again.start();

		await until(async () => (await ada.devices()).removals[0]?.answer !== undefined);
		expect((await ada.devices()).removals[0]?.answer?.out).toEqual([]);
	});

	it("a Mac that moves to another account is off at the first, and let in at the second", async () => {
		const { ada, mac } = await reallyHome();
		const bob = newPerson();
		const address = item(mac).store;

		expect(await mac.turnOn(through(bob))).toBe("known");
		await until(async () => item(mac).expecting === undefined);
		expect(item(mac)).toMatchObject({ store: bob.store, on: true, owed: [] });
		expect(address).toBe(ada.store);
		expect(mac.door).toBe("open");

		const off = item(mac).past.at(-1);
		expect(JSON.stringify(await ada.everything())).toContain(off);
		expect((await bob.devices()).devices.map(({ id }) => id)).toEqual([mac.id]);
	});

	it("the older of two copies stops, and the newer goes on", async () => {
		const { mac } = await reallyHome();
		const copy = mac.copied();

		expect(await copy.start()).toBe("known");
		await until(async () => !mac.on);
		expect([copy.on, copy.door, mac.door]).toEqual([true, "open", "closed"]);
	});

	it("a phone signed in again is registered while it is listed, and not once it was removed", async () => {
		const { ada, service, time } = await reallyHome();
		const phone = await newPhone(service, time);
		await ada.register(phone.device);

		expect(await phone.signedInAgain()).toBe(true);
		await ada.remove({ device: phone.device.id });
		expect(await phone.signedInAgain()).toBe(false);
		expect(
			(await ada.devices()).devices.some(({ id, leaving }) => id === phone.device.id && !leaving),
		).toBe(false);
	});

	it("a Mac whose clock is a day out is answered all the same", async () => {
		const { time, mac } = await reallyHome();
		time.setWrong(86_400_000);
		const again = mac.restarted();

		expect(await again.start()).toBe("known");
		expect(again.door).toBe("open");
	});
});
