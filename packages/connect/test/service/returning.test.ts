// A Mac that comes back: started again, asleep, restored from a backup, removed, registered again, or
// told something its service shouldn't say. Its door opens only once it can't have missed a removal.
import { describe, expect, it } from "vitest";
import type { Device as Listed, Seen } from "../../src/contract/index.ts";
import { newSigner, textOf } from "../devices/allowed.ts";
import { Between, madeId } from "../devices/between.ts";
import type { Call } from "../devices/between.ts";
import { machineOf, newDevice, statementOf } from "../devices/device.ts";
import {
	approvalOf,
	entryOf,
	Keeper,
	macAtHome,
	macWithPhone,
	copyOf,
	newPhone,
	nextTry,
	pair,
	reallyHome,
	restarted,
	soon,
	targetOf,
} from "../devices/household.ts";
import { ALG, b64u, fields, fromB64u, newKey, randomBytes } from "../devices/keys.ts";
import { Time } from "../devices/lines.ts";
import type { Heard, Wire } from "../devices/lines.ts";
import { FIRST_CALL, Mac } from "../devices/mac.ts";
import { signGrant } from "../devices/phone.ts";
import type { Phone } from "../devices/phone.ts";
import { typeBoth } from "../devices/pairing.ts";
import type { Answered } from "../devices/pairing.ts";
import { Waits } from "../devices/waits.ts";
import { readFromMac } from "../devices/messages.ts";
import type { FromService } from "../devices/messages.ts";
import { askedIn, idsOf, onBytes, removedBytes, seenBytes, verified } from "../devices/signed.ts";
import type { Entry } from "../devices/signed.ts";
import { ProtectedStorage } from "../devices/stored.ts";
import type { Item } from "../devices/stored.ts";
import { calledBy, through } from "../devices/through.ts";
import { newPerson, until } from "./service.ts";

const give = async (wire: Wire, message: FromService) =>
	wire.give({ said: JSON.stringify(message) });

/** An order to remove this device. */
const orderTo = (device: string) =>
	({ type: "removal", order: madeId(), ask: madeId(), device }) as const;

/** The `seen` an honest service holds. */
const heldBy = ({ held }: Keeper): Seen => {
	if (held === undefined) {
		throw new Error("It holds none.");
	}

	return held;
};

/** A Mac as the service lists it to its own app. */
const listing = ({ id, name }: Mac, pass: string): Listed => ({
	id,
	name,
	kind: "mac",
	alg: ALG,
	registeredAt: new Date(0).toISOString(),
	leaving: false,
	mac: { presence: "offline", pass },
});

/** A pass such as a service gives. */
const newPass = () => b64u(randomBytes(32));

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

/** The `seen` of the version a Mac has now. */
const seenNow = async (mac: Mac): Promise<Seen> => {
	const { number, print } = item(mac);

	return seenBy(mac, number, print);
};

/** A tick of everything that is ready to run. */
const settle = async () => {
	for (let n = 0; n < 5; n += 1) {
		// oxlint-disable-next-line no-await-in-loop -- one after another
		await new Promise((resolve) => {
			setTimeout(resolve, 1);
		});
	}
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
		await give(again, { type: "seen", waiting: [] });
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
		await give(again, { type: "seen", seen: old, waiting: [] });
		await on;

		expect(item(mac).expecting).toBeDefined();
	});
});

/** A Mac that never had Connect on, at a service that answers. */
const neverOn = async () => {
	const { mac: from, between, keeper } = await macAtHome();
	const device = await newDevice("mac", "New Mac");
	const mac = new Mac({ ...from.setup, device, storage: new ProtectedStorage() });
	from.stop();
	mac.setup.time.pass(FIRST_CALL);

	return { mac, between, keeper };
};

describe("turning Connect on", () => {
	it("takes this Mac's approval key, over a number used once, its service's address and the store", async () => {
		const { between, mac } = await macAtHome();
		await mac.turnOff();
		const before = mac.storage.copy();
		const { approval, person } = mac.device;
		const { address, store } = between;
		const number = mac.freshNumber();
		const good = onBytes(mac.id, number, address, store, "any");

		expect(await soon(mac.turnOnWith(number, await person.sign(good), "any"))).toBe("not approved");
		expect(await soon(mac.turnOnWith(number, await approval.sign(good), "any"))).toBe(
			"not approved",
		);

		const { id } = await newKey();

		for (const bytes of [
			(other: string) => onBytes(id, other, address, store, "any"),
			(other: string) => onBytes(mac.id, other, "https://example.com", store, "any"),
			(other: string) => onBytes(mac.id, other, address, "0".repeat(64), "any"),
			(other: string) => onBytes(mac.id, other, address, store, "empty"),
			// As it was signed before it said anything of the list.
			(other: string) => fields("loopback-connect/on/1", mac.id, fromB64u(other), address, store),
		]) {
			const other = mac.freshNumber();
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const answer = await soon(mac.turnOnWith(other, await approval.sign(bytes(other)), "any"));

			expect(answer).toBe("not approved");
		}

		expect(mac.storage.copy()).toBe(before);
		expect(between.calls).toBe(0);
	});

	it("takes no signature over `any` where `empty` is said", async () => {
		const { between, mac } = await macAtHome();
		await mac.turnOff();
		const before = mac.storage.copy();
		const number = mac.freshNumber();

		const signature = await mac.device.approval.sign(
			onBytes(mac.id, number, between.address, between.store, "any"),
		);

		expect(await soon(mac.turnOnWith(number, signature, "empty"))).toBe("not approved");
		expect(mac.storage.copy()).toBe(before);
		expect(between.calls).toBe(0);
	});

	it("over an empty list goes on the first time, with keys that were made for this press", async () => {
		const { mac, between } = await neverOn();
		expect([mac.storage.read(), mac.storage.keys]).toEqual([undefined, undefined]);
		const on = mac.turnOn(between, false, "empty");
		await new Keeper().serve(await soon(between.call()));

		expect(await soon(on)).toBe("known");
		expect(item(mac)).toMatchObject({ on: true, listed: [], registeredAs: mac.id });
		expect(mac.storage.keys).toBe(mac.id);
	});

	it("over an empty list does nothing where keys were there before with no list, though new ones are by now", async () => {
		const { mac, between } = await neverOn();
		const { address, store } = between;
		const { id } = await newKey();
		mac.storage.keys = id;
		const number = mac.freshNumber();

		const signature = await mac.device.approval.sign(
			onBytes(mac.id, number, address, store, "empty"),
		);

		mac.storage.keys = mac.id;

		expect(await soon(mac.turnOnWith(number, signature, "empty"))).toBe(
			"the list changed meanwhile",
		);
		expect([mac.storage.written, between.calls]).toEqual([[], 0]);
	});

	it("leaves no keys behind where the first press is refused", async () => {
		const { mac, between } = await neverOn();
		const { id, name } = await newDevice("mac", "Attic Mac");
		mac.macs.keep([{ id, alg: ALG, name }], between.store);

		expect(await soon(mac.turnOn(between, false, "empty"))).toBe("the list changed meanwhile");
		expect([mac.storage.read(), mac.storage.keys]).toEqual([undefined, undefined]);
	});

	it("over an empty list goes on where the list is empty", async () => {
		const { between, mac, keeper } = await macAtHome();
		await mac.turnOff();
		const on = mac.turnOn(between, false, "empty");
		await keeper.serve(await soon(between.call()));

		expect(await soon(on)).toBe("known");
		expect(item(mac)).toMatchObject({ on: true, listed: [], shutOut: [] });
	});

	it.each<[string, () => Promise<{ mac: Mac; between: Between; to?: Between }>]>([
		["somebody on the list", async () => macWithPhone()],
		[
			"somebody shut out, and nobody on the list",
			async () => {
				const home = await macWithPhone();
				const { mac, phone, between, time, wire } = home;
				const tablet = await newPhone(between, time, "Tablet");
				await pair(phone, tablet, [await targetOf(phone, mac)]);
				await mac.remove(entryOf(mac, phone.device).entry);
				await wire.quiet();
				expect([mac.listed.length, mac.shutOut.length]).toEqual([0, 1]);

				return home;
			},
		],
		[
			"a Mac that agents here may reach",
			async () => {
				const home = await macAtHome();
				const { id, name } = await newDevice("mac", "Attic Mac");
				home.mac.macs.keep([{ id, alg: ALG, name }], home.between.store);

				return home;
			},
		],
		[
			"another service",
			async () => ({ ...(await macAtHome()), to: new Between("https://connect.example.com") }),
		],
	])("over an empty list does nothing where there is %s", async (_what, made) => {
		const { mac, between, to = between } = await made();
		await mac.turnOff();
		const before = mac.storage.copy();
		const number = mac.freshNumber();

		const sign = async (list: "empty" | "any") =>
			mac.device.approval.sign(onBytes(mac.id, number, to.address, to.store, list));

		expect(await soon(mac.turnOnWith(number, await sign("empty"), "empty", to))).toBe(
			"the list changed meanwhile",
		);
		expect(mac.storage.copy()).toBe(before);
		expect([mac.on, between.calls, to.calls]).toEqual([false, 0, 0]);

		// The number is used up.
		expect(await soon(mac.turnOnWith(number, await sign("any"), "any", to))).toBe("not approved");
	});

	it.each([
		["registered", (stored: Item) => stored],
		["to be registered anew", (stored: Item) => ({ ...stored, registeredAs: undefined })],
	])(
		"over an empty list does nothing where somebody comes on it just before the write, on a Mac that is %s",
		async (_what, as) => {
			const other = await macWithPhone();
			const { mac, between } = await macAtHome();
			await mac.turnOff();
			const { storage } = mac;
			storage.write(item(mac).stamp, as(item(mac)));
			const { listed } = item(other.mac);
			const write = storage.write.bind(storage);

			// The first write finds that another came before it, and that one put somebody on the list.
			storage.write = (stamp, next) => {
				storage.write = write;
				write(stamp, { ...item(mac), listed });

				return write(stamp, next);
			};

			expect(await soon(mac.turnOn(between, false, "empty"))).toBe("the list changed meanwhile");
			expect(item(mac)).toMatchObject({ on: false, listed });
			expect(between.calls).toBe(0);
		},
	);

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
		const again = restarted(mac);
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
	const heldThen = heldBy(home.keeper);
	await home.mac.remove(entryOf(home.mac, home.phone.device).entry);
	await home.wire.quiet();

	return { ...home, old, heldThen };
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
		const again = restarted(mac);
		const from = again.storage.written.length;
		const starting = again.start();

		expect(await phone.reach(again)).toMatchObject({ why: "waiting" });

		await keeper.serve(await between.call());
		await starting;

		expect(writtenSince(again, from)).toMatchObject([{ listed: [], shutOut: [], on: false }]);

		// A restart straight after doesn't bring it back.
		const later = restarted(again);

		expect([later.on, later.listed, later.door]).toEqual([false, [], "closed"]);
	});

	it("is caught where Connect was set up afresh since, with nothing stored", async () => {
		const { between, mac } = await macWithPhone();
		const old = mac.storage.copy();
		mac.stop();

		// The stored item is gone, so this Mac begins again, with keys and an empty list made together.
		const fresh = new Mac({
			...mac.setup,
			device: await newDevice("mac", mac.name),
			storage: new ProtectedStorage(),
		});

		fresh.setup.time.pass(FIRST_CALL);
		const keeper = new Keeper();
		const on = fresh.turnOn();
		await keeper.serve(await soon(between.call()));
		await on;
		expect(heldBy(keeper)).toMatchObject({ number: 1 });
		expect(item(fresh).listed).toEqual([]);

		fresh.storage.putBack(old);
		const strayed = restarted(fresh);
		const starting = strayed.start();
		await keeper.serve(await soon(between.call()));
		await starting;

		expect([strayed.on, strayed.listed, strayed.door]).toEqual([false, [], "closed"]);
	});

	it("is caught after one more change to it, and when a device has the newer `seen`", async () => {
		const { between, time, keeper, mac, phone, old, heldThen } = await restored();
		await pair(mac, phone, [mac]);
		await phone.reach(mac);
		const given = phone.macs.seenOf(mac.id);
		mac.storage.putBack(old);

		// The old list goes on by itself, with a service that never heard of the newest.
		keeper.held = heldThen;
		const strayed = restarted(mac);
		const starting = strayed.start();
		await keeper.serve(await soon(between.call()));
		expect(await starting).toBe("known");
		await pair(strayed, await newPhone(between, time, "Tablet"), [strayed]);

		expect(strayed.listed).toHaveLength(2);
		expect(await strayed.knock(phone.device.person.public, given)).toEqual({ why: "closed" });
		expect([strayed.on, strayed.listed]).toEqual([false, []]);
		expect(keeper.held).toBeDefined();
	});

	it("shows itself to a newer device that isn't on it, as it is told so with this Mac's `seen`", async () => {
		const { between, time, keeper, mac, old, heldThen } = await restored();
		const tablet = await newPhone(between, time, "Tablet");
		await pair(mac, tablet, [mac]);
		await tablet.reach(mac);
		const last = tablet.macs.seenOf(mac.id);
		mac.storage.putBack(old);
		keeper.held = heldThen;
		const strayed = restarted(mac);
		const starting = strayed.start();
		await keeper.serve(await soon(between.call()));
		expect(await starting).toBe("known");

		expect(await tablet.reach(strayed)).toEqual({ why: "it uses an old list" });
		expect(tablet.macs.seenOf(mac.id)).toBe(last);
	});

	it.each([0, 3])(
		"lets the Mac come back with an empty list and stay on, after %i more changes to it",
		async (changes) => {
			const { between, keeper, mac, phone, old } = await restored();
			const held = keeper.held;
			mac.storage.putBack(old);
			const strayed = restarted(mac);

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
			const once = restarted(strayed);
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
		expect(await mac.knock(phone.device.person.public, forged)).toHaveProperty("seen");
		await give(wire, { type: "seen", seen: forged });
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

			const again = restarted(mac);
			const starting = again.start();
			await soon(between.call());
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

		const again = restarted(mac);
		await again.start();
		expect([again.on, again.refused]).toEqual([false, true]);
		expect(await phone.reach(again)).toEqual({ why: "closed" });
	});

	it("counts an empty `seen` it didn't expect the same: it says nothing, and closes", async () => {
		const { between, time, mac, phone, wire } = await macWithPhone();
		await wire.give({ closed: 1011 });
		await nextTry(time);
		const next = (await between.call()).take();
		await give(next, { type: "seen", waiting: [] });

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

/**
 * A Mac with a phone that its service accepted a moment ago. It has let that connection go, and asks again
 * with a call that is out.
 */
const beingAsked = async () => {
	const home = await macWithPhone();
	const asked = home.mac.turnOn();

	return { ...home, asked, call: await soon(home.between.call()) };
};

/** The same with its daemon started again, which the service hasn't accepted yet. */
const justStarted = async () => {
	const home = await macWithPhone();
	const mac = restarted(home.mac);
	const asked = mac.start();

	return { ...home, mac, asked, call: await soon(home.between.call()) };
};

describe("the door", () => {
	it("waits until the first `seen` has come and every order it said waits is carried out", async () => {
		const { mac, phone, call, keeper } = await beingAsked();
		const wire = call.take();
		const [first, last] = [orderTo((await newKey()).id), orderTo(phone.device.id)];
		const waiting = [first.order, last.order];
		await give(wire, { type: "seen", seen: heldBy(keeper), waiting });

		expect(mac.door).toBe("waiting");
		expect(await phone.reach(mac)).toMatchObject({ why: "waiting" });
		await give(wire, first);
		await give(wire, first);
		expect(mac.door).toBe("waiting");
		await give(wire, last);
		expect(mac.door).toBe("open");
		expect(await phone.reach(mac)).toEqual({ why: "not listed" });
	});

	it("stays closed when the first `seen` doesn't say which removals wait", async () => {
		const { mac, phone, call, keeper, time } = await beingAsked();
		const wire = call.take();
		await give(wire, { type: "seen", seen: heldBy(keeper) });
		expect(wire.over).toBe(true);
		time.pass(10_000);
		await settle();

		// It is badly formed, and still an answer, so it is no silence either.
		expect(mac.door).toBe("waiting");
		expect(await phone.reach(mac)).toMatchObject({ why: "waiting" });
	});

	it("does nothing that comes before the first `seen`", async () => {
		const { mac, phone, call } = await beingAsked();
		const wire = call.take();
		await give(wire, { type: "removal", order: madeId(), ask: madeId(), device: phone.device.id });

		expect(wire.said).toEqual([]);
		expect(mac.listed).toHaveLength(1);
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

	it("that silence opened shuts when the service says a removal waits", async () => {
		const { mac, phone, between, time, keeper } = await macWithPhone();
		const open = await phone.reach(mac);
		void mac.turnOn();
		const call = await soon(between.call());
		time.pass(10_000);
		await expect.poll(() => mac.door).toBe("open");
		expect("visit" in open && (await open.visit.send())).toBe(true);
		const wire = call.take();
		const order = orderTo(phone.device.id);
		await give(wire, { type: "seen", seen: heldBy(keeper), waiting: [order.order] });

		expect(mac.door).toBe("waiting");
		const sent = "visit" in open && open.visit.send();
		await give(wire, order);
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
		await give(wire, { type: "seen", seen: { number, print, sig }, waiting: [] });

		expect(mac.door).toBe("waiting");
		expect(wire.said).toEqual([]);

		// Silence doesn't open it from here on, on this connection or a later one.
		await wire.give({ closed: 1006 });
		mac.reconnect();
		const next = await soon(between.call());
		time.pass(10_000);
		await settle();
		expect(mac.door).toBe("waiting");
		expect(await phone.reach(mac)).toMatchObject({ why: "waiting" });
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
		expect(await phone.reach(mac)).toMatchObject({ why: "waiting" });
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
		const mac = restarted(before);
		mac.networkIs(false);
		void mac.start();
		time.pass(60_000);
		await settle();
		expect(mac.door).toBe("waiting");
		expect(between.calls).toBe(0);
		mac.networkIs(true);
		await keeper.serve(await soon(between.call()));
		expect(mac.door).toBe("open");
	});

	it("believes no first `seen` that was on its way while the Mac slept", async () => {
		const { mac, time, call, between, keeper } = await beingAsked();
		const wire = call.take();
		time.sleep(60_000);
		await give(wire, { type: "seen", seen: heldBy(keeper), waiting: [] });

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

		// A use waits with it, for 25 seconds at most, and a short break cuts nobody off.
		const asked = open.visit.ask(async () => "done");
		await nextTry(time);
		await keeper.serve(await between.call());

		expect(await asked).toBe("done");
		expect(open.visit.isOpen()).toBe(true);
	});

	it("cuts off a connection whose use has waited 25 seconds with it", async () => {
		const { mac, phone, wire, time, between } = await macWithPhone();
		const open = await phone.reach(mac);

		if (!("visit" in open)) {
			throw new Error(open.why);
		}

		time.sleep(60_000);
		let done = 0;

		const asked = open.visit.ask(async () => {
			done += 1;

			return "done";
		});

		(await soon(between.call())).refuse(403, "forbidden");
		expect(wire.over).toBe(true);
		await settle();
		time.pass(24_999);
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

		const order = {
			type: "removal",
			order: madeId(),
			ask: madeId(),
			device: phone.device.id,
		} as const;

		keeper.orders = [order];

		// What it had been sent before it slept, with the door's first use after.
		await give(wire, { type: "seen", seen: heldBy(keeper), waiting: [] });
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

const DAY = 24 * 3_600_000;

/** A Mac whose door silence opened, 10 seconds after a call that is still out. */
const openBySilence = async () => {
	const home = await beingAsked();
	home.time.pass(10_000);
	await until(async () => home.mac.door === "open");

	return home;
};

/** Passes time in steps, and has every call that comes get what `answer` gives it. */
const passWith = async (
	{ time, between }: { readonly time: Time; readonly between: Between },
	millis: number,
	answer: (call: Call) => void,
	step = 10_000,
) => {
	for (let left = millis; left > 0; left -= step) {
		time.pass(Math.min(step, left));
		// oxlint-disable-next-line no-await-in-loop -- one after another
		await settle();

		while (between.calls > 0) {
			// oxlint-disable-next-line no-await-in-loop -- as above
			answer(await between.call());
		}

		// oxlint-disable-next-line no-await-in-loop -- as above
		await settle();
	}
};

/** Passes time until the next call is made, a second at a time, and gives it `answer`. */
const answerNext = async (
	{ time, between }: { readonly time: Time; readonly between: Between },
	answer: (call: Call) => void,
) => {
	await until(async () => {
		if (between.calls === 0) {
			time.pass(1000);
			await settle();
		}

		return between.calls > 0;
	});
	answer(await between.call());
	await settle();
};

const getsNothing = (call: { readonly refuse: (status: number, code: string) => void }) => {
	call.refuse(503, "");
};

/** A silence that begins with `first`: each call fails at once, and the door opens as 10 seconds are up. */
const opensFrom = async (home: Pick<Hearing, "mac" | "time" | "between">, first: Call) => {
	const { mac, time, between } = home;
	getsNothing(first);
	await settle();
	expect(mac.door).toBe("waiting");
	await passWith(home, 9999, getsNothing, 1111);
	expect(mac.door).toBe("waiting");
	time.pass(1);
	getsNothing(await soon(between.call()));
	await until(async () => mac.door === "open");
};

describe("silence", () => {
	it("opens no door where the service hasn't accepted this Mac since its daemon started", async () => {
		const home = await justStarted();
		const { mac, time, phone } = home;

		for (const millis of [10_000, 3_590_000, DAY]) {
			time.pass(millis);
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await settle();
			expect(mac.door).toBe("waiting");
		}

		expect(mac.waiting?.why).toContain("24 hours");
		expect(await phone.reach(mac)).toMatchObject({ why: "waiting" });
	});

	it("opens it 10 seconds after a call that hangs was made, and not before", async () => {
		const { mac, asked, time } = await beingAsked();
		time.pass(9999);
		await settle();
		expect(mac.door).toBe("waiting");
		time.pass(1);
		expect(await soon(asked)).toBe("silence");
		expect(mac.door).toBe("open");
	});

	it("opens it on a call that got nothing, which is made as the 10 seconds are up", async () => {
		const { mac, call, between, time } = await beingAsked();
		getsNothing(call);

		for (const wait of [1000, 2000, 4000]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			getsNothing(await callAfter(time, between, wait));
		}

		// The next would come 8 seconds after the last, 15 after the first.
		const last = await callAfter(time, between, 3000);
		await settle();
		expect(mac.door).toBe("waiting");
		getsNothing(last);
		await until(async () => mac.door === "open");
	});

	it("holds it open for 24 hours after the last acceptance, and shuts it then", async () => {
		const home = await macWithPhone();
		const { mac, time, wire, phone } = home;
		const since = time.always();

		// Each `ping` that is answered is one.
		for (let n = 0; n < 2; n += 1) {
			time.pass(30_000);
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await settle();
		}

		await wire.give({ closed: 1011 });
		await passWith(home, DAY - 120_000, getsNothing, 3_600_000);
		expect(mac.door).toBe("open");
		time.pass(since + 60_000 + DAY - time.always() - 1);
		await settle();
		expect(mac.door).toBe("open");
		time.pass(1);
		await settle();
		expect(mac.door).toBe("waiting");
		expect(await phone.reach(mac)).toMatchObject({ why: "waiting" });
		await passWith(home, 60_000, getsNothing);
		expect(mac.door).toBe("waiting");
	});

	it.each([
		[10_001, "open"],
		[10_000, "waiting"],
	])(
		"counts those 24 hours asleep too: with %i ms left as it wakes, the door is %s",
		async (left, door) => {
			const { mac, time, between, phone, keeper } = await macWithPhone();

			// It has slept before it is accepted, too.
			time.sleep(3_600_000);
			await phone.reach(mac);
			await keeper.serve(await soon(between.call()));
			expect(mac.door).toBe("open");
			time.sleep(DAY - left);
			await phone.reach(mac);
			await soon(between.call());
			time.pass(10_000);
			await settle();
			expect(mac.door).toBe(door);
			time.pass(1);
			await settle();
			expect(mac.door).toBe("waiting");
		},
	);

	it("isn't what our own 503s are, nor do they count as an acceptance", async () => {
		const home = await macWithPhone();
		const { mac, wire } = home;
		await wire.give({ closed: 1011 });

		await passWith(
			home,
			23 * 3_600_000,
			(call) => {
				call.refuse(503, "retry_later");
			},
			3_600_000,
		);
		expect(mac.door).toBe("waiting");
		await passWith(home, 600_000, getsNothing, 60_000);
		expect(mac.door).toBe("open");
		await passWith(home, 3_600_000, getsNothing, 600_000);
		expect(mac.door).toBe("waiting");
	});

	it.each([
		["Connect being turned off", async ({ mac }: Hearing) => mac.turnOff()],
		[
			"a refusal",
			async ({ mac, wire }: Hearing) => {
				await wire.give({ closed: 4006 });
				await until(async () => mac.refused);
			},
		],
		[
			"a list that was behind",
			async ({ mac, phone, wire }: Hearing) => {
				const old = mac.storage.copy();
				await mac.remove(entryOf(mac, phone.device).entry);
				await wire.quiet();
				mac.storage.putBack(old);
				await phone.reach(mac);
				await until(async () => !mac.on);
			},
		],
		[
			"a removal that waits, though that was read late and ended with the list",
			async ({ mac, wire, time, between, keeper }: Hearing) => {
				await wire.give({ closed: 1011 });
				mac.reconnect();
				const next = (await soon(between.call())).take();
				await settle();
				time.sleep(60_000);
				void next.give({ said: "pong" });
				void next.give({
					said: JSON.stringify({ type: "seen", seen: heldBy(keeper), waiting: [madeId()] }),
				});
				await settle();
				expect(mac.waiting?.why).toContain("removed");
				await mac.clear();
			},
		],
	])("opens no door after %s, until the service has accepted this Mac again", async (_, hear) => {
		const home = await macWithPhone();
		const { mac, between, time, keeper } = home;
		await hear(home);
		await settle();
		void mac.turnOn();
		await silence(time);
		expect(mac.door).not.toBe("open");

		// Where it was refused, this is the call of a Mac that was registered anew.
		await keeper.serve(await lastOf(between));
		await until(async () => mac.door === "open");
	});

	it("opens no door at the service a Mac has moved to, which never accepted it", async () => {
		const { mac, time, next, at } = await movedUnheard();
		expect(mac.door).toBe("open");
		const third = new Between("https://third.example.com");
		await at.give({ closed: 1006 });
		const moving = mac.turnOn(third, true);
		(await lastOf(next)).refuse(503, "");
		await soon(third.call());
		await silence(time);
		expect(mac.door).toBe("waiting");
		await new Keeper().serve(await lastOf(third));
		await moving;
	});

	/** Every answer that isn't an accepted first `seen`. */
	const answers: ReadonlyArray<readonly [string, (call: Call) => void]> = [
		[
			"our own 503",
			(call) => {
				call.refuse(503, "retry_later");
			},
		],
		[
			"a 503 of ours that can't be read",
			(call) => {
				call.refuse(503, "a, b");
			},
		],
		[
			"a 429",
			(call) => {
				call.refuse(429, "rate.limited");
			},
		],
		[
			"a 403 of somebody else's",
			(call) => {
				call.refuse(403, "");
			},
		],
		[
			"a 404 of somebody else's",
			(call) => {
				call.refuse(404, "");
			},
		],
		[
			"a connection that opens",
			(call) => {
				call.take();
			},
		],
		[
			"one that closes at once",
			(call) => {
				void call.take().give({ closed: 1011 });
			},
		],
	];

	it.each(answers)("that opened the door ends with %s, which shuts it", async (_, answer) => {
		const { mac, call, phone } = await openBySilence();
		answer(call);
		await settle();
		expect(mac.door).toBe("waiting");
		expect(await phone.reach(mac)).toMatchObject({ why: "waiting" });
	});

	it.each(answers)(
		"is counted anew after %s, from the next call that gets nothing",
		async (_, answer) => {
			const { mac, call, time, between } = await beingAsked();
			time.pass(9000);
			answer(call);
			await settle();

			// One that gives nothing is given up, and nothing else here takes 30 seconds.
			if (between.calls === 0) {
				time.pass(1000);
				await settle();
			}

			time.pass(between.calls === 0 ? 20_000 : 0);
			await settle();
			time.pass(between.calls === 0 ? 1000 : 0);
			await opensFrom({ mac, time, between }, await soon(between.call()));
			expect(mac.waiting).toBeUndefined();
		},
	);

	it.each([
		["none", [], "open"],
		["an empty one", [""], "waiting"],
		["two that differ", ["retry_later", "not_ready"], "waiting"],
	])("goes by the service's own header on a 503: with %s", async (_, own, door) => {
		const { mac, call, time } = await beingAsked();
		const headers = new Headers(own.map((code) => ["Loopback-Connect-Refusal", code]));
		const came = calledBy(new Response(null, { status: 503, headers }));
		time.pass(10_000);
		await settle();
		expect("code" in came && call.refuse(came.status, came.code)).toBeUndefined();
		await settle();
		expect(mac.door).toBe(door);
	});

	it("isn't a connection that opens and gives nothing, which is given up after 30 seconds", async () => {
		const { mac, call, time, between } = await beingAsked();
		time.pass(5000);
		const wire = call.take();
		await settle();
		time.pass(24_999);
		await settle();
		expect([mac.door, wire.over]).toEqual(["waiting", false]);
		time.pass(1);
		await settle();
		expect([mac.door, wire.over]).toEqual(["waiting", true]);
		await callAfter(time, between, 1000);
	});

	it("is no more than 30 seconds of one call, whose answer still counts until then", async () => {
		const { mac, call, time } = await openBySilence();
		time.pass(19_999);
		await settle();
		expect(mac.door).toBe("open");
		call.refuse(503, "retry_later");
		await settle();
		expect(mac.door).toBe("waiting");
	});

	it("still hears a refusal in the answer to a call that was given up", async () => {
		const { mac, call, time } = await openBySilence();
		time.pass(20_000);
		await settle();
		call.refuse(401, "mac.unknown");
		await until(async () => mac.refused);
		expect(mac.door).toBe("closed");
	});

	it("counts nothing from before a sleep, nor a call that fails as the Mac wakes", async () => {
		const { mac, call, time, between } = await beingAsked();
		time.pass(9999);
		time.sleep(3_600_000);
		time.pass(1);
		getsNothing(call);
		await settle();
		await opensFrom({ mac, time, between }, await soon(between.call()));
		expect(mac.waiting).toBeUndefined();
	});

	it("goes by no other call than the one for a connection", async () => {
		const { mac, time, between } = await beingAsked();
		mac.macs.keep([{ id: "other", name: "Other", alg: ALG }], between.store);
		between.answerMacs = () => ({ status: 503, code: "retry_later" });
		time.pass(9999);
		await mac.callFor("other");
		time.pass(1);
		await settle();
		expect(between.macsAsked).toBe(1);
		expect(mac.door).toBe("open");

		// Nor does one that's answered shut it again.
		between.answerMacs = () => ({ macs: [] });
		time.pass(19_999);
		await mac.callFor("other");
		expect(mac.door).toBe("open");
	});
});

describe("a door that waits", () => {
	it("says why and since when, at the Mac and to a device", async () => {
		const { mac, phone, wire, time, between, keeper } = await macWithPhone();
		expect(mac.waiting).toBeUndefined();
		const at = time.date();
		await wire.give({ closed: 1011 });
		await nextTry(time);
		(await soon(between.call())).refuse(429, "rate.limited");
		await settle();
		const since = mac.waiting?.since ?? "";
		expect(Math.abs(Date.parse(since) - at)).toBeLessThan(900);
		expect(mac.waiting?.why).toContain("429");
		expect(await phone.reach(mac)).toEqual({ why: "waiting", since });

		// Another wait is told from when that one began.
		await nextTry(time, 2000);
		const next = await keeper.serve(await soon(between.call()));
		expect(mac.waiting).toBeUndefined();
		time.pass(30_000);
		await settle();
		await next.give({ closed: 1011 });
		await settle();
		expect(Date.parse(mac.waiting?.since ?? "") - at).toBeGreaterThan(32_000);
	});
});

/** Whether a promise has come to anything by now. */
const cameOf = async <Came>(coming: Promise<Came>) => {
	await settle();

	return Promise.race([coming, settle().then(() => "still held")]);
};

/** What a device at the door comes to, where every call the Mac makes meanwhile gets nothing. */
const inSilence = async <Came>(
	{ time, between }: { readonly time: Time; readonly between: Between },
	coming: Promise<Came>,
): Promise<Came> => {
	let hasCome = false;

	void coming.then(() => {
		hasCome = true;
	});

	await until(async () => {
		if (!hasCome) {
			await answerNext({ time, between }, getsNothing);
		}

		return hasCome;
	});

	return coming;
};

describe("a device that comes to a door that silence opened", () => {
	it("comes in once a call made for it got nothing, and within 20 seconds", async () => {
		const { mac, phone, time, between, call } = await openBySilence();
		getsNothing(call);
		await settle();
		await callAfter(time, between, 1000);
		time.pass(1000);
		const coming = phone.reach(mac);

		// The call that was out when it came is out for 10 seconds before it is given up for the device.
		expect(await cameOf(coming)).toBe("still held");
		time.pass(8999);
		expect(await cameOf(coming)).toBe("still held");
		expect(between.calls).toBe(0);
		time.pass(1);
		await soon(between.call());
		expect(await cameOf(coming)).toBe("still held");
		time.pass(9999);
		expect(await cameOf(coming)).toBe("still held");
		time.pass(1);
		expect(await soon(coming)).toHaveProperty("visit");
	});

	it("has the next call made at once, a second after the last, and comes in as that fails", async () => {
		const { mac, phone, time, between, call } = await openBySilence();
		getsNothing(call);
		await settle();

		// The waits have grown, so the next would be 4 seconds away.
		getsNothing(await callAfter(time, between, 1000));
		getsNothing(await callAfter(time, between, 2000));
		await settle();
		const coming = phone.reach(mac);
		expect(await cameOf(coming)).toBe("still held");
		const its = await callAfter(time, between, 1000);
		expect(await cameOf(coming)).toBe("still held");
		getsNothing(its);
		expect(await soon(coming)).toHaveProperty("visit");
	});

	it("never comes in where the service is back and says that it was removed", async () => {
		const { mac, phone, time, between, keeper, call } = await openBySilence();
		getsNothing(call);
		await settle();
		expect(await inSilence({ time, between }, phone.reach(mac))).toHaveProperty("visit");
		const coming = phone.reach(mac);
		await settle();
		keeper.orders = [{ type: "removal", order: madeId(), ask: madeId(), device: phone.device.id }];
		time.pass(1000);
		await keeper.serve(await soon(between.call()));
		expect(await soon(coming)).toMatchObject({ why: "not listed" });
		expect(mac.door).toBe("open");
	});

	it("is held for 25 seconds, where an answer shut the door, and then told that it waits", async () => {
		const { mac, phone, time, between, call } = await openBySilence();
		getsNothing(call);
		await settle();
		const coming = phone.reach(mac);
		await settle();
		const began = time.awake();
		time.pass(1000);
		(await soon(between.call())).refuse(503, "retry_later");
		await settle();
		time.pass(began + 24_999 - time.awake());
		expect(await cameOf(coming)).toBe("still held");
		time.pass(1);
		expect(await soon(coming)).toMatchObject({ why: "waiting" });
	});

	it("can't keep the Mac from hearing the service by coming again and again", async () => {
		const { mac, phone, time, between, keeper, call } = await openBySilence();
		getsNothing(call);
		await settle();
		time.pass(1000);
		const slow = await soon(between.call());
		const coming: Array<Promise<object>> = [];

		for (let n = 0; n < 9; n += 1) {
			coming.push(phone.reach(mac));
			time.pass(1000);
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await settle();
		}

		expect(between.calls).toBe(0);
		keeper.orders = [{ type: "removal", order: madeId(), ask: madeId(), device: phone.device.id }];
		await keeper.serve(slow);

		for (const one of await Promise.all(coming)) {
			expect(one).toMatchObject({ why: "not listed" });
		}
	});

	it("brings about no call where its key isn't on the list", async () => {
		const { mac, time, between, call } = await openBySilence();
		getsNothing(call);
		await settle();
		const stranger = await newPhone(between, time, "Stranger");
		expect(await mac.knock(stranger.device.person.public)).toMatchObject({ why: "not listed" });
		time.pass(999);
		await settle();
		expect(between.calls).toBe(0);
	});

	it("doesn't hold up those that are in, and counts as one of its 32 while it is held", async () => {
		const { mac, phone, time, between, call } = await openBySilence();
		getsNothing(call);
		await settle();
		const open = await inSilence({ time, between }, phone.reach(mac));
		const held = Array.from({ length: 31 }, async () => phone.reach(mac));

		await settle();
		expect(await cameOf(phone.reach(mac))).toEqual({ why: "32 connections" });
		expect("visit" in open && (await open.visit.send())).toBe(true);
		const came = await inSilence({ time, between }, Promise.all(held));
		expect(came.filter((one) => "visit" in one)).toHaveLength(31);
	});
});

/** The Mac was told that one waits, and lost the service before it heard which. */
const toldOfOne = async () => {
	const home = await beingAsked();
	const wire = home.call.take();
	const order = orderTo(home.phone.device.id);
	await give(wire, { type: "seen", seen: heldBy(home.keeper), waiting: [order.order] });

	return { ...home, wire, order };
};

type Told = Awaited<ReturnType<typeof toldOfOne>>;

describe("a removal that waits", () => {
	it("keeps the door shut through a lost connection, silence and a restart", async () => {
		const { mac, phone, wire, time, between, keeper, order } = await toldOfOne();
		await wire.give({ closed: 1006 });
		await nextTry(time);
		await soon(between.call());
		time.pass(10_000);
		await settle();
		expect(mac.door).toBe("waiting");
		expect(mac.waiting?.why).toContain("removed");
		expect(await phone.reach(mac)).toMatchObject({ why: "waiting" });

		// It isn't stored. A daemon that has just started opens its door for no silence, and hears it again.
		expect(mac.storage.copy()).not.toContain("waits");
		const again = restarted(mac);
		const asked = again.start();
		const call = await soon(between.call());
		time.pass(10_000);
		expect(await soon(asked)).toBe("silence");
		expect(again.door).toBe("waiting");
		expect(await phone.reach(again)).toMatchObject({ why: "waiting" });

		keeper.orders = [order];
		await keeper.serve(call);
		expect([again.door, again.listed]).toEqual(["open", []]);
	});

	it("is one even where the `seen` that said so isn't one of this Mac's", async () => {
		const { mac, call, keeper } = await beingAsked();
		const { number, print } = heldBy(keeper);
		const sig = await (await newKey()).sign(seenBytes(number, print));
		const said = { number, print, sig };
		await give(call.take(), { type: "seen", seen: said, waiting: [madeId()] });

		expect(mac.door).toBe("waiting");
	});

	it("is held from the moment it is heard, though storage can't be read", async () => {
		const { mac, phone, call, time, between, keeper } = await beingAsked();
		mac.storage.readable = false;
		await give(call.take(), { type: "seen", seen: heldBy(keeper), waiting: [madeId()] });
		mac.storage.readable = true;
		mac.reconnect();
		await soon(between.call());
		time.pass(10_000);
		await settle();

		expect(mac.door).toBe("waiting");
		expect(await phone.reach(mac)).toMatchObject({ why: "waiting" });
	});

	it("is over with the last order's write, or there and then where that changes nothing", async () => {
		const { mac, phone, call, keeper } = await beingAsked();
		const wire = call.take();
		const [first, last] = [orderTo(phone.device.id), orderTo((await newKey()).id)];
		const waiting = [first.order, last.order];
		await give(wire, { type: "seen", seen: heldBy(keeper), waiting });
		await give(wire, first);
		expect([mac.door, mac.listed]).toEqual(["waiting", []]);

		// Nothing is taken out, so there is nothing to store, and nothing that could fail to be.
		mac.storage.writable = false;
		const from = mac.storage.written.length;
		await give(wire, last);
		expect([mac.door, mac.storage.written.length]).toEqual(["open", from]);
		expect(wire.said.at(-1)).toContain('"out":[]');
	});

	it("isn't over before its write is, so the door stays shut where that fails", async () => {
		const { mac, phone, wire, between, keeper, order } = await toldOfOne();
		mac.storage.readable = false;
		await give(wire, order);
		mac.storage.readable = true;

		expect(mac.door).toBe("waiting");
		expect(await phone.reach(mac)).toMatchObject({ why: "waiting" });
		keeper.orders = [order];
		await keeper.serve(await soon(between.call()));
		expect([mac.door, mac.listed]).toEqual(["open", []]);
	});

	it("goes on until each that was named is carried out, whatever others are", async () => {
		const { mac, phone, call, keeper } = await beingAsked();
		const wire = call.take();
		const [lost, named] = [orderTo(phone.device.id), orderTo((await newKey()).id)];
		const waiting = [lost.order, named.order];
		await give(wire, { type: "seen", seen: heldBy(keeper), waiting });
		await give(wire, named);
		await give(wire, orderTo((await newKey()).id));
		await give(wire, orderTo((await newKey()).id));

		expect(mac.door).toBe("waiting");
		expect(await phone.reach(mac)).toMatchObject({ why: "waiting" });
		await give(wire, lost);
		expect([mac.door, mac.listed]).toEqual(["open", []]);
	});

	it("takes every one of them on one connection, and not some on each of two", async () => {
		const { mac, phone, call, time, between, keeper } = await beingAsked();
		const first = call.take();
		const [one, other] = [orderTo((await newKey()).id), orderTo(phone.device.id)];
		const waiting = [one.order, other.order];
		await give(first, { type: "seen", seen: heldBy(keeper), waiting });
		await give(first, one);
		await first.give({ closed: 1006 });
		await nextTry(time);
		const second = (await soon(between.call())).take();
		await give(second, { type: "seen", seen: heldBy(keeper), waiting });
		await give(second, other);

		expect(mac.door).toBe("waiting");
		await give(second, one);
		expect(mac.door).toBe("open");
	});

	it("is over when a later first `seen` that is accepted says none does, and only then", async () => {
		const { mac, wire, time, between, keeper } = await toldOfOne();
		await wire.give({ closed: 1006 });
		await nextTry(time);
		const { number, print } = heldBy(keeper);
		const sig = await (await newKey()).sign(seenBytes(number, print));
		const unsigned = (await soon(between.call())).take();
		await give(unsigned, { type: "seen", seen: { number, print, sig }, waiting: [] });
		expect(mac.door).toBe("waiting");

		mac.reconnect();
		await keeper.serve(await soon(between.call()));
		expect(mac.door).toBe("open");
	});

	it("starts at any order that can't be stored, with the door open and none said to wait", async () => {
		const { mac, phone, wire, time, between, keeper } = await macWithPhone();

		const order = {
			type: "removal",
			order: madeId(),
			ask: madeId(),
			device: phone.device.id,
		} as const;

		mac.storage.readable = false;
		await give(wire, order);
		mac.storage.readable = true;

		expect(mac.door).toBe("waiting");
		const call = await soon(between.call());
		time.pass(10_000);
		await settle();
		expect(mac.door).toBe("waiting");
		expect(await phone.reach(mac)).toMatchObject({ why: "waiting" });

		keeper.orders = [order];
		await keeper.serve(call);
		expect([mac.door, mac.listed]).toEqual(["open", []]);
	});

	it("is over when the person clears the list, as nobody is left on it", async () => {
		const { mac } = await toldOfOne();
		expect(mac.door).toBe("waiting");
		await mac.clear();
		expect([mac.door, mac.listed]).toEqual(["open", []]);
	});

	it.each([
		["the list is cleared", async ({ mac }: Told) => mac.clear()],
		["it is carried out", async ({ wire, order }: Told) => give(wire, order)],
	])(
		"leaves no acceptance behind once %s, so silence opens no door before a `ping` is answered",
		async (_, end) => {
			for (const [isAnswered, door] of [
				[false, "waiting"],
				[true, "open"],
			] as const) {
				// oxlint-disable-next-line no-await-in-loop -- one after another
				const told = await toldOfOne();
				const { mac, wire, time, between } = told;
				expect(mac.door).toBe("waiting");

				// A `ping` answered while it waits is no acceptance either.
				time.pass(30_000);
				// oxlint-disable-next-line no-await-in-loop -- as above
				await settle();
				// oxlint-disable-next-line no-await-in-loop -- as above
				await end(told);
				expect(mac.door).toBe("open");

				if (isAnswered) {
					time.pass(30_000);
					// oxlint-disable-next-line no-await-in-loop -- as above
					await settle();
				}

				// oxlint-disable-next-line no-await-in-loop -- as above
				await wire.give({ closed: 1006 });
				// oxlint-disable-next-line no-await-in-loop -- as above
				await nextTry(time);
				// oxlint-disable-next-line no-await-in-loop -- as above
				await soon(between.call());
				time.pass(10_000);
				// oxlint-disable-next-line no-await-in-loop -- as above
				await settle();
				expect(mac.door).toBe(door);
			}
		},
	);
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
		await give(wire, { type: "removal", order: madeId(), ask: madeId(), device: phone.device.id });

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
		expect(writtenSince(mac, from)[2]).toMatchObject({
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
		await give(first, { type: "seen", seen: heldBy(keeper), waiting: [] });
		await give(first, { type: "seen", seen: heldBy(keeper) });
		await give(first, { type: "seen", seen: heldBy(keeper) });
		await first.give({ closed: 1006 });
		expect(await soon(kept)).toBe("the old service hasn't heard");

		const unsigned = mac.turnOn(next);
		const second = (await soon(between.call())).take();
		const sig = await (await newKey()).sign(seenBytes(number + 9, print));
		await give(second, { type: "seen", seen: { number: number + 9, print, sig }, waiting: [] });
		expect(await soon(unsigned)).toBe("the old service hasn't heard");
		expect(second.said).toEqual([]);
	});

	it("is taken as heard when the old one holds another version under that number", async () => {
		const { mac, between, next, there } = await movedUnheard();
		const [{ seen } = {}] = item(mac).owed;
		const again = restarted(mac);
		void again.start();
		await there.serve(await soon(next.call()));
		mac.setup.time.pass(1000);
		const wire = (await soon(between.call())).take();
		const other = await seenBy(mac, seen?.number ?? 0);
		expect(other.print).not.toBe(seen?.print);
		await give(wire, { type: "seen", seen: other, waiting: [] });
		await until(async () => item(again).owed.length === 0);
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

		const again = restarted(mac);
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
		await give(old, { type: "removal", order: madeId(), ask: madeId(), device: phone.device.id });
		await give(old, { type: "seen", seen: heldBy(keeper), waiting: [] });
		await give(old, { type: "removal", order: madeId(), ask: madeId(), device: phone.device.id });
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
		const again = restarted(mac);
		const asked = again.start();
		await there.serve(await soon(next.call()));

		expect(await soon(asked)).toBe("known");
		expect(between.calls).toBe(0);
	});

	it("has at most 4 that are owed: a fifth lets the oldest go, once the person heard which", async () => {
		const { mac, between } = await aboutToMove();

		const all = [
			between,
			...Array.from({ length: 5 }, (_, n) => new Between(`https://n${n + 1}.example.com`)),
		];

		/** Moves on from the nth, which can't be told. */
		const on = async (n: number) => {
			const [from = between, next = between] = all.slice(n);
			const moving = mac.turnOn(next, true);
			(await soon(from.call())).refuse(503, "");
			await new Keeper().serve(await soon(next.call()));
			expect(await soon(moving)).toBe("known");
		};

		for (const n of [0, 1, 2, 3]) {
			expect(mac.letsGo(all[n + 1] ?? between)).toBeUndefined();
			// oxlint-disable-next-line no-await-in-loop -- one move after another
			await on(n);
		}

		const addresses = () => mac.owed.map(({ address }) => address);
		expect(addresses()).toEqual(all.slice(0, 4).map(({ address }) => address));

		// Nobody is let go of before the person chose, and the app has said whom that would be.
		const [, , , , last = between, fifth = between] = all;
		expect(mac.letsGo(fifth)?.address).toBe(between.address);
		const refused = mac.turnOn(fifth);
		(await soon(last.call())).refuse(503, "");
		expect(await soon(refused)).toBe("the old service hasn't heard");
		expect(mac.why).toContain(between.address);
		expect(addresses()).toHaveLength(4);

		await on(4);
		expect(addresses()).toEqual(all.slice(1, 5).map(({ address }) => address));
	});

	it("lets none go in a fifth move whose old service can be told", async () => {
		const { mac, between } = await aboutToMove();
		const { stamp, ...stored } = item(mac);
		const seen = await seenBy(mac, 1);

		const owed = [1, 2, 3, 4].map((n) => ({
			address: `https://n${n}.example.com`,
			store: between.store,
			seen,
			leftAt: "2026-12-19T10:00:00.000Z",
		}));

		mac.storage.write(stamp, { ...stored, owed });
		const next = new Between();
		const moving = mac.turnOn(next, true);
		(await soon(between.call())).refuse(401, "mac.unknown");
		await new Keeper().serve(await soon(next.call()));

		expect(await soon(moving)).toBe("known");
		expect(mac.owed).toEqual(owed);
	});

	it("takes a finger for the service it names, and for no other", async () => {
		const { mac, next, between } = await aboutToMove();
		const before = mac.storage.copy();
		const number = mac.freshNumber();

		const signature = await mac.device.approval.sign(
			onBytes(mac.id, number, between.address, between.store, "any"),
		);

		expect(await soon(mac.turnOnWith(number, signature, "any", next, true))).toBe("not approved");
		expect(mac.storage.copy()).toBe(before);
	});
});

/** The Mac's next call, which comes after exactly this long and not a millisecond sooner. */
const callAfter = async (time: Time, between: Between, millis: number) => {
	await settle();
	time.pass(millis - 1);
	await settle();
	expect(between.calls, `before ${millis}`).toBe(0);
	time.pass(1);

	return soon(between.call());
};

/** A Mac at home, whose waits aren't varied. */
const punctual = async () => {
	const home = await macWithPhone();

	return home;
};

/** A Mac that has been closed three times, and waits 8 seconds next. */
const closedThrice = async () => {
	const home = await punctual();
	const { wire, time, between, keeper } = home;
	let last = wire;

	for (const wait of [1, 2, 4]) {
		// oxlint-disable-next-line no-await-in-loop -- one connection after another
		await last.give({ closed: 1011 });
		// oxlint-disable-next-line no-await-in-loop -- as above
		last = await keeper.serve(await callAfter(time, between, wait * 1000));
	}

	return { ...home, last };
};

describe("the waits between a Mac's tries", () => {
	it.each([
		[1011, [1, 2, 4, 8, 16, 32, 60, 60]],
		[1006, [1, 2, 4, 8, 16, 32, 60, 60]],
		[4005, [1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300]],
		[4009, [1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300]],
	])("double after a %i, up to the longest there is", async (code, waits) => {
		const { wire, time, between, keeper } = await punctual();
		let last = wire;

		for (const wait of waits) {
			// oxlint-disable-next-line no-await-in-loop -- one connection after another
			await last.give({ closed: code });
			// oxlint-disable-next-line no-await-in-loop -- as above
			last = await keeper.serve(await callAfter(time, between, wait * 1000));
		}

		expect(last.over).toBe(false);
	});

	it("are a minute at most again after another code than those two", async () => {
		const { wire, time, between, keeper } = await punctual();
		let last = wire;

		for (const [code, wait] of [
			...[1, 2, 4, 8, 16, 32, 64, 128].map((each) => [4005, each] as const),
			[1011, 60] as const,
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one connection after another
			await last.give({ closed: code });
			// oxlint-disable-next-line no-await-in-loop -- as above
			last = await keeper.serve(await callAfter(time, between, wait * 1000));
		}

		expect(last.over).toBe(false);
	});

	it.each([
		[60_000, 1000],
		[59_999, 8000],
	])("after a connection that held for %i ms are %i ms", async (held, wait) => {
		const { last, time, between } = await closedThrice();
		time.pass(30_000);
		await settle();
		time.pass(held - 30_000);
		await settle();
		await last.give({ closed: 1011 });
		await callAfter(time, between, wait);
		expect(between.calls).toBe(0);
	});

	it.each(["a sleep", "a network that came back"])("start over after %s", async (what) => {
		const { last, time, between, mac, phone } = await closedThrice();
		await last.give({ closed: 1011 });
		await settle();

		if (what === "a sleep") {
			time.sleep(60_000);
			await phone.reach(mac);
		} else {
			mac.networkIs(false);
			mac.networkIs(true);
		}

		(await soon(between.call())).refuse(503, "");
		await callAfter(time, between, 1000);
		expect(between.calls).toBe(0);
	});

	it("are each a little shorter than that, and not all the same", () => {
		const time = new Time();
		const each = Array.from({ length: 50 }, () => new Waits(time).next());

		expect(new Set(each).size).toBeGreaterThan(40);
		expect(Math.min(...each)).toBeGreaterThan(900 - 1);
		expect(Math.max(...each)).toBeLessThanOrEqual(1000);
	});

	it("go on after a call that hangs for 30 seconds, whose late connection is closed", async () => {
		const { wire, time, between, keeper, mac } = await punctual();
		await wire.give({ closed: 1011 });
		const hangs = await callAfter(time, between, 1000);
		await settle();
		time.pass(30_000);
		const next = await callAfter(time, between, 2000);
		const late = hangs.take();
		await settle();

		expect(late.over).toBe(true);
		await keeper.serve(next);
		expect(mac.door).toBe("open");
	});
});

/** A Mac turned off while its service was out of reach. */
const offUnheard = async () => {
	const home = await punctual();
	await home.wire.give({ closed: 1006 });
	await home.mac.turnOff();

	return home;
};

/** A Mac turned off, whose service has given the `seen` of that back. */
const offAndHeard = async () => {
	const home = await punctual();
	const { mac, time, between, keeper } = home;
	await mac.turnOff();
	await keeper.serve(await callAfter(time, between, 1000));
	await until(async () => !item(mac).owes);

	return home;
};

describe("a Mac turned off while its service can't be reached", () => {
	it("goes on telling it after a restart, with Connect off, until that gives the `seen` back", async () => {
		const { mac, between, time, keeper, phone } = await offUnheard();
		const { print } = item(mac);

		expect(writtenSince(mac, -1)).toMatchObject([{ on: false, owes: true }]);
		const again = restarted(mac);
		expect(await again.start()).toBe("over");
		(await callAfter(time, between, 1000)).refuse(503, "");
		(await callAfter(time, between, 2000)).refuse(429, "rate.limited");
		const call = await callAfter(time, between, 4000);
		keeper.orders = [{ type: "removal", order: madeId(), ask: madeId(), device: phone.device.id }];
		await keeper.serve(call);
		await until(async () => !item(again).owes);

		// Nothing else it said counted.
		expect(heldBy(keeper).print).toBe(print);
		expect(item(again)).toMatchObject({ print, on: false });
		expect([again.door, again.listed.length]).toEqual(["closed", 1]);
		time.pass(60_000);
		await settle();
		expect(between.calls).toBe(0);
	});

	it("opens no door at a first `seen` that is accepted meanwhile, as Connect is off", async () => {
		const { mac, between, time, keeper } = await offUnheard();
		const wire = (await callAfter(time, between, 2000)).take();
		await give(wire, { type: "seen", seen: heldBy(keeper), waiting: [] });
		await settle();
		expect([mac.on, mac.door]).toEqual([false, "closed"]);
	});

	it("tells it the newest version, where the list changed since", async () => {
		const { mac, between, time, keeper, phone } = await offUnheard();
		const call = await callAfter(time, between, 2000);
		await mac.remove(entryOf(mac, phone.device).entry);
		await keeper.serve(call);
		await until(async () => !item(mac).owes);

		expect(heldBy(keeper).print).toBe(item(mac).print);
	});

	it.each([
		[
			"a device removed",
			async (mac: Mac, phone: Phone) => mac.remove(entryOf(mac, phone.device).entry),
		],
		["the list emptied", async (mac: Mac) => mac.clear()],
	])(
		"tells it of each change after that too, as %s, and goes on until it has",
		async (_, change) => {
			const { mac, between, time, keeper, phone } = await offAndHeard();
			await settle();
			expect(between.calls).toBe(0);
			await change(mac, phone);
			expect(item(mac)).toMatchObject({ on: false, owes: true });
			(await soon(between.call())).refuse(503, "");
			await answerNext({ time, between }, (call) => {
				void keeper.serve(call);
			});
			await until(async () => !item(mac).owes);
			expect(heldBy(keeper).print).toBe(item(mac).print);
			await silence(time);
			expect(between.calls).toBe(0);
		},
	);

	it("has told it of a phone removed then, so an item put back from before brings none back", async () => {
		const { mac, between, keeper, phone } = await offAndHeard();
		const old = mac.storage.copy();
		await mac.remove(entryOf(mac, phone.device).entry);
		await keeper.serve(await soon(between.call()));
		await until(async () => !item(mac).owes);
		mac.storage.putBack(old);
		const again = restarted(mac);
		await again.start();
		void again.turnOn();
		await keeper.serve(await soon(between.call()));
		await until(async () => again.door !== "waiting");
		expect(await phone.reach(again)).not.toHaveProperty("visit");
		expect([again.on, again.listed]).toEqual([false, []]);
	});

	it("stops telling it once Connect is on there again", async () => {
		const { mac, between, time, keeper } = await offUnheard();
		const on = mac.turnOn();
		await keeper.serve(await soon(between.call()));
		expect(await soon(on)).toBe("known");
		expect(item(mac)).toMatchObject({ on: true, owes: false });
		await settle();
		time.pass(10_000);
		await settle();
		expect(between.calls).toBe(0);
	});

	it("stops telling it once that doesn't know this Mac", async () => {
		const { mac, between, time } = await offUnheard();
		(await callAfter(time, between, 2000)).refuse(401, "mac.unknown");
		await until(async () => !item(mac).owes);
		expect(mac.on).toBe(false);
	});

	it("tells it too where a list that was behind turned Connect off", async () => {
		const { mac, wire, between, time, keeper, phone } = await punctual();
		const old = mac.storage.copy();
		await mac.remove(entryOf(mac, phone.device).entry);
		await wire.give({ closed: 1006 });
		mac.storage.putBack(old);
		expect(await mac.turnOff()).toBe("the list was an old one");
		expect(item(mac)).toMatchObject({ on: false, owes: true });
		await keeper.serve(await callAfter(time, between, 2000));
		await until(async () => !item(mac).owes);
	});
});

describe("registering a Mac", () => {
	it("removes it first where the service already lists it", async () => {
		const { mac, between, wire, keeper } = await macAtHome();
		await wire.give({ closed: 4006 });
		const { id, name, kind } = statementOf(mac.device, "device");
		const registeredAt = "2026-12-19T10:00:00.000Z";
		between.listed = [{ id, name, kind, alg: ALG, registeredAt, leaving: false }];
		const removedBefore: Array<number> = [];

		between.answerRegistration = () => {
			removedBefore.push(between.removed.length);

			return { done: true, pass: between.pass };
		};

		keeper.held = undefined;
		const on = mac.turnOn();
		await keeper.serve(await soon(between.call()));

		expect(await soon(on)).toBe("known");
		expect(between.removed).toEqual([mac.id]);
		expect(removedBefore).toEqual([1]);
	});

	it("is done anew where its machine key is another than the service accepted", async () => {
		const { mac, between } = await macWithPhone();
		mac.stop();
		const device = await newDevice("mac", "Study Mac");
		const other = new Mac({ ...mac.setup, device, storage: mac.storage });
		mac.setup.time.pass(1000);
		const on = other.turnOn();
		await new Keeper().serve(await soon(between.call()));

		expect(await soon(on)).toBe("known");
		expect(between.registrations.at(-1)?.statement.id).toBe(device.id);
		expect(other.listed).toEqual([]);
	});
});

/** A Mac whose open connections and calls show whether Connect has stopped there. */
const inUse = async () => {
	const home = await macWithPhone();
	const { mac, between, phone } = home;
	const other = await newDevice("mac", "Work Mac");
	mac.macs.keep([{ id: other.id, name: other.name, alg: ALG }], between.store);
	between.answerMacs = () => ({
		macs: [{ id: other.id, registeredAt: "2026-12-19T10:00:00.000Z" }],
	});
	const open = await phone.reach(mac);
	const call = await mac.callFor(other.id);

	const inside = () => ["visit" in open && open.visit.isOpen(), "isOpen" in call && call.isOpen()];

	return { ...home, other, inside };
};

describe("the signed list", () => {
	it("stops all that lets somebody in or goes out to another Mac, once it has ended", async () => {
		const { mac, between, time, phone, other, inside, wire, shelf } = await inUse();
		const approver = entryOf(mac, phone.device);
		const tablet = await newPhone(between, time, "Tablet");
		const holding = await mac.hold();
		const joining = await tablet.join(holding.window);
		shelf.latest = async () => undefined;
		expect(inside()).toEqual([true, true]);
		time.sleep(0);
		time.setWrong(91 * DAY);

		expect(inside()).toEqual([false, false]);
		expect([mac.door, mac.on]).toEqual(["closed", true]);
		expect(mac.stopped).toContain("ended");
		expect(await phone.reach(mac)).toEqual({ why: "closed" });
		expect(await mac.callFor(other.id)).toEqual({ why: "Connect is stopped" });
		const { held } = await typeBoth(holding, joining);
		expect(held.answers).toEqual(["Connect is stopped"]);
		await expect(mac.hold()).rejects.toThrow("stopped");
		await expect(mac.join("window")).rejects.toThrow("stopped");
		const number = mac.freshNumber();
		const entry: Entry = { ...approver, agents: "read", agentsBy: "this-mac" };

		expect(
			await mac.grant(entry, number, await signGrant(mac.device, mac.id, number, entry, "")),
		).toBe("Connect is stopped");

		// The service can only take access away, so that goes on.
		expect(wire.over).toBe(false);
		await give(wire, { type: "removal", order: madeId(), ask: madeId(), device: phone.device.id });
		expect(mac.listed).toEqual([]);
	});

	it("starts Connect again by itself with a good one, which it asks for every hour", async () => {
		const { mac, time, phone, shelf, sign } = await inUse();
		shelf.latest = async () => undefined;
		time.setWrong(91 * DAY);
		expect(mac.door).toBe("closed");
		const asked = shelf.asked;
		const next = await sign(2, { days: 200 });
		shelf.latest = async () => textOf(next);
		time.pass(3_599_999);
		await settle();
		expect(shelf.asked).toBe(asked);
		time.pass(1);
		await until(async () => mac.stopped === undefined);

		expect([shelf.asked, shelf.kept, item(mac).listNumber]).toEqual([asked + 1, next, 2]);
		expect(await phone.reach(mac)).not.toEqual({ why: "closed" });
	});

	it.each([
		["there is none yet", undefined],
		["this app is below the lowest", "0.13.0"],
	])("stops Connect while %s", async (_, lowest) => {
		const { mac, phone, keeper, between, shelf, sign } = await macWithPhone();
		shelf.latest = async () => undefined;
		shelf.kept = lowest === undefined ? undefined : await sign(1, { lowest });
		const again = restarted(mac);
		const asked = again.start();
		await keeper.serve(await soon(between.call()));

		expect(await soon(asked)).toBe("known");
		expect([again.door, again.on]).toEqual(["closed", true]);
		expect(await phone.reach(again)).toEqual({ why: "closed" });
	});

	it("is taken only if it is one of ours, hasn't ended, and isn't older than the last", async () => {
		const { mac, sign, shelf } = await macAtHome();
		const good = await sign(5);
		expect(await mac.takeList(good)).toBe("taken");
		const { sign: another } = await newSigner();
		const later = await sign(6);

		for (const [served, why] of [
			[await another(6), "not a list of ours"],
			[{ ...later, key: "another" }, "not a list of ours"],
			[{ ...later, list: good.list }, "not a list of ours"],
			[await sign(6, { v: 2 }), "not a list of ours"],
			[await sign(6, { days: -1 }), "it has ended"],
			[await sign(4), "an older list"],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await mac.takeList(served)).toBe(why);
		}

		expect(shelf.kept).toBe(good);
		expect(mac.stopped).toBeUndefined();
		expect(await mac.takeList(await sign(5))).toBe("taken");
	});

	it("is in an answer only if that is exactly the text our tool writes", async () => {
		const { shelf, sign } = await macAtHome();
		const next = await sign(2);
		const good = textOf(next);
		const { list, signature, key } = next;

		for (const text of [
			JSON.stringify(next),
			good.trimEnd(),
			good.replaceAll("\t", "  "),
			textOf(next).replace('"list"', '"key": "ours",\n\t"list"'),
			`${JSON.stringify({ key, list, signature }, null, "\t")}\n`,
			textOf({ ...next, list: list + "A".repeat(65_536) }),
			"",
		]) {
			shelf.latest = async () => text;
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await shelf.ask(), text.slice(0, 40)).toBeUndefined();
		}

		shelf.latest = async () => good;
		expect(await shelf.ask()).toEqual({ list, signature, key });
	});

	it("counts from memory where its number can't be stored, so that one that stops Connect does", async () => {
		const { mac, sign, shelf } = await macAtHome();
		const { kept } = shelf;
		mac.storage.writable = false;
		expect(await mac.takeList(await sign(2, { lowest: "99.0.0" }))).not.toBe("taken");
		expect([mac.door, shelf.kept]).toEqual(["closed", kept]);
		expect(await mac.takeList(await sign(1))).toBe("an older list");
		expect(mac.stopped).toContain("too old");
	});

	it("has its number stored before it is, so a Mac stopped in between asks for one at once", async () => {
		const { mac, sign, shelf, keeper, between } = await macAtHome();
		const next = await sign(7);
		const old = shelf.kept;
		shelf.writable = false;
		expect(await mac.takeList(next)).toBe("it can't be written");
		expect([item(mac).listNumber, shelf.kept]).toEqual([7, old]);

		shelf.writable = true;
		shelf.latest = async () => undefined;
		const again = restarted(mac);
		const starting = again.start();
		await keeper.serve(await soon(between.call()));
		await soon(starting);
		expect(again.stopped).toContain("no signed list");

		shelf.latest = async () => textOf(next);
		const third = restarted(again);
		const last = third.start();
		await keeper.serve(await soon(between.call()));
		await soon(last);
		await until(async () => third.stopped === undefined);
		expect(shelf.kept).toEqual(next);
	});

	it("that was kept has its number stored at the start, where that is the higher one", async () => {
		const { mac, sign, shelf } = await macAtHome();
		await mac.turnOff();
		shelf.kept = await sign(9);
		shelf.latest = async () => undefined;
		const again = restarted(mac);
		await again.start();

		expect(item(again).listNumber).toBe(9);
		expect(await again.takeList(await sign(8))).toBe("an older list");
	});

	it("keeps its number through clearing, registering, moving and an old item put back", async () => {
		const { mac, sign, phone, between, keeper } = await aboutToMove();
		const old = mac.storage.copy();
		await mac.takeList(await sign(4));
		await mac.clear();
		expect(item(mac).listNumber).toBe(4);
		mac.storage.putBack(old);
		await phone.reach(mac);
		expect(item(mac)).toMatchObject({ on: false, listed: [], listNumber: 4 });

		const next = new Between();
		const moving = mac.turnOn(next);
		await keeper.serve(await soon(between.call()));
		await new Keeper().serve(await soon(next.call()));
		expect(await soon(moving)).toBe("known");
		expect(item(mac)).toMatchObject({ store: next.store, listNumber: 4 });
	});

	it("has the person told from 14 days before its end, if there is no new one", async () => {
		const { mac, time, shelf } = await macAtHome();
		shelf.latest = async () => undefined;
		time.setWrong(75 * DAY);
		time.pass(3_600_000);
		await settle();
		expect(mac.listEndsSoon).toBe(false);
		time.setWrong(76 * DAY);
		expect([mac.listEndsSoon, mac.stopped]).toEqual([true, undefined]);
		const { kept } = shelf;
		shelf.latest = async () => kept && textOf(kept);
		time.pass(3_600_000);
		await until(async () => !mac.listEndsSoon);
	});
});

describe("a Mac's pass", () => {
	it("is stored once a call with it was accepted, and lost at a restart before that", async () => {
		const between = new Between();
		const device = await newDevice("mac", "Study Mac");
		const { shelf } = await newSigner();
		const time = new Time();
		const mac = new Mac({ device, service: between, time, shelf });
		time.pass(1000);
		void mac.turnOn();
		const call = await between.call();

		expect(call.pass).toBe(between.pass);
		expect(item(mac).passes).toBeUndefined();

		// Started again now it has none, and its app has to say it again.
		const early = restarted(mac);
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
		expect(await phone.reach(mac)).toMatchObject({ why: "waiting" });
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
		const again = restarted(mac);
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

	it("that is refused leaves the Mac no connection while it registers, as that would be told of its own removal", async () => {
		const { mac, between, wire, time, keeper } = await macWithPhone();
		await wire.give({ closed: 1011 });
		await nextTry(time);
		(await soon(between.call())).refuse(401, "pass.invalid");
		await until(async () => item(mac).passes?.refused === true);
		expect(await mac.registered(between, between.pass)).toBe("taken");
		mac.reconnect();
		const open = (await lastOf(between)).take();
		const { stamp, ...stored } = item(mac);
		mac.storage.write(stamp, { ...stored, refused: true });
		between.listed = [listing(mac, between.pass)];

		between.answerRegistration = async () => {
			await open.give({ closed: 4006 });
			await settle();

			return { done: true, pass: between.pass };
		};

		const on = mac.turnOn();
		keeper.held = undefined;
		await keeper.serve(await soon(between.call()));
		expect(await soon(on)).toBe("known");
		expect([open.over, mac.on, mac.door]).toEqual([true, true, "open"]);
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

	it("is on an agent's call for the other Macs too", async () => {
		const { mac, between } = await macAtHome();
		mac.macs.keep([{ id: "other", name: "Other", alg: ALG }], between.store);
		await mac.callFor("other");
		expect(between.macsPasses).toEqual([between.pass]);
	});

	it("that comes with a `seen` this Mac never signed isn't taken", async () => {
		const { between, mac, call, keeper } = await beingAsked();
		const { number, print } = heldBy(keeper);
		const sig = await (await newKey()).sign(seenBytes(number, print));
		const seen = { number, print, sig };
		await give(call.take(), { type: "seen", seen, waiting: [], pass: newPass() });
		expect(item(mac).passes).toEqual({ pass: between.pass, refused: false });
	});

	it("that is missing has the person's finger register the Mac anew", async () => {
		const { mac, between } = await macWithPhone();
		const { stamp, passes: _, ...stored } = item(mac);
		mac.storage.write(stamp, stored);
		between.registrations.length = 0;
		const on = mac.turnOn();
		await new Keeper().serve(await soon(between.call()));
		expect(await soon(on)).toBe("known");
		expect([between.registrations.length, mac.listed]).toEqual([1, []]);
	});

	it("for a service it left can be said by the app too, and is stored once that accepted it", async () => {
		const { mac, between, next, time, keeper } = await movedUnheard();
		expect(await mac.registered(between, newPass())).toBe("it has one");
		expect(await mac.registered(new Between(), newPass())).toBe("not a service of this Mac's");
		(await callAfter(time, between, 1000)).refuse(401, "pass.invalid");
		await until(async () => mac.needsPass.length === 1);
		expect(mac.needsPass).toEqual([{ address: between.address, store: between.store }]);
		const said = newPass();
		expect(await mac.registered(between, said)).toBe("taken");
		expect(item(mac).owed[0]?.passes?.pass).toBe(between.pass);
		const call = await callAfter(time, between, 1000);
		expect(call.pass).toBe(said);
		await keeper.serve(call);
		await until(async () => item(mac).owed.length === 0);
		expect(item(mac).passes?.pass).toBe(next.pass);
	});
});

/** What a test has at hand where a Mac hears something that keeps its door shut. */
interface Hearing {
	readonly mac: Mac;
	readonly phone: Phone;
	readonly wire: Wire;
	readonly keeper: Keeper;
	readonly between: Between;
	readonly time: Time;
}

/** Something a Mac hears once its door is open. */
const heardLater: ReadonlyArray<readonly [string, (heard: Hearing) => Promise<void>]> = [
	["a 4005", async ({ wire }) => wire.give({ closed: 4005 })],
	["a 4009", async ({ wire }) => wire.give({ closed: 4009 })],
	["a message that can't be read", async ({ wire }) => wire.give({ said: '{"type":"removal"}' })],
	["a binary frame", async ({ wire }) => wire.give({ binary: true })],
	[
		"a later `seen` that this Mac never signed",
		async ({ wire, keeper }) => {
			const { number, print } = heldBy(keeper);
			const sig = await (await newKey()).sign(seenBytes(number, print));
			await give(wire, { type: "seen", seen: { number, print, sig } });
		},
	],
	[
		"an order that can't be stored",
		async ({ mac, wire, phone }) => {
			mac.storage.writable = false;
			await give(wire, {
				type: "removal",
				order: madeId(),
				ask: madeId(),
				device: phone.device.id,
			});
			mac.storage.writable = true;
		},
	],
	[
		"a pass that isn't good",
		async ({ wire, time, between }) => {
			await wire.give({ closed: 1011 });
			await nextTry(time);
			(await soon(between.call())).refuse(401, "pass.invalid");
		},
	],
	[
		"a refusal that can't be stored",
		async ({ mac, wire, time, between }) => {
			mac.storage.writable = false;
			await wire.give({ closed: 1011 });
			await nextTry(time);
			(await soon(between.call())).refuse(401, "mac.unknown");
			await until(async () => mac.door === "closed");
			await settle();
			mac.storage.writable = true;
		},
	],
];

/** A first `seen` that isn't accepted, or says that a removal waits. */
const heardFirst: ReadonlyArray<readonly [string, (heard: Hearing) => Promise<string>]> = [
	[
		"that says a removal waits",
		async ({ keeper }) => JSON.stringify({ type: "seen", seen: keeper.held, waiting: [madeId()] }),
	],
	[
		"that says so and can't be stored",
		async ({ mac, keeper }) => {
			mac.storage.writable = false;

			return JSON.stringify({ type: "seen", seen: keeper.held, waiting: [madeId()] });
		},
	],
	[
		"that says so and can't be read",
		async () => JSON.stringify({ type: "seen", seen: "nothing", waiting: [madeId()] }),
	],
	[
		"that can't be read",
		async () => JSON.stringify({ type: "seen", seen: "nothing", waiting: [] }),
	],
	["that isn't one", async () => JSON.stringify({ type: "tunnel" })],
	[
		"that is good, and brings a pass that can't be stored",
		async ({ mac, keeper }) => {
			mac.storage.writable = false;

			return JSON.stringify({ type: "seen", seen: keeper.held, waiting: [], pass: newPass() });
		},
	],
	[
		"that this Mac never signed",
		async ({ keeper }) => {
			const { number, print } = heldBy(keeper);
			const sig = await (await newKey()).sign(seenBytes(number, print));

			return JSON.stringify({ type: "seen", seen: { number, print, sig }, waiting: [] });
		},
	],
];

/** A minute in which nothing comes from the service. Silence opens a door that may open in 10 seconds. */
const silence = async (time: Time) => {
	for (let n = 0; n < 6; n += 1) {
		// oxlint-disable-next-line no-await-in-loop -- one after another
		await settle();
		time.pass(10_000);
	}

	await settle();
};

/** The newest call there is. Those before it are refused, as if the service were down. */
const lastOf = async (between: Between) => {
	for (;;) {
		// oxlint-disable-next-line no-await-in-loop -- one after another
		const call = await soon(between.call());
		// oxlint-disable-next-line no-await-in-loop -- as above
		await settle();

		if (between.calls === 0) {
			return call;
		}

		call.refuse(503, "");
	}
};

/**
 * The door stays shut through all that doesn't end what keeps it shut: silence, a network that was gone,
 * Connect off and on, and a write that fails. It opens at a first `seen` that is accepted.
 */
const staysShut = async ({ mac, phone, between, keeper, time }: Omit<Hearing, "wire">) => {
	// The door first, as a device at one that silence opened is held until the service was asked again.
	const isShut = async (when: string) => {
		expect(mac.door, when).not.toBe("open");
		expect(await phone.reach(mac), when).not.toHaveProperty("visit");
	};

	await silence(time);
	await isShut("after silence");
	mac.networkIs(false);
	mac.networkIs(true);
	await silence(time);
	await isShut("after a network that was gone");
	await mac.turnOff();

	// The app's word that this Mac is registered ends nothing either.
	await mac.registered(between, between.pass);
	void mac.turnOn();
	await silence(time);
	expect(mac.on).toBe(true);
	await isShut("after Connect was off and on");

	// A first `seen` that is good but for this: the pass it brings can't be stored.
	keeper.pass = newPass();
	mac.storage.writable = false;
	mac.reconnect();
	await keeper.serve(await lastOf(between));
	await silence(time);
	await isShut("after a write that failed");
	mac.storage.writable = true;
};

describe("what keeps the door shut", () => {
	it.each(heardLater)("is %s, until a first `seen` is accepted", async (_, hear) => {
		const home = await macWithPhone();
		const { mac, between, keeper } = home;
		await hear(home);
		await settle();
		expect(mac.door).not.toBe("open");
		await staysShut(home);
		keeper.pass = newPass();
		void mac.turnOn();
		await keeper.serve(await lastOf(between));
		expect(mac.door).toBe("open");
	});

	it.each(heardFirst)("is a first `seen` %s, until one is accepted", async (_, first) => {
		const home = await beingAsked();
		const { mac, keeper, between, call } = home;
		const wire = call.take();
		await wire.give({ said: await first({ ...home, wire }) });
		mac.storage.writable = true;
		expect(mac.door).toBe("waiting");
		await staysShut(home);
		void mac.turnOn();
		await keeper.serve(await lastOf(between));
		expect(mac.door).toBe("open");
	});

	it("is a first `seen` that is good, where what it changes can't be stored", async () => {
		const { mac, keeper, call, between } = await beingAsked();
		keeper.pass = newPass();
		mac.storage.writable = false;
		await keeper.serve(call);
		expect(mac.door).toBe("waiting");
		mac.storage.writable = true;

		// It is left for a new one at once, as the first `seen` comes only once on each.
		await keeper.serve(await soon(between.call()));
		expect(mac.door).toBe("open");
		expect(item(mac).passes?.newer).toBe(keeper.pass);
	});

	it("is each reason by itself: the end of one ends no other", async () => {
		const { mac, phone, keeper, wire, between, time } = await macWithPhone();
		await wire.give({ binary: true });
		await nextTry(time);
		const call = await soon(between.call());
		keeper.orders = [
			{ type: "removal", order: madeId(), ask: madeId(), device: phone.device.id },
			{ type: "removal", order: madeId(), ask: madeId(), device: (await newKey()).id },
		];
		const second = call.take();
		const waiting = keeper.orders.map(({ order }) => order);
		await give(second, { type: "seen", seen: heldBy(keeper), waiting });

		// That ended what couldn't be read, and not the removals.
		expect(mac.door).toBe("waiting");
		await give(second, keeper.orders[0] ?? { type: "tunnel" });
		expect(mac.door).toBe("waiting");
		await second.give({ closed: 1011 });
		await silence(time);
		expect(mac.door).toBe("waiting");
		const third = (await lastOf(between)).take();

		// Fewer wait now, and the one still named is the last of them.
		await give(third, { type: "seen", seen: await seenNow(mac), waiting: waiting.slice(1) });
		expect(mac.door).toBe("waiting");
		await give(third, keeper.orders[1] ?? { type: "tunnel" });
		expect(mac.door).toBe("open");
	});

	it("is an old list for as long as it can't be emptied, whatever first `seen` is accepted", async () => {
		const { mac, phone, between, time, keeper, wire } = await macWithPhone();
		const old = mac.storage.copy();
		const { held } = keeper;
		await mac.remove(entryOf(mac, phone.device).entry);
		await wire.quiet();
		mac.storage.putBack(old);
		mac.storage.writable = false;
		expect(await phone.reach(mac)).not.toHaveProperty("visit");

		// The service never heard of the newest list, so its `seen` fits the old one.
		keeper.held = held;
		mac.reconnect();
		await keeper.serve(await lastOf(between));
		expect(mac.door).not.toBe("open");
		await silence(time);
		expect(mac.door).not.toBe("open");
		expect(await mac.turnOff()).toBe("the list was an old one");
		expect(await mac.turnOn()).toBe("the list was an old one");
		await silence(time);
		expect([mac.door === "open", mac.listed.length]).toEqual([false, 1]);

		// It tries that write again by itself.
		mac.storage.writable = true;
		time.pass(60_000);
		await until(async () => mac.listed.length === 0);
		expect(mac.on).toBe(false);
	});

	it("isn't an old list any more once another copy has put a newer one there", async () => {
		const { mac, phone, keeper, between } = await macWithPhone();
		const old = mac.storage.copy();
		await mac.lower(entryOf(mac, phone.device).entry, "no");
		await mac.clear();
		const newest = mac.storage.copy();
		mac.storage.putBack(old);
		mac.storage.writable = false;
		expect(await phone.reach(mac)).not.toHaveProperty("visit");
		mac.storage.putBack(newest);
		mac.storage.writable = true;
		mac.reconnect();
		await keeper.serve(await lastOf(between));
		expect([mac.door, mac.on]).toEqual(["open", true]);
	});

	it.each([
		["that can be read", true, [madeId(), madeId()]],
		["that can't be read otherwise", false, [madeId(), madeId()]],
		["that says how many, and not which", true, 2],
		["that names none as it should", true, [1]],
	])("is a removal that waits, said in a first `seen` %s", async (_, isGood, waiting) => {
		const { mac, call, keeper, time } = await beingAsked();
		const seen = isGood ? keeper.held : { number: "one" };
		await call.take().give({ said: JSON.stringify({ type: "seen", seen, waiting }) });
		await silence(time);
		expect(mac.door).toBe("waiting");
		expect(mac.waiting?.why).toContain("removed");
	});

	it("is an order, from when it comes until it is stored", async () => {
		const { mac, phone, wire } = await macWithPhone();
		const { storage } = mac;
		const doors: Array<string> = [];
		const write = storage.write.bind(storage);

		storage.write = (stamp, next) => {
			doors.push(mac.door);

			return write(stamp, next);
		};

		await give(wire, { type: "removal", order: madeId(), ask: madeId(), device: phone.device.id });
		expect(doors).toEqual(["waiting"]);
		expect(mac.door).toBe("open");
	});

	it("isn't ended by registering, before the service has accepted the Mac there", async () => {
		const { mac, phone, wire, between, time } = await macWithPhone();
		await wire.give({ closed: 4009 });
		const next = new Between();
		const moving = mac.turnOn(next);
		(await lastOf(between)).refuse(401, "mac.unknown");
		const call = await soon(next.call());
		await silence(time);
		expect(mac.door).not.toBe("open");
		expect(await phone.reach(mac)).not.toHaveProperty("visit");
		call.refuse(503, "");
		mac.reconnect();
		await new Keeper().serve(await lastOf(next));
		await moving;
		expect(mac.door).toBe("open");
	});
});

/** What keeps the door shut, where the Mac reads it only after it let go of the connection it came on. */
const readLate: ReadonlyArray<readonly [string, (heard: Hearing) => Promise<Heard>]> = [
	["a binary frame", async () => ({ binary: true })],
	["a message that can't be read", async () => ({ said: '{"type":"removal"}' })],
	[
		"an order",
		async ({ phone }) => ({
			said: JSON.stringify({
				type: "removal",
				order: madeId(),
				ask: madeId(),
				device: phone.device.id,
			}),
		}),
	],
	[
		"a `seen` this Mac never signed",
		async ({ keeper }) => {
			const { number, print } = heldBy(keeper);
			const sig = await (await newKey()).sign(seenBytes(number, print));

			return { said: JSON.stringify({ type: "seen", seen: { number, print, sig } }) };
		},
	],
	["a 4005", async () => ({ closed: 4005 })],
	["a 4009", async () => ({ closed: 4009 })],
];

/** A Mac that has slept, and hears `heard` as the next thing on the connection from before. */
const heardAfterSleep = async (home: Hearing, heard: Heard) => {
	const { wire, time } = home;
	time.sleep(60_000);

	// A `pong` is what it finds out by that it slept, so the next one is read after that.
	void wire.give({ said: "pong" });
	void wire.give(heard);
	await settle();
	expect(wire.over).toBe(true);
};

describe("what is read only once the connection it came on was dropped", () => {
	it.each(readLate)("keeps the door shut all the same, as %s does", async (_, made) => {
		const home = await macWithPhone();
		const { mac, between, keeper } = home;
		await heardAfterSleep(home, await made(home));
		expect(mac.listed).toHaveLength(1);
		await staysShut(home);
		keeper.pass = newPass();
		void mac.turnOn();
		await keeper.serve(await lastOf(between));
		expect(mac.door).toBe("open");
	});

	it.each(readLate)(
		"keeps it shut where the Mac finds out by that word that it slept, as %s does",
		async (_, made) => {
			const home = await macWithPhone();
			const { mac, wire, between, keeper, time } = home;
			const heard = await made(home);
			time.sleep(60_000);
			void wire.give(heard);
			await settle();
			expect([wire.over, mac.listed.length]).toEqual([true, 1]);
			await silence(time);
			expect(mac.door).toBe("waiting");
			mac.reconnect();
			await keeper.serve(await lastOf(between));
			expect(mac.door).toBe("open");
		},
	);

	it.each(readLate)("keeps it shut where it's let go of just as %s arrives", async (_, made) => {
		const home = await macWithPhone();
		const { mac, wire, time } = home;
		const heard = await made(home);
		void wire.give(heard);
		mac.reconnect();
		await settle();
		expect([wire.over, mac.listed.length]).toEqual([true, 1]);
		await silence(time);
		expect(mac.door).toBe("waiting");
	});

	it.each(readLate)(
		"keeps it shut where the next call was made by then, and is good, as %s does",
		async (_, made) => {
			const home = await macWithPhone();
			const { mac, wire, between, keeper, time } = home;
			const heard = await made(home);
			time.sleep(60_000);

			// The Mac calls again while it checks the `seen`, and reads what is after it only then.
			void wire.give({ said: "pong" });
			void give(wire, { type: "seen", seen: heldBy(keeper) });
			void wire.give(heard);
			await settle();
			expect(between.calls).toBe(1);
			await keeper.serve(await soon(between.call()));
			await settle();
			expect(mac.door).toBe("waiting");
			mac.reconnect();
			await keeper.serve(await lastOf(between));
			expect(mac.door).toBe("open");
		},
	);

	it("says so by a first `seen` too, where a removal waits", async () => {
		const { mac, call, time, keeper } = await beingAsked();
		const wire = call.take();
		await settle();
		time.sleep(60_000);
		void wire.give({ said: "pong" });
		const waiting = [madeId()];
		void wire.give({ said: JSON.stringify({ type: "seen", seen: heldBy(keeper), waiting }) });
		await settle();
		await silence(time);
		expect(mac.door).toBe("waiting");
		expect(mac.waiting?.why).toContain("removed");
	});

	it("still says that the Mac was removed", async () => {
		const home = await macWithPhone();
		await heardAfterSleep(home, { closed: 4006 });
		expect(item(home.mac)).toMatchObject({ refused: true, on: false });
	});

	it("opens no door, and silence does as after any sleep", async () => {
		const home = await macWithPhone();
		const { mac, keeper, time } = home;
		await heardAfterSleep(home, {
			said: JSON.stringify({ type: "seen", seen: heldBy(keeper) }),
		});
		expect(mac.door).toBe("waiting");
		await silence(time);
		expect(mac.door).toBe("open");
	});
});

describe("a Mac that another device keeps", () => {
	it("is forgotten once it was registered at another time, as it was removed in between", async () => {
		const { mac, phone, between } = await macWithPhone();
		const other = { id: "other", name: "Other", alg: ALG };
		const { name, kind } = statementOf(mac.device, "device");
		mac.macs.keep([other], between.store);

		const registered = (registeredAt: string) => {
			between.listed = [mac.id, other.id].map((id) => ({
				id,
				name,
				kind,
				alg: ALG,
				registeredAt,
				leaving: false,
			}));
		};

		const kept = () => [phone.macs.get(mac.id), mac.macs.get(other.id)].map(Boolean);
		registered("2026-12-19T10:00:00.000Z");

		// The first good answer says when, and the same again changes nothing.
		for (let n = 0; n < 2; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await Promise.all([phone.refresh(), mac.refresh()]);
			expect(kept()).toEqual([true, true]);
		}

		registered("2026-12-19T11:00:00.000Z");
		await Promise.all([phone.refresh(), mac.refresh()]);
		expect(kept()).toEqual([false, false]);
	});
});

/** The orders a Mac answered on a connection, in that order. */
const answered = ({ said }: Wire) =>
	said.flatMap((text) => {
		const message = readFromMac(text);

		return message !== undefined && message.type === "removed" ? [message.order] : [];
	});

describe("a connection that can't open the door any more", () => {
	it("is left for a new one at once, and after that the Mac waits longer each time", async () => {
		const { mac, phone, wire, between, time, keeper } = await punctual();

		const order = {
			type: "removal",
			order: madeId(),
			ask: madeId(),
			device: phone.device.id,
		} as const;

		mac.storage.writable = false;
		await give(wire, order);
		expect(wire.over).toBe(true);
		let next = await keeper.serve(await soon(between.call()));

		for (const wait of [1000, 2000, 4000]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await give(next, order);
			expect(next.over).toBe(true);
			// oxlint-disable-next-line no-await-in-loop -- as above
			next = await keeper.serve(await callAfter(time, between, wait));
		}

		// Once nothing has kept the door shut for a minute, the first time is at once again.
		mac.storage.writable = true;
		mac.reconnect();
		const last = await keeper.serve(await lastOf(between));
		expect(mac.door).toBe("open");
		time.pass(60_000);
		await settle();
		mac.storage.writable = false;
		await give(last, order);
		await soon(between.call());
	});

	it("is the one an order failed on, so no answer to a later one leaves it out", async () => {
		const { mac, phone, wire, between, keeper } = await punctual();

		// The first can't be stored. The second has nothing to store, and could have been answered.
		const orders = [orderTo(phone.device.id), orderTo((await newKey()).id)];
		mac.storage.writable = false;
		await Promise.all(orders.map(async (order) => give(wire, order)));
		expect([wire.over, answered(wire)]).toEqual([true, []]);

		// Both come again on the next one, and are answered in the order they came.
		mac.storage.writable = true;
		const next = await keeper.serve(await soon(between.call()));
		await Promise.all(orders.map(async (order) => give(next, order)));
		expect(answered(next)).toEqual(orders.map(({ order }) => order));
	});

	it("is one that was made before something was heard on another call", async () => {
		const { mac, wire, between, keeper } = await macAtHome();
		mac.macs.keep([{ id: "other", name: "Other", alg: ALG }], between.store);
		between.answerMacs = () => ({ status: 401, code: "mac.unknown" });
		await mac.callFor("other");
		expect([mac.door, wire.over]).toEqual(["closed", true]);
		await keeper.serve(await soon(between.call()));
		expect([mac.door, mac.refused]).toEqual(["open", false]);
	});

	it("is one on which an order still waits and none came for a minute", async () => {
		const { mac, call, keeper, between, time } = await beingAsked();
		const wire = call.take();
		const named = orderTo((await newKey()).id);
		await give(wire, { type: "seen", seen: heldBy(keeper), waiting: [named.order, madeId()] });
		await settle();
		time.pass(59_000);
		await give(wire, named);
		await settle();
		time.pass(59_000);
		await settle();
		expect(wire.over).toBe(false);
		time.pass(61_000);
		await until(async () => wire.over);
		await keeper.serve(await soon(between.call()));
		expect(mac.door).toBe("open");
	});
});

describe("a daemon that has just started", () => {
	it("makes its first call no sooner than a second after it did", async () => {
		const { mac, between, time } = await macWithPhone();
		const again = mac.restarted();
		void again.start();
		mac.macs.keep([{ id: "other", name: "Other", alg: ALG }], between.store);
		void again.callFor("other");
		await settle();
		time.pass(999);
		await settle();
		expect([between.calls, between.macsAsked]).toEqual([0, 0]);
		time.pass(1);
		await soon(between.call());
		await until(async () => between.macsAsked === 1);
	});

	it("that is off by then makes none", async () => {
		const { mac, between, time } = await macWithPhone();
		const again = mac.restarted();
		void again.start();
		await settle();
		again.stop();
		time.pass(1000);
		await settle();
		expect(between.calls).toBe(0);
	});
});

describe("what its own service says to a Mac while Connect is off", () => {
	it("that a removal waits is held, so silence opens no door once Connect is on again", async () => {
		const { mac, between, time, keeper, phone } = await offUnheard();
		keeper.orders = [{ type: "removal", order: madeId(), ask: madeId(), device: phone.device.id }];
		await keeper.serve(await callAfter(time, between, 2000));
		await until(async () => !item(mac).owes);

		// The order is carried out only once Connect is on.
		expect([mac.listed.length, mac.carriedOut.length]).toEqual([1, 0]);
		const on = mac.turnOn();
		const call = await soon(between.call());
		await silence(time);
		expect(mac.door).toBe("waiting");
		expect(await phone.reach(mac)).toMatchObject({ why: "waiting" });
		call.refuse(503, "");
		mac.reconnect();
		await keeper.serve(await lastOf(between));
		await until(async () => mac.door === "open");
		expect(mac.listed).toEqual([]);
		void on;
	});

	it("an order that comes then, though none was said to wait, keeps the door shut", async () => {
		const { mac, between, time, keeper, phone } = await offUnheard();
		const wire = (await callAfter(time, between, 2000)).take();

		const order = {
			type: "removal",
			order: madeId(),
			ask: madeId(),
			device: phone.device.id,
		} as const;

		await give(wire, { type: "seen", seen: heldBy(keeper), waiting: [] });
		await give(wire, order);
		expect([mac.on, mac.listed.length, mac.carriedOut.length]).toEqual([false, 1, 0]);
		void mac.turnOn();
		await silence(time);
		expect(mac.door).toBe("waiting");
		keeper.orders = [order];
		mac.reconnect();
		await keeper.serve(await lastOf(between));
		expect([mac.door, mac.listed]).toEqual(["open", []]);
	});

	it("an empty `seen` is that it doesn't know the Mac, which is stored, and tells it nothing", async () => {
		const { mac, between, time } = await offUnheard();
		const wire = (await callAfter(time, between, 2000)).take();
		await give(wire, { type: "seen", waiting: [] });
		await until(async () => !item(mac).owes);
		expect([mac.refused, mac.on, wire.said]).toEqual([true, false, []]);
		await silence(time);
		expect(between.calls).toBe(0);
	});

	it.each(["its call is refused", "its connection is closed with 4006"])(
		"that the Mac was removed is stored, when %s",
		async (how) => {
			const { mac, between, time, keeper } = await offUnheard();
			const call = await callAfter(time, between, 2000);

			if (how === "its call is refused") {
				call.refuse(401, "mac.unknown");
			} else {
				const wire = call.take();
				await give(wire, { type: "seen", seen: heldBy(keeper), waiting: [] });
				await wire.give({ closed: 4006 });
			}

			await until(async () => mac.refused);
			expect(item(mac)).toMatchObject({ on: false, owes: false });
		},
	);

	it("a `seen` that shows the list to be an old one empties it", async () => {
		const { mac, between, time } = await offUnheard();
		const { number } = item(mac);
		const wire = (await callAfter(time, between, 2000)).take();
		await give(wire, { type: "seen", seen: await seenBy(mac, number + 3), waiting: [] });
		await until(async () => item(mac).listed.length === 0);
		expect(item(mac)).toMatchObject({ number: number + 4, on: false, owes: true });
	});

	it("that a pass isn't good, or something it can't read, opens no door later either", async () => {
		const { mac, between, time, phone } = await offUnheard();
		await (await callAfter(time, between, 2000)).take().give({ binary: true });
		void mac.turnOn();
		await silence(time);
		expect(mac.door).toBe("waiting");
		expect(await phone.reach(mac)).toMatchObject({ why: "waiting" });
	});

	it("that another copy took over has this one say nothing more until it is started again", async () => {
		const { mac, between, time, keeper } = await offUnheard();
		const wire = (await callAfter(time, between, 2000)).take();
		await wire.give({ closed: 4004, reason: b64u(randomBytes(16)) });
		await silence(time);
		expect(between.calls).toBe(0);
		expect(item(mac).owes).toBe(true);
		const again = restarted(mac);
		await again.start();
		await keeper.serve(await callAfter(time, between, 1000));
		await until(async () => !item(again).owes);
	});

	it("a service that had refused this Mac is told nothing when Connect is turned off", async () => {
		const { mac, between, wire, time } = await punctual();
		await wire.give({ closed: 1011 });
		(await callAfter(time, between, 1000)).refuse(401, "mac.unknown");
		await until(async () => mac.refused);
		await mac.turnOff();
		expect(item(mac)).toMatchObject({ on: false, owes: false });
		await silence(time);
		expect(between.calls).toBe(0);
	});
});

/** It has left the first unheard, and the second knows nothing of it, so it goes back at once. */
const goingBack = async () => {
	const home = await movedUnheard();
	const { mac, between, next, at } = home;
	const seen = item(mac).owed[0]?.seen;
	await at.give({ closed: 1006 });

	const back = (answer?: Between["answerRegistration"]) => {
		between.answerRegistration = answer ?? between.answerRegistration;
		const moving = mac.turnOn(between);

		return moving;
	};

	return {
		...home,
		seen,
		back,
		leave: async () => (await lastOf(next)).refuse(401, "mac.unknown"),
	};
};

/** It goes back to the second of 4 that are owed, which is then out of reach. Its addresses are short. */
const withFive = async () => {
	const home = await goingBack();
	const { mac, between, next } = home;
	const { stamp, ...stored } = item(mac);
	const [first] = stored.owed;

	if (first === undefined) {
		throw new Error("It owes the one it left.");
	}

	const others = [1, 2, 3].map((n) => ({ ...first, address: `https://n${n}.example.com` }));
	const [one = first, ...rest] = others;
	mac.storage.write(stamp, { ...stored, owed: [one, first, ...rest] });
	const last = new Between("https://n9.example.com");
	const places = [one.address, between.address, ...rest.map(({ address }) => address)];

	return { ...home, first, last, places, all: [...places, next.address] };
};

const addressesOf = ({ owed }: Mac) => owed.map(({ address }) => address);

describe("a Mac that moves back to a service that is still owed word", () => {
	it("drops nothing while the registration doesn't get through, and tells it by its old pass", async () => {
		const { mac, between, time, back, leave, phone, keeper } = await goingBack();
		const { pass } = between;
		const [{ seen } = {}] = item(mac).owed;
		const moving = back(() => ({ status: 503, code: "" }));
		await leave();
		expect(await soon(moving)).toBe("silence");
		expect(item(mac)).toMatchObject({
			store: between.store,
			listed: [],
			passes: { pass },
			owed: [{ seen }],
		});

		// It says nothing there from signing the registration on, and silence opens no door.
		await silence(time);
		expect(between.calls).toBe(0);
		expect(mac.door).not.toBe("open");
		expect(await phone.reach(mac)).not.toHaveProperty("visit");

		// Started again it reaches that service, which holds the `seen` from before, and gives it the newest.
		const again = restarted(mac);
		const asked = again.start();
		const call = await soon(between.call());
		expect(call.pass).toBe(pass);
		await keeper.serve(call);
		expect(await soon(asked)).toBe("known");
		expect(heldBy(keeper).print).toBe(item(again).print);
		expect(item(again).owed).toEqual([]);
	});

	it("owes it nothing more once a first `seen` from it was accepted", async () => {
		const { mac, between, keeper, back, leave, time } = await goingBack();
		const moving = back();
		await leave();
		const call = await soon(between.call());
		expect(item(mac).owed).toHaveLength(1);
		expect(between.calls).toBe(0);
		keeper.held = undefined;
		await keeper.serve(call);
		expect(await soon(moving)).toBe("known");
		expect(item(mac).owed).toEqual([]);
		await silence(time);
		expect(between.calls).toBe(0);
	});

	it("lets no other go for it, so five are held until it has accepted the Mac", async () => {
		const { mac, between, next, places, all } = await withFive();
		expect(mac.letsGo(between)).toBeUndefined();
		const moving = mac.turnOn(between, true);
		(await lastOf(next)).refuse(503, "");
		const call = await soon(between.call());
		expect(addressesOf(mac)).toEqual(all);
		await new Keeper().serve(call);
		expect(await soon(moving)).toBe("known");
		expect(addressesOf(mac)).toEqual([places[0], ...all.slice(2)]);
	});

	it.each(["can't be told", "doesn't know this Mac"])(
		"has it in its old place again where the Mac leaves before that, and the one before it %s",
		async (how) => {
			const { mac, between, next, first, last, all } = await withFive();
			const registers = between.answerRegistration;
			between.answerRegistration = () => ({ status: 503, code: "" });
			const moving = mac.turnOn(between, true);
			const isRefused = how === "doesn't know this Mac";
			(await lastOf(next)).refuse(isRefused ? 401 : 503, isRefused ? "mac.unknown" : "");
			expect(await soon(moving)).toBe("silence");
			between.answerRegistration = registers;
			const held = isRefused ? all.slice(0, -1) : all;
			expect(addressesOf(mac)).toEqual(held);

			// Now there may be a fifth that counts, and it is the oldest that goes.
			expect(mac.letsGo(last)?.address).toBe(isRefused ? undefined : all[0]);
			const on = mac.turnOn(last, true);

			if (!isRefused) {
				(await lastOf(between)).refuse(503, "");
			}

			await new Keeper().serve(await soon(last.call()));
			expect(await soon(on)).toBe("known");
			expect(addressesOf(mac)).toEqual(isRefused ? held : all.slice(1));
			const again = mac.owed.find(({ address }) => address === between.address);
			expect(again?.leftAt).toBe(first.leftAt);
			expect(again?.seen.number).toBeGreaterThan(first.seen.number);
		},
	);
});

/** A Mac that has removed a phone, and with it shut out the tablet which that had approved. */
const shutOutWithAnother = async () => {
	const home = await macWithPhone();
	const { mac, phone, between, time } = home;
	const tablet = await newPhone(between, time, "Tablet");
	await pair(phone, tablet, [await targetOf(phone, mac)]);
	await mac.remove(entryOf(mac, phone.device).entry);
	const [{ entry } = { entry: "" }] = mac.shutOut;
	expect(mac.shutOut).toMatchObject([{ id: tablet.device.id }]);

	return { ...home, tablet, entry, number: item(mac).number };
};

describe("a device that was shut out with another, and is then removed itself", () => {
	it("is never offered again: by the person here", async () => {
		const { mac, entry, number } = await shutOutWithAnother();
		expect(await mac.remove(entry)).toBe("removed");
		expect([mac.shutOut, item(mac).number]).toEqual([[], number + 1]);
	});

	it("is never offered again: by an order", async () => {
		const { mac, wire, tablet, number } = await shutOutWithAnother();
		const [order, ask] = [madeId(), madeId()];
		await give(wire, { type: "removal", order, ask, device: tablet.device.id });
		const said = readFromMac(wire.said.at(-1) ?? "");
		expect(said).toMatchObject({
			type: "removed",
			order,
			ask,
			device: tablet.device.id,
			out: [],
			seen: { number: number + 1 },
		});
		expect([mac.shutOut, item(mac).number]).toEqual([[], number + 1]);
	});
});

describe("a Mac whose clock is wrong", () => {
	it("signs again at once by the service's, and goes on so", async () => {
		const { between, time, mac, keeper } = await macAtHome();
		const again = restarted(mac);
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

	it("is told so a second time, which is an answer too and no silence", async () => {
		const { between, time, mac, asked, call } = await beingAsked();
		const now = new Date().toISOString();
		time.pass(9000);
		call.refuse(401, "signature.clock", now);
		(await soon(between.call())).refuse(401, "signature.clock", now);
		expect(await soon(asked)).toBe("another answer");
		time.pass(999);
		await settle();
		expect([mac.door, between.calls]).toEqual(["waiting", 0]);
		time.pass(1);
		await soon(between.call());
	});
});

/** A Mac that keeps names for two orders, whose answers were lost with the connection they came on. */
const keepingTwo = async () => {
	const home = await macWithPhone();
	const { mac, phone, wire, between, time } = home;
	const tablet = await newPhone(between, time, "Tablet");
	await pair(mac, tablet, [mac]);
	wire.onSaid(() => undefined);

	const [replaced, waits] = [phone, tablet].map(
		({ device }) =>
			({ type: "removal", order: madeId(), ask: madeId(), device: device.id }) as const,
	);

	if (replaced === undefined || waits === undefined) {
		throw new Error("There are two.");
	}

	await give(wire, replaced);
	await give(wire, waits);
	expect(mac.listed).toEqual([]);
	await wire.give({ closed: 1011 });
	await nextTry(time);

	return { ...home, replaced, waits, next: (await soon(between.call())).take() };
};

const keptFor = (mac: Mac) => item(mac).answers.map(({ order }) => order);

describe("an order that comes again", () => {
	it("is answered with the same names, and the `seen` as it is now", async () => {
		const { between, time, mac, phone, wire, keeper } = await macWithPhone();

		const order = {
			type: "removal",
			order: madeId(),
			ask: madeId(),
			device: phone.device.id,
		} as const;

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
				removedBytes(askedIn(order), removed.out, removed.seen),
			),
		).toBe(true);
		expect(keeper.orders).toEqual([]);
		// Finished, so what it shut out isn't kept any longer.
		expect(item(mac).answers).toEqual([]);
	});

	it("is another one by its number, where the same device is to go twice", async () => {
		const { mac, phone, call, keeper } = await beingAsked();
		const wire = call.take();
		const device = phone.device.id;
		const [first, second, last, ask] = [madeId(), madeId(), madeId(), madeId()];

		const outOf = (order: string) =>
			wire.said
				.map((text) => readFromMac(text))
				.flatMap((one) => (one.type === "removed" && one.order === order ? [one.out] : []));

		const names = [{ id: device, name: "Phone" }];
		await give(wire, { type: "seen", seen: heldBy(keeper), waiting: [first, second, last] });
		await give(wire, { type: "removal", order: first, ask, device });
		await give(wire, { type: "removal", order: second, ask, device });

		// The first again isn't the last one, and is still answered with those it shut out.
		await give(wire, { type: "removal", order: first, ask, device });
		expect([outOf(first), outOf(second)]).toEqual([[names, names], [[]]]);
		expect(mac.door).toBe("waiting");
		await give(wire, { type: "removal", order: last, ask, device });
		expect([mac.door, outOf(last)]).toEqual(["open", [[]]]);

		// Each is finished by itself, so what came of the first is kept until then.
		expect(item(mac).answers).toEqual([{ order: first, ask, device, out: names }]);
	});

	it("is answered with its own names, where another device is to go under the same number", async () => {
		const { mac, phone, wire, between, time, keeper } = await macWithPhone();
		const tablet = await newPhone(between, time, "Tablet");
		await pair(mac, tablet, [mac]);
		await wire.quiet();
		wire.onSaid(() => undefined);
		const [order, ask, another] = [madeId(), madeId(), madeId()];

		const [first, second, third] = [
			{ ask, device: phone.device.id },
			{ ask, device: tablet.device.id },
			{ ask: another, device: phone.device.id },
		];

		for (const each of [first, second, third, first, second, third]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await give(wire, { type: "removal", order, ...each });
		}

		const answers = wire.said
			.map((text) => readFromMac(text))
			.flatMap((one) => (one.type === "removed" && one.order === order ? [one] : []));

		const each = [
			{ ...first, out: [{ id: phone.device.id, name: "Phone" }] },
			{ ...second, out: [{ id: tablet.device.id, name: "Tablet" }] },
		];

		// The third is the first device again by another number, and the phone has gone by then.
		const nobody = { ...third, out: [] };
		expect(answers).toMatchObject([...each, nobody, ...each, nobody]);
		expect(item(mac).answers).toEqual(each.map((one) => ({ order, ...one })));

		// The service's answer to the first finishes that one alone.
		await give(wire, { type: "seen", seen: heldBy(keeper) });
		expect(item(mac).answers).toEqual(each.slice(1).map((one) => ({ order, ...one })));
	});

	it("is finished by the service's answer to it, which finishes no other", async () => {
		const { mac, phone, wire, between, time, keeper } = await macWithPhone();
		const tablet = await newPhone(between, time, "Tablet");
		await pair(mac, tablet, [mac]);
		await wire.quiet();
		wire.onSaid(() => undefined);

		const orders = [phone, tablet].map(({ device }) => ({
			order: madeId(),
			ask: madeId(),
			device: device.id,
		}));

		for (const each of orders) {
			// oxlint-disable-next-line no-await-in-loop -- one order after another
			await give(wire, { type: "removal", ...each });
		}

		const left = orders.map(({ order }) => order);
		expect(keptFor(mac)).toEqual(left);

		// The service answers each in turn, with the `seen` it held before that one came.
		let held = heldBy(keeper);

		const answers = wire.said
			.map((text) => readFromMac(text))
			.filter((said) => "order" in said && left.includes(said.order));

		for (const { seen } of answers) {
			// oxlint-disable-next-line no-await-in-loop -- as above
			await give(wire, { type: "seen", seen: held });
			held = seen;
			left.shift();
			expect(keptFor(mac)).toEqual(left);
		}

		expect(left).toEqual([]);
	});

	it("is forgotten once the service has it no longer, and not while one still waits", async () => {
		const { mac, keeper, replaced, waits, next } = await keepingTwo();
		expect(keptFor(mac)).toEqual([replaced.order, waits.order]);
		await give(next, { type: "seen", seen: heldBy(keeper), waiting: [waits.order] });
		expect(keptFor(mac)).toEqual([waits.order]);
		await give(next, waits);
		expect(keptFor(mac)).toEqual([waits.order]);

		// It is still answered with those it shut out.
		const answer = readFromMac(next.said.at(-1) ?? "");
		expect("out" in answer && answer.out.map(({ name }) => name)).toEqual(["Tablet"]);
	});

	it("is forgotten at a first `seen` that says none waits", async () => {
		const { mac, keeper, next } = await keepingTwo();
		await give(next, { type: "seen", seen: heldBy(keeper), waiting: [] });

		expect(keptFor(mac)).toEqual([]);
		expect(mac.door).toBe("open");
	});

	it("is forgotten later, where that can't be written", async () => {
		const { mac, keeper, waits, next } = await keepingTwo();
		mac.storage.writable = false;
		await give(next, { type: "seen", seen: heldBy(keeper), waiting: [waits.order] });
		await give(next, waits);
		expect(keptFor(mac)).toHaveLength(2);
		mac.storage.writable = true;
		await give(next, {
			type: "removal",
			order: madeId(),
			ask: madeId(),
			device: (await newKey()).id,
		});
		expect(keptFor(mac)).toEqual([waits.order]);
	});

	it("is answered with 64 names at most, the newest", async () => {
		const { mac, phone, wire } = await macWithPhone();
		const [order, ask] = [madeId(), madeId()];
		const { stamp, ...stored } = item(mac);

		const out = await Promise.all(
			Array.from({ length: 64 }, async (_, n) => ({ id: (await newKey()).id, name: `Old ${n}` })),
		);

		mac.storage.write(stamp, {
			...stored,
			answers: [{ order, ask, device: phone.device.id, out }],
		});
		await give(wire, { type: "removal", order, ask, device: phone.device.id });
		const answer = readFromMac(wire.said.at(-1) ?? "");
		const names = "out" in answer ? answer.out.map(({ name }) => name) : [];

		expect(names).toHaveLength(64);
		expect(names).toContain(phone.device.name);
	});

	it("is carried out afresh when what it names is on the list again", async () => {
		const { between, time, mac, phone, wire, keeper } = await macWithPhone();

		const order = {
			type: "removal",
			order: madeId(),
			ask: madeId(),
			device: phone.device.id,
		} as const;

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
		between.listed = [{ id, name: "Old name", kind, alg: ALG, registeredAt, leaving: false }];
		between.registrations.length = 0;

		expect(await phone.signedInAgain()).toBe(true);
		expect(between.registrations).toMatchObject([{ statement: { id, name: "Old name", keys } }]);
	});

	it("stays out if it was removed, is leaving, or can't tell", async () => {
		const { between, phone } = await macWithPhone();
		const { id, name, kind } = statementOf(phone.device, "device");
		const registeredAt = "2026-12-19T10:00:00.000Z";
		between.registrations.length = 0;

		for (const listed of [
			[],
			[{ id, name, kind, alg: ALG, registeredAt, leaving: true }],
			undefined,
		]) {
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
		const again = restarted(mac);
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
				const keys = await idsOf(statementOf(device, "device").keys);

				return {
					entry: { ...one, entry: crypto.randomUUID(), id: device.id, name: device.name, keys },
					approver: "",
				};
			}),
		);

		const child = await newDevice("phone", "Child");
		const keys = await idsOf(statementOf(child, "device").keys);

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
		const again = restarted(mac);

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
		const again = restarted(mac);

		expect(await again.start()).toBe("known");
		expect([again.door, again.listed]).toEqual(["open", []]);
		await until(async () => (await ada.devices()).removals[0]?.finished !== undefined);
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
		const again = restarted(mac);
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
		const again = restarted(mac);
		await again.start();

		await until(async () => (await ada.devices()).removals[0]?.finished !== undefined);
		expect((await ada.devices()).removals[0]?.finished?.out).toBe(0);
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

	it("a call held back until a newer one was made closes nothing, and is refused", async () => {
		const { ada, back, mac, time } = await reallyHome();
		const phone = await ada.add("phone", "Lost phone");
		back.state.holds = true;
		mac.reconnect();
		await until(async () => back.held.length === 1);
		back.state.holds = false;
		time.pass(2000);
		mac.reconnect();
		await until(async () => mac.door === "open");

		expect(await back.held[0]?.letThrough()).toEqual({
			status: 503,
			code: "retry_later",
			now: undefined,
		});
		const before = mac.carriedOut.length;
		await ada.remove({ device: phone.id });
		await until(async () => mac.carriedOut.length === before + 1);
		expect([mac.on, mac.door]).toEqual([true, "open"]);
		expect(back.held).toHaveLength(1);
	});

	it("of two calls signed in the same second, the one that came later has the connection", async () => {
		const { service, time, mac } = await reallyHome();
		mac.stop();
		const at = time.date();
		const { pass = "" } = item(mac).passes ?? {};
		const nonces = [1, 2].map(() => b64u(randomBytes(16)));

		const [first, second] = [
			await service.live(mac.device, at, nonces[0] ?? "", pass),
			await service.live(mac.device, at, nonces[1] ?? "", pass),
		];

		if (!("line" in first) || !("line" in second)) {
			throw new Error("It was refused.");
		}

		await first.line.next();
		expect(await first.line.next()).toEqual({ closed: 4004, reason: nonces[1] });
		expect(await second.line.next()).toHaveProperty("said");
		second.line.close();
	});

	it("a Mac turned off and started again is told the service has its last `seen`", async () => {
		const { mac, time } = await reallyHome();
		await mac.turnOff();
		expect(item(mac).owes).toBe(true);
		const again = restarted(mac);
		await again.start();
		await nextTry(time);
		await until(async () => !item(again).owes);
		expect(again.on).toBe(false);
	});

	it("the older of two copies stops, and the newer goes on", async () => {
		const { mac } = await reallyHome();
		const copy = copyOf(mac);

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
		const again = restarted(mac);

		expect(await again.start()).toBe("known");
		expect(again.door).toBe("open");
	});
});

/** A grant that raises the phone's agents, under a number given out now. */
const raising = async ({ mac, phone }: Hearing) => {
	const number = mac.freshNumber();
	const entry: Entry = { ...entryOf(mac, phone.device), agents: "read", agentsBy: "this-mac" };
	const signature = await signGrant(mac.device, mac.id, number, entry, "");

	return async () => mac.grant(entry, number, signature);
};

/** An approval of a new tablet, under a number given out now. */
const adding = async ({ mac, between, time }: Hearing) => {
	const tablet = await newPhone(between, time, "Tablet");
	const approval = await approvalOf(mac, tablet, mac, mac.freshNumber());

	return async () => mac.approve(approval);
};

describe("an approval or a grant that is on its way as something is removed", () => {
	/** What removes something, though what it names isn't on the list. */
	const ways: ReadonlyArray<readonly [string, (heard: Hearing) => Promise<string | void>]> = [
		[
			"an order",
			async ({ wire }) => {
				await give(wire, {
					type: "removal",
					order: madeId(),
					ask: madeId(),
					device: (await newKey()).id,
				});

				return undefined;
			},
		],
		["a device, or the person at the Mac", async ({ mac }) => mac.remove(crypto.randomUUID())],
	];

	const each = ways.flatMap(([by, remove]) => [
		["an approval", by, remove, adding, "added"] as const,
		["a grant", by, remove, raising, "raised"] as const,
	]);

	it.each(each)("is ended: %s, by %s", async (_what, _by, remove, making, done) => {
		const home = await macWithPhone();
		const { mac } = home;
		const before = mac.list;

		// Its number was given out, and not used yet.
		const late = await making(home);
		await remove(home);
		expect(await late()).toBe("its number");

		// Its number is taken, and the change isn't stored yet: the Mac has only read what it has so far.
		const under = await making(home);
		const read = mac.storage.read.bind(mac.storage);
		let removing: Promise<unknown> | undefined;

		mac.storage.read = () => {
			// Once only, as a removal reads it too.
			mac.storage.read = read;
			removing = remove(home);

			return read();
		};

		expect(await under()).toContain("removed meanwhile");
		await removing;
		expect(mac.list).toBe(before);

		// One under a number given out since is a new decision.
		expect(await (await making(home))()).toBe(done);
	});

	it("is ended by clearing the list, and by an order that is only read later", async () => {
		const home = await macWithPhone();
		const late = await adding(home);
		await heardAfterSleep(home, {
			said: JSON.stringify({
				type: "removal",
				order: madeId(),
				ask: madeId(),
				device: home.phone.device.id,
			}),
		});
		home.mac.reconnect();
		await home.keeper.serve(await lastOf(home.between));
		await until(async () => home.mac.door === "open");
		expect(await late()).toBe("its number");
		const last = await adding(home);
		await home.mac.clear();
		expect(await last()).toBe("its number");
	});
});
