import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REMOVAL_KEPT } from "../../src/domain/limits.ts";
import type { DUE } from "../../src/store/due.ts";
import { newDevice } from "../devices/device.ts";
import type { Device } from "../devices/device.ts";
import { madeId } from "../devices/between.ts";
import { moveOn, timeOf } from "./clock.ts";
import { PHONE, resetPhone } from "./phone.ts";
import { left, macOn, newPerson, NOTHING, rowsOf, stranger } from "./service.ts";
import type { Person } from "./service.ts";
import { CLOUD, resetCloud } from "./tunnels.ts";
import { isDone } from "./worker.ts";

beforeEach(() => {
	resetCloud();
	resetPhone();
});

interface With {
	readonly ada: Person;
	readonly device: Device;
	readonly mac: ReturnType<typeof macOn>;
}

type Leaves = (of: With) => Promise<void>;

/** Ada's Mac, with a tunnel that is up. */
const up: Leaves = async ({ mac }) => {
	await mac.call("POST", "/tunnel");
	await expect
		.poll(async () => (await mac.call("GET", "/tunnel")).json())
		.toMatchObject({ status: "ready" });
};

/** The store started again, as the server it runs on is now. */
const without = async (ada: Person) => {
	CLOUD.deployed = false;
	await evictDurableObject(ada.stub());
};

/** Ways to leave something due of every kind there is. */
const WAYS: Record<keyof typeof DUE, Readonly<Record<string, Leaves>>> = {
	windows: {
		"a window that has run out": async ({ ada, device }) => {
			await ada.openWindow(device);
		},
	},
	removals: {
		"a removal finished long ago": async ({ ada, device, mac }) => {
			const line = await mac.connect();
			await line.take();
			const never = stranger();
			const ask = madeId();
			const { orders } = await ada.remove({ ask, mac: device.id, device: never });
			const seen = await mac.seen(1);
			const asked = { order: orders[0]?.id ?? "", ask, device: never };
			line.say({
				type: "removed",
				...asked,
				out: [],
				seen,
				signature: await mac.removed(asked, [], seen),
			});
			await line.take();
			await line.take();
		},
		"a removal's number that no order is left of": async ({ ada, device }) => {
			const phone = await ada.add("phone", "iPhone");
			await ada.remove({ device: phone.id });
			await ada.remove({ device: device.id });
		},
	},
	unanswered: {
		"a removal that a connected Mac doesn't answer": async ({ ada, mac }) => {
			await mac.connect();
			await ada.remove({ device: (await newDevice("phone", "Never registered")).id });
		},
		"a removal sent to a Mac that has left since": async ({ ada, mac }) => {
			const line = await mac.connect();
			await ada.remove({ device: (await newDevice("phone", "Never registered")).id });
			line.socket.close();
		},
		"a `tunnel` that a connected Mac doesn't answer": async (of) => {
			await of.mac.connect();
			await up(of);
			await of.ada.stop();
		},
	},
	tunnels: {
		"a tunnel nobody uses": up,
		"a tunnel nobody uses, where the server has none now": async (of) => {
			await up(of);
			await without(of.ada);
		},
		"a tunnel to remove, where the server has none now": async (of) => {
			await up(of);
			await without(of.ada);
			await of.mac.call("DELETE", "/tunnel");
		},
		"a tunnel to make, where the server has none now": async ({ ada, mac }) => {
			CLOUD.down = true;
			await mac.call("POST", "/tunnel");
			await without(ada);
		},
		"a tunnel to make, with no room": async ({ mac }) => {
			CLOUD.full = true;
			await mac.call("POST", "/tunnel");
		},
		"a tunnel to remove, with the tunnels down": async (of) => {
			await up(of);
			CLOUD.down = true;
			await of.mac.call("DELETE", "/tunnel");
		},
		"a tunnel to remove, as the account was stopped, with the tunnels down": async (of) => {
			await up(of);
			CLOUD.down = true;
			await of.ada.stop();
		},
		"a tunnel to make, where each call dies": async ({ mac }) => {
			CLOUD.broken = true;
			await mac.call("POST", "/tunnel");
		},
	},
	signIns: {
		"a sign-in that ended": async ({ ada }) => {
			await ada.endSignIn("s9");
		},
	},
	erasure: {
		"a deleted account": async ({ ada }) => {
			await ada.erase();
		},
		"a deleted account, with a tunnel that can't be removed": async (of) => {
			await up(of);
			CLOUD.down = true;
			await of.ada.erase();
		},
		"a deleted account, one of whose sign-ins ended later": async ({ ada }) => {
			await ada.erase();
			moveOn(ada.store, 5 * 60_000);
			await ada.endSignIn("s9");
		},
		"a deleted account that was stopped, with a tunnel that can't be removed": async (of) => {
			await up(of);
			CLOUD.down = true;
			await of.ada.stop();
			await of.ada.erase();
		},
	},
	waiting: {
		"something the phone was told of": async ({ mac }) => {
			await mac.call("POST", "/waiting", { id: "a".repeat(32) });
		},
		"something the phone can't be told": async ({ mac }) => {
			PHONE.down = true;
			await mac.call("POST", "/waiting", { id: "a".repeat(32) });
		},
		"something to tell the phone, where each call dies": async ({ mac }) => {
			PHONE.broken = true;
			await mac.call("POST", "/waiting", { id: "a".repeat(32) });
		},
		"something settled, where the server can reach no phone now": async ({ ada, mac }) => {
			await mac.call("POST", "/waiting", { id: "a".repeat(32) });
			await expect.poll(() => PHONE.calls.length).toBe(1);
			PHONE.deployed = false;
			await evictDurableObject(ada.stub());
			await mac.call("DELETE", `/waiting/${"a".repeat(32)}`);
		},
	},
};

describe("what is owed", () => {
	it("is due again as a store starts, where the last one stopped before it set its alarm", async () => {
		const ada = newPerson();
		await ada.openWindow(await ada.add("mac", "Study Mac"));

		const set = await runInDurableObject(ada.stub(), async (_store, { storage }) => {
			const was = await storage.getAlarm();
			await storage.deleteAlarm();

			return was;
		});

		await evictDurableObject(ada.stub());

		expect(set).not.toBeNull();
		expect(await runInDurableObject(ada.stub(), (_store, { storage }) => storage.getAlarm())).toBe(
			set,
		);
	});
});

describe("a Mac that was removed", () => {
	it("is named nowhere in the store once its removal is forgotten, whatever was counted of it", async () => {
		const ada = newPerson();
		const gone = await ada.add("mac", "Study Mac");
		const laptop = macOn(ada, await ada.add("mac", "Laptop"));
		const mac = macOn(ada, gone);
		await up({ ada, device: gone, mac });

		expect((await mac.call("POST", "/tunnel/replace")).status).toBe(200);
		expect((await mac.call("POST", "/waiting", { id: "a".repeat(32) })).status).toBe(202);

		const tablesNaming = async () =>
			(await ada.everything())
				.filter(({ rows }) => JSON.stringify(rows).includes(gone.id))
				.map(({ table }) => table);

		expect(await tablesNaming()).toEqual(
			expect.arrayContaining(["key_changes", "macs_new", "nonces", "waiting_new"]),
		);

		const line = await laptop.connect();
		await line.take();
		const ask = madeId();
		const { orders } = await ada.remove({ ask, device: gone.id });
		const asked = { order: orders[0]?.id ?? "", ask, device: gone.id };
		const seen = await laptop.seen(1);
		const signature = await laptop.removed(asked, [], seen);
		line.say({ type: "removed", ...asked, out: [], seen, signature });
		await line.take();
		expect(await line.take()).toEqual({ type: "seen" });
		line.socket.close();

		// Counted in days and never by this Mac's clock: a finished removal is listed for 30.
		for (let day = 0; day < 32; day += 1) {
			moveOn(ada.store, 86_400_000);
			// oxlint-disable-next-line no-await-in-loop -- one day after another
			await ada.alarm();
		}

		expect(await tablesNaming()).toEqual([]);
	});
});

const WAITING = "a".repeat(32);

/** The store's alarm, run without waiting for what it starts. */
const alarmOf = async (ada: Person) => runDurableObjectAlarm(ada.stub());

const alarmAt = async (ada: Person) =>
	runInDurableObject(ada.stub(), async (_store, { storage }) => storage.getAlarm());

/** What the tunnels were asked, whichever it was about. */
const askedOf = () => CLOUD.calls.map((call) => call.split(" ")[0]);

const toldOf = () => PHONE.calls.map(({ what }) => what);

describe("a call outside that hangs", () => {
	it("holds up no removal, not even that of the tunnel it is about, and no connection's end", async () => {
		const warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const ada = newPerson();
		const stolen = await ada.add("mac", "Stolen Mac");
		const mac = macOn(ada, stolen);
		const other = macOn(ada, await ada.add("mac", "Study Mac"));
		const line = await other.connect();
		await line.take();

		const hangs = Promise.withResolvers<void>();
		CLOUD.hung.set("make", hangs.promise);
		PHONE.until = hangs.promise;
		await mac.call("POST", "/waiting", { id: WAITING });
		await mac.call("POST", "/tunnel");
		await expect.poll(() => [toldOf(), CLOUD.calls.length]).toEqual([["waiting"], 1]);
		const name = CLOUD.calls[0]?.replace("make ", "") ?? "";

		await ada.remove({ device: stolen.id });
		await expect.poll(() => CLOUD.calls).toEqual([`make ${name}`, `remove ${name}`]);
		expect(await line.take()).toMatchObject({ type: "removal", device: stolen.id });

		// That is lost on its way, as far as the store can tell.
		moveOn(ada.store, 60_500);
		await alarmOf(ada);
		expect(await line.closed).toBe(1011);

		hangs.resolve();
		await isDone(ada.store);
		await ada.alarm();
		warnings.mockRestore();
		expect(toldOf()).toEqual(["waiting", "settled"]);
		expect(CLOUD.calls).toHaveLength(2);
		expect(CLOUD.made.has(name)).toBe(false);

		expect((await ada.everything()).filter(({ table }) => table === "tunnels")).toEqual([
			{ table: "tunnels", rows: [] },
		]);
	});

	it("is the only one there is for its tunnel until it ends, but for a removal", async () => {
		const ada = newPerson();
		const device = await ada.add("mac", "Study Mac");
		const mac = macOn(ada, device);
		await up({ ada, device, mac });
		const hangs = Promise.withResolvers<void>();
		CLOUD.hung.set("rest", hangs.promise);
		CLOUD.calls = [];
		moveOn(ada.store, 31 * 86_400_000);
		await alarmOf(ada);

		await expect.poll(askedOf).toEqual(["rest"]);

		// The Mac is here again, so its tunnel is wanted after all.
		expect(await (await mac.call("GET", "/tunnel")).json()).toEqual({ status: "making" });
		await alarmOf(ada);
		expect(askedOf()).toEqual(["rest"]);
		const next = await alarmAt(ada);
		expect(next).toBeGreaterThan(timeOf(ada.store));
		expect(next).toBeLessThanOrEqual(timeOf(ada.store) + 60_000);

		hangs.resolve();
		await isDone(ada.store);
		await ada.alarm();
		expect(askedOf()).toEqual(["rest", "make"]);
		expect(await (await mac.call("GET", "/tunnel")).json()).toMatchObject({ status: "ready" });
	});

	it("is written down before a store that nothing else needs is emptied", async () => {
		const ada = newPerson();
		const mac = macOn(ada, await ada.add("mac", "Study Mac"));
		const hangs = Promise.withResolvers<void>();
		PHONE.until = hangs.promise;
		await mac.call("POST", "/waiting", { id: WAITING });
		await expect.poll(toldOf).toEqual(["waiting"]);
		await ada.erase();
		moveOn(ada.store, 601_000);
		await alarmOf(ada);
		expect((await left(ada)).tables).toContain("person");

		hangs.resolve();
		await isDone(ada.store);
		expect(await left(ada)).toEqual(NOTHING);
	});

	it("is made again by a store that stopped in the middle of it, though nobody calls", async () => {
		const ada = newPerson();
		const mac = macOn(ada, await ada.add("mac", "Study Mac"));
		PHONE.until = Promise.withResolvers<void>().promise;
		const before = Date.now();
		await mac.call("POST", "/waiting", { id: WAITING });
		await expect.poll(toldOf).toEqual(["waiting"]);

		// What wakes the next one is stored before this one stops.
		await expect.poll(async () => alarmAt(ada)).toBeGreaterThan(before + 30_000);
		expect(await alarmAt(ada)).toBeLessThanOrEqual(Date.now() + 60_000);

		await runInDurableObject(ada.stub(), (_store, state) => {
			state.abort("Stopped, as a deploy would.");
		}).catch(() => undefined);

		// The call that stopped with it is never done, so nothing here waits for that.
		PHONE.until = Promise.resolve();
		await alarmOf(ada);
		await expect.poll(toldOf).toEqual(["waiting", "waiting"]);
	});
});

describe("the store's one alarm", () => {
	it("is set for the earliest there is, though one that looked before is slower to set it", async () => {
		const ada = newPerson();
		const phone = await ada.add("phone", "iPhone");

		const [set, closes] = await runInDurableObject(ada.stub(), async (store, { storage }) => {
			const getAlarm = storage.getAlarm.bind(storage);
			const isAsked = Promise.withResolvers<void>();
			const goOn = Promise.withResolvers<void>();

			const asking = vi.spyOn(storage, "getAlarm").mockImplementationOnce(async () => {
				isAsked.resolve();
				await goOn.promise;

				return getAlarm();
			});

			// Due in ten minutes, and a window in five.
			const later = store.endSignIn("s9", 0, {});
			await isAsked.promise;

			const sooner = store.openWindow(
				{ signIn: `${ada.name}-app`, expiresAt: Infinity },
				phone.id,
				{},
			);

			await Promise.race([sooner, scheduler.wait(500)]);
			goOn.resolve();
			await Promise.all([later, sooner]);
			asking.mockRestore();

			const [window] = storage.sql
				.exec<{ at: number }>("SELECT closes_at AS at FROM windows")
				.toArray();

			return [await getAlarm(), window?.at] as const;
		});

		expect(set).toBe(closes);
	});

	// When the alarm is set for and when the store's one window closes, in seconds from now.
	it.each([
		["stays where it is while it is due already", -30, -60, false],
		["comes forward for what is due already", 60, -60, true],
		["is set for what is due already, where there is none", undefined, -60, true],
		["moves on to what is still to come", 60, 300, true],
		["stays where it is for what it is set for", 300, 300, false],
	] as const)("%s, as the store is made again", async (_what, alarmIn, closesIn, isSet) => {
		const ada = newPerson();
		await ada.openWindow(await ada.add("phone", "iPhone"));
		const now = Date.now();
		const closes = now + closesIn * 1000;

		const { getAlarm, setAlarm } = await runInDurableObject(ada.stub(), (_store, { storage }) => {
			storage.sql.exec("UPDATE windows SET closes_at = ?", closes);
			// The next instance has a storage of its own, so this is done to the class of them all.
			// oxlint-disable-next-line typescript/no-unsafe-assignment -- the platform's types leave a prototype as any
			const kind: DurableObjectStorage = Object.getPrototypeOf(storage);

			return {
				getAlarm: vi
					.spyOn(kind, "getAlarm")
					.mockImplementation(async () => (alarmIn === undefined ? null : now + alarmIn * 1000)),
				setAlarm: vi.spyOn(kind, "setAlarm").mockImplementation(async () => undefined),
			};
		});

		try {
			await evictDurableObject(ada.stub());
			await runInDurableObject(ada.stub(), () => undefined);

			expect(getAlarm).toHaveBeenCalled();
			expect(setAlarm.mock.calls).toEqual(isSet ? [[closes]] : []);
		} finally {
			getAlarm.mockRestore();
			setAlarm.mockRestore();
		}
	});
});

/** Takes a table from a store, so that whatever needs it fails. */
const losing = async (ada: Person, table: string) =>
	runInDurableObject(ada.stub(), (_store, { storage }) => {
		storage.sql.exec(`ALTER TABLE ${table} RENAME TO ${table}_gone`);
	});

/** Gives it back, as it was. */
const givenBack = async (ada: Person, table: string) =>
	runInDurableObject(ada.stub(), (_store, { storage }) => {
		storage.sql.exec(`ALTER TABLE ${table}_gone RENAME TO ${table}`);
	});

/** Has a store refuse one change of one row, as a fault in that row alone would. */
const stuckAt = async (ada: Person, change: string, row: string) =>
	runInDurableObject(ada.stub(), (_store, { storage }) => {
		storage.sql.exec(
			`CREATE TRIGGER stuck BEFORE ${change} WHEN ${row} BEGIN SELECT RAISE(ABORT, 'Stuck.'); END`,
		);
	});

const tunnelsOf = async (ada: Person) =>
	runInDurableObject(ada.stub(), (_store, { storage }) =>
		storage.sql
			.exec<{ name: string }>("SELECT name FROM tunnels")
			.toArray()
			.map(({ name }) => name),
	);

/** Keeps what's logged on purpose out of the run's output, until the function it answers is called. */
const quiet = () => {
	const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
	const warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined);

	return () => {
		errors.mockRestore();
		warnings.mockRestore();
	};
};

describe("one thing that fails", () => {
	it("keeps no other kind from its turn: a removed Mac's tunnel goes, and one that lost its removal is cut off", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const ada = newPerson();
		const stolen = await ada.add("mac", "Stolen Mac");
		const line = await macOn(ada, await ada.add("mac", "Study Mac")).connect();
		await line.take();
		await up({ ada, device: stolen, mac: macOn(ada, stolen) });
		const [name = ""] = await tunnelsOf(ada);
		CLOUD.down = true;
		await ada.remove({ device: stolen.id });
		expect(await line.take()).toMatchObject({ type: "removal" });
		expect(CLOUD.removed.has(name)).toBe(false);
		await losing(ada, "windows");
		CLOUD.down = false;
		moveOn(ada.store, 60_500);
		await ada.alarm();

		expect(CLOUD.removed.has(name)).toBe(true);
		expect(await line.closed).toBe(1011);
		expect(JSON.stringify(errors.mock.calls)).toContain("connect.alarm_failed");
		expect(await alarmAt(ada)).toBeLessThanOrEqual(Date.now() + 60_000);
		errors.mockRestore();
		warnings.mockRestore();
	});

	it.each([0, 1])(
		"is one of two tunnels that can't be rested, at %i, and the other rests",
		async (at) => {
			const loud = quiet();
			const ada = newPerson();
			const device = await ada.add("mac", "Study Mac");
			const mac = macOn(ada, device);
			await up({ ada, device, mac });

			// Its Mac moves to another, and is never heard from at the new address: both are up.
			await mac.call("POST", "/tunnel/move");
			await expect
				.poll(async () => (await tunnelsOf(ada)).filter((name) => CLOUD.made.get(name)?.up))
				.toHaveLength(2);
			await isDone(ada.store);
			const names = await tunnelsOf(ada);
			await stuckAt(ada, "UPDATE ON tunnels", `OLD.name = '${names[at]}' AND NEW.wanted = 'rest'`);
			moveOn(ada.store, 31 * 24 * 3_600_000);
			await ada.alarm();
			loud();

			expect(names.map((name) => CLOUD.made.get(name)?.up)).toEqual([at === 0, at === 1]);
		},
	);

	it("keeps no tunnel from its removal: not one that can't be rested", async () => {
		const loud = quiet();
		const ada = newPerson();
		const stolen = await ada.add("mac", "Stolen Mac");
		await up({ ada, device: stolen, mac: macOn(ada, stolen) });
		const [gone = ""] = await tunnelsOf(ada);
		CLOUD.down = true;
		await ada.remove({ device: stolen.id });

		// After enough tries in vain the next is an hour away, so it doesn't come before the test asks for it.
		for (let tries = 0; tries < 9; tries += 1) {
			moveOn(ada.store, 3_600_000);
			// oxlint-disable-next-line no-await-in-loop -- one try after another
			await ada.alarm();
		}

		CLOUD.down = false;
		const study = macOn(ada, await ada.add("mac", "Study Mac"));
		await study.call("POST", "/tunnel");
		await ada.alarm();
		expect(await (await study.call("GET", "/tunnel")).json()).toMatchObject({ status: "ready" });
		expect(CLOUD.removed.has(gone)).toBe(false);
		await stuckAt(ada, "UPDATE ON tunnels", "NEW.wanted = 'rest'");
		moveOn(ada.store, 31 * 24 * 3_600_000);
		await ada.alarm();
		loud();

		expect(CLOUD.removed.has(gone)).toBe(true);
	});

	// Either may come first, so each is the one that fails once.
	describe.each([0, 1])("where it is the one of two at %i", (at) => {
		it("is a Mac whose connection can't be ended, and the other's ends", async () => {
			const loud = quiet();
			const ada = newPerson();
			const macs = [await ada.add("mac", "Study Mac"), await ada.add("mac", "Work Mac")];
			const lines = [];

			for (const mac of macs) {
				// oxlint-disable-next-line no-await-in-loop -- one after another
				const line = await macOn(ada, mac).connect();
				// oxlint-disable-next-line no-await-in-loop -- as above
				await line.take();
				lines.push(line);
			}

			await ada.remove({ device: stranger() });
			await stuckAt(ada, "UPDATE ON macs", `OLD.device = '${macs[at]?.id}'`);
			moveOn(ada.store, 60_500);
			await ada.alarm();
			loud();

			expect(await lines[1 - at]?.closed).toBe(1011);
			expect(lines[at]?.socket.readyState).toBe(WebSocket.OPEN);
		});

		it("is a window that can't be closed, and the other closes", async () => {
			const loud = quiet();
			const ada = newPerson();
			const phone = await ada.add("phone", "iPhone");
			const windows = [(await ada.openWindow(phone)).id, (await ada.openWindow(phone)).id];
			await stuckAt(ada, "DELETE ON windows", `OLD.id = '${windows[at]}'`);
			moveOn(ada.store, 3_600_000);
			await ada.alarm();
			loud();

			expect((await rowsOf(ada))["windows"]).toMatchObject([{ id: windows[at] }]);
		});
	});
});

describe("an alarm that fails", () => {
	it("is set for a minute on at the latest by a call too, where what is due can't be read", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const ada = newPerson();
		await ada.add("mac", "Study Mac");
		await losing(ada, "asks");
		expect(await alarmAt(ada)).toBeNull();
		expect((await ada.ask("GET", "/devices")).status).toBe(200);
		errors.mockRestore();

		expect(await alarmAt(ada)).toBeLessThanOrEqual(Date.now() + 60_000);
		expect(await alarmAt(ada)).not.toBeNull();
	});

	it("comes though the store stopped in that minute, so what a Mac was told is seen to", async () => {
		const loud = quiet();
		const ada = newPerson();
		const phone = await ada.add("phone", "iPhone");
		const mac = macOn(ada, await ada.add("mac", "Study Mac"));
		const line = await mac.connect();
		await line.take();
		await ada.remove({ device: phone.id });
		const message = await line.take();

		if (message.type !== "removal") {
			throw new Error(`Not a removal: ${message.type}`);
		}

		const { order, ask, device } = message;
		const asked = { order, ask, device };
		const seen = await mac.seen(1);
		await losing(ada, "windows");
		await runInDurableObject(ada.stub(), async (_store, { storage }) => storage.deleteAlarm());
		line.say({
			type: "removed",
			...asked,
			out: [],
			seen,
			signature: await mac.removed(asked, [], seen),
		});
		expect(await line.take()).toMatchObject({ type: "seen" });
		const set = await alarmAt(ada);
		expect(set).toBeLessThanOrEqual(Date.now() + 60_000);

		await evictDurableObject(ada.stub());
		expect(await alarmAt(ada)).toBe(set);
		await givenBack(ada, "windows");
		expect((await rowsOf(ada))["orders"]).toHaveLength(1);
		moveOn(ada.store, REMOVAL_KEPT + 1000);
		await ada.alarm();
		loud();

		expect(await rowsOf(ada)).not.toHaveProperty("orders");
	});

	it("is set for a minute on at the latest where what it started fails", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const ada = newPerson();
		const mac = macOn(ada, await ada.add("mac", "Study Mac"));
		const hangs = Promise.withResolvers<void>();
		PHONE.until = hangs.promise;
		await mac.call("POST", "/waiting", { id: WAITING });
		await expect.poll(toldOf).toEqual(["waiting"]);
		await losing(ada, "waiting");
		await runInDurableObject(ada.stub(), async (_store, { storage }) => storage.deleteAlarm());
		hangs.resolve();
		await isDone(ada.store);
		const lines = errors.mock.calls.map((each) => JSON.stringify(each));
		errors.mockRestore();

		expect(lines.filter((line) => line.includes("connect.alarm_failed"))).toHaveLength(1);
		expect(await alarmAt(ada)).toBeLessThanOrEqual(Date.now() + 60_000);
		expect(await alarmAt(ada)).not.toBeNull();
	});

	it("isn't put off for what a call meanwhile found to be due sooner", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const ada = newPerson();
		await ada.openWindow(await ada.add("phone", "iPhone"));
		await losing(ada, "waiting_new");
		const soon = Date.now() + 30_000;

		const set = await runInDurableObject(ada.stub(), async (store, { storage }) => {
			storage.sql.exec("UPDATE windows SET closes_at = ?", soon);
			await storage.deleteAlarm();
			const getAlarm = storage.getAlarm.bind(storage);
			const isAsked = Promise.withResolvers<void>();
			const goOn = Promise.withResolvers<void>();

			const asking = vi.spyOn(storage, "getAlarm").mockImplementationOnce(async () => {
				const found = await getAlarm();
				isAsked.resolve();
				await goOn.promise;

				return found;
			});

			const failing = store.alarm();
			await isAsked.promise;

			const calling = store.devices(
				{ signIn: `${ada.name}-app`, expiresAt: Infinity },
				"everything",
				{},
			);

			await Promise.race([calling, scheduler.wait(500)]);
			goOn.resolve();
			await Promise.all([failing, calling]);
			asking.mockRestore();

			return getAlarm();
		});

		errors.mockRestore();
		expect(set).toBe(soon);
	});

	it("is set again, for a minute on", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		await ada.openWindow(mac);
		await losing(ada, "windows");
		const before = Date.now();
		await ada.alarm();

		const next = await runInDurableObject(ada.stub(), async (_store, { storage }) =>
			storage.getAlarm(),
		);

		errors.mockRestore();

		expect(next).toBeGreaterThanOrEqual(before + 60_000);
		expect(next).toBeLessThanOrEqual(Date.now() + 60_000);
	});
});

describe("after an alarm has run, the next is never set for a time already past", () => {
	const ways = Object.values(WAYS).flatMap((kind) => Object.entries(kind));

	it.each(ways)("with %s", async (_what, leaves) => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const ada = newPerson();
		const device = await ada.add("mac", "Study Mac");
		await leaves({ ada, device, mac: macOn(ada, device) });
		let due = 0;

		for (const days of [0, 31, 0, 0, 1, 31]) {
			moveOn(ada.store, days * 86_400_000 + 1000);

			// oxlint-disable-next-line no-await-in-loop -- one after another
			const { before, after, now } = await runInDurableObject(
				ada.stub(),
				async (store, { storage }) => {
					const set = await storage.getAlarm();
					await store.alarm();
					await isDone(ada.store);

					return { before: set, after: await storage.getAlarm(), now: timeOf(ada.store) };
				},
			);

			due += before === null && after === null ? 0 : 1;

			expect(after ?? Infinity, `after ${days} days`).toBeGreaterThan(now);
		}

		// Each way did leave something to do: otherwise this would hold of an empty store.
		expect(due).toBeGreaterThan(0);
		errors.mockRestore();
	});
});
