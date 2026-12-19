import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Tunnel } from "../../src/contract/index.ts";
import { newDevice } from "../devices/device.ts";
import { madeId } from "../devices/between.ts";
import type { Device } from "../devices/device.ts";
import { moveOn } from "./clock.ts";
import { PHONE, resetPhone } from "./phone.ts";
import { listen, macOn, newPerson, refusal } from "./service.ts";
import type { Person } from "./service.ts";
import { CLOUD, resetCloud } from "./tunnels.ts";

beforeEach(() => {
	resetCloud();
	resetPhone();
});

const MINUTE = 60_000;

/** What is in the store's storage, its alarm included: nothing at all for one that was never made. */
const left = async (person: Person) =>
	runInDurableObject(person.stub(), async (_store, { storage }) => ({
		tables: storage.sql
			.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
			.toArray()
			.map(({ name }) => name)
			.filter((name) => !name.startsWith("_cf_")),
		alarm: await storage.getAlarm(),
	}));

const NOTHING = { tables: [], alarm: null };

/** The rows of each of the store's tables that has any, but for its record of migrations. */
const rows = async (person: Person) =>
	Object.fromEntries(
		(await person.everything())
			.filter((of) => of.rows.length > 0 && of.table !== "effect_sql_migrations")
			.map((of) => [of.table, of.rows]),
	);

/** Has a Mac asked to remove a phone, which it answers, so that the store keeps the answer and the Mac's key. */
const answersOne = async (ada: Person, study: Device, mac: ReturnType<typeof macOn>) => {
	const entry = crypto.randomUUID();
	const ask = madeId();
	const { orders } = await ada.remove({ ask, mac: study.id, entry });
	const asked = { order: orders[0]?.id ?? "", ask, entry };
	const out = [{ id: "A".repeat(43), name: "Ada\u2019s old iPhone" }];
	const seen = await mac.seen(1);
	const line = await mac.connect();
	line.say({
		type: "removed",
		...asked,
		out,
		seen,
		signature: await mac.removed(asked, out, seen),
	});
	await expect
		.poll(async () => (await ada.devices()).removals)
		.toMatchObject([{ finished: { out: 1 } }]);
	line.socket.close();
};

/** Ada, with something in every part of her store. Her store's time is moved on, so a test runs its alarm. */
const withEverything = async () => {
	const ada = newPerson();
	const study = await ada.add("mac", "Ada\u2019s Study Mac");
	const work = await ada.add("mac", "Ada\u2019s Work Mac");
	const phone = await ada.add("phone", "Ada\u2019s iPhone");
	const mac = macOn(ada, study);
	await answersOne(ada, study, mac);
	await mac.call("POST", "/tunnel");
	await expect
		.poll(async () => (await mac.call("GET", "/tunnel")).json())
		.toMatchObject({ status: "ready" });
	moveOn(ada.store, 10 * MINUTE);
	await mac.call("POST", "/tunnel/replace");
	await mac.call("POST", "/waiting", { id: "a".repeat(32) });
	await ada.remove({ mac: work.id, entry: crypto.randomUUID() });
	const { id: window, seat } = await ada.openWindow(phone);
	const tunnel: Tunnel = await (await mac.call("GET", "/tunnel")).json();
	const name = new URL(tunnel.address ?? "").hostname.replace(".mac.test", "");

	return { ada, study, mac, window, seat, name, isUp: () => CLOUD.made.has(name) };
};

describe("an account that is deleted", () => {
	it("leaves nothing but the names of its tunnels, from the moment that is answered", async () => {
		const { ada, name } = await withEverything();
		const before = await rows(ada);
		await ada.erase();
		const after = await rows(ada);

		// Otherwise the test would pass with a table that nothing had ever been put in.
		expect(Object.keys(before).toSorted()).toEqual(
			(await ada.everything())
				.map(({ table }) => table)
				.filter((table) => table !== "effect_sql_migrations")
				.toSorted(),
		);
		expect(Object.keys(after).toSorted()).toEqual(["person", "tunnels"]);
		expect(after["person"]).toEqual([{ one: 1, id: "", erased_at: expect.any(Number) }]);
		expect(after["tunnels"]).toMatchObject([{ name, mac: "", address: null, wanted: "gone" }]);
		expect(JSON.stringify(after)).not.toMatch(/Ada|mac\.|https/);
	});

	it("closes every connection: a Mac's as one that was removed, and a pairing window's", async () => {
		const { ada, mac, window, seat } = await withEverything();
		const line = await mac.connect();
		const holder = listen(await ada.join(window, seat));
		const joiner = listen(await ada.join(window));
		await ada.erase();

		expect(await Promise.all([line.closed, holder.closed, joiner.closed])).toEqual([
			4006, 4002, 4002,
		]);
	});

	it("can't be started again by a token that is still good, and its Macs are told why", async () => {
		const { ada, study, mac, window } = await withEverything();
		const other = await newDevice("phone", "New phone");
		await ada.erase();

		for (const minutes of [0, 5, 4]) {
			moveOn(ada.store, minutes * MINUTE);
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await ada.alarm();

			// oxlint-disable-next-line no-await-in-loop -- as above
			const answers = await Promise.all([
				ada.ask("GET", "/devices"),
				ada.register(study),
				ada.register(other),
				ada.ask("POST", "/removals", { ask: madeId(), device: study.id }),
				ada.ask("POST", "/windows", { holder: study.id }),
				ada.join(window),
				mac.open(),
				mac.call("GET", "/macs"),
				mac.call("POST", "/tunnel"),
				mac.call("POST", "/waiting", { id: "b".repeat(32) }),
			]);

			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await Promise.all(answers.map(refusal)), `after ${minutes} more minutes`).toEqual(
				answers.map(() => "410 account.deleted"),
			);
		}

		expect(Object.keys(await rows(ada))).toEqual(["person"]);
	});

	it("leaves nothing at all ten minutes later, and no alarm", async () => {
		const { ada, isUp } = await withEverything();
		expect(isUp()).toBe(true);
		await ada.erase();
		await ada.alarm();
		expect(isUp()).toBe(false);
		moveOn(ada.store, 10 * MINUTE);
		await ada.alarm();

		expect(await left(ada)).toEqual(NOTHING);
		expect(await ada.devices()).toMatchObject({ devices: [] });
		await evictDurableObject(ada.stub());
		expect(await left(ada)).toEqual(NOTHING);
	});

	it("has its tunnels removed in the end, though that fails for a day, and is kept until then", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const { ada, isUp } = await withEverything();
		CLOUD.down = true;
		await ada.erase();

		for (let hour = 0; hour < 26; hour += 1) {
			moveOn(ada.store, 60 * MINUTE);
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await ada.alarm();
		}

		expect(isUp()).toBe(true);
		expect(Object.keys(await rows(ada)).toSorted()).toEqual(["person", "tunnels"]);
		expect(await refusal(await ada.ask("GET", "/devices"))).toBe("410 account.deleted");
		CLOUD.down = false;
		moveOn(ada.store, 60 * MINUTE);
		await ada.alarm();
		errors.mockRestore();

		expect(isUp()).toBe(false);
		expect(await left(ada)).toEqual(NOTHING);
	});

	it("deleted twice is as deleted once: the ten minutes don't begin again", async () => {
		const { ada } = await withEverything();
		await ada.erase();
		const once = await rows(ada);
		moveOn(ada.store, 9 * MINUTE);
		await ada.erase();
		expect((await rows(ada))["person"]).toEqual(once["person"]);
		await ada.alarm();
		moveOn(ada.store, MINUTE);
		await ada.alarm();

		expect(await left(ada)).toEqual(NOTHING);
	});

	it("that never used Connect can't begin to, and leaves nothing behind", async () => {
		const ada = newPerson();
		await ada.erase();
		moveOn(ada.store, 5 * MINUTE);

		expect(await refusal(await ada.register(await newDevice("mac", "Study Mac")))).toBe(
			"410 account.deleted",
		);
		moveOn(ada.store, 5 * MINUTE);
		await ada.alarm();
		expect(await left(ada)).toEqual(NOTHING);
	});

	it("tells the person's phone nothing more", async () => {
		const { ada } = await withEverything();
		await ada.erase();
		PHONE.calls = [];
		await ada.alarm();

		expect(PHONE.calls).toEqual([]);
	});

	it("is nobody else's: another person's store is as it was", async () => {
		const [{ ada }, { ada: bo }] = [await withEverything(), await withEverything()];
		const before = await rows(bo);
		await ada.erase();

		expect(await rows(bo)).toEqual(before);
	});
});
