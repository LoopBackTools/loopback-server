import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Tunnel } from "../../src/contract/index.ts";
import { newDevice } from "../devices/device.ts";
import { madeId } from "../devices/between.ts";
import type { Device } from "../devices/device.ts";
import { moveOn } from "./clock.ts";
import { PHONE, resetPhone } from "./phone.ts";
import { left, listen, macOn, newPerson, NOTHING, refusal, rowsOf, stranger } from "./service.ts";
import type { Person } from "./service.ts";
import { CLOUD, resetCloud } from "./tunnels.ts";

beforeEach(() => {
	resetCloud();
	resetPhone();
});

const MINUTE = 60_000;

/** Has a Mac asked to remove a phone, which it answers, so that the store keeps the answer and the Mac's key. */
const answersOne = async (ada: Person, study: Device, mac: ReturnType<typeof macOn>) => {
	const device = stranger();
	const ask = madeId();
	const { orders } = await ada.remove({ ask, mac: study.id, device });
	const asked = { order: orders[0]?.id ?? "", ask, device };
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
	await ada.remove({ mac: work.id, device: stranger() });
	const { id: window, seat } = await ada.openWindow(phone);
	const tunnel: Tunnel = await (await mac.call("GET", "/tunnel")).json();
	const name = new URL(tunnel.address ?? "").hostname.replace(".mac.test", "");
	await ada.endSignIn("s9");

	return { ada, study, mac, window, seat, name, isUp: () => CLOUD.made.has(name) };
};

describe("an account that is deleted", () => {
	it("leaves nothing but the names of its tunnels and the sign-ins that ended lately, from the moment that is answered", async () => {
		const { ada, name } = await withEverything();
		const before = await rowsOf(ada);
		await ada.erase();
		const after = await rowsOf(ada);

		// Otherwise the test would pass with a table that nothing had ever been put in.
		expect(Object.keys(before).toSorted()).toEqual(
			(await ada.everything())
				.map(({ table }) => table)
				.filter((table) => table !== "effect_sql_migrations")
				.toSorted(),
		);
		expect(Object.keys(after).toSorted()).toEqual(["ended_sign_ins", "person", "tunnels"]);
		expect(after["ended_sign_ins"]).toEqual([{ sign_in: "s9", until: expect.any(Number) }]);
		expect(after["person"]).toEqual([
			{ one: 1, id: "", erased_until: expect.any(Number), stopped: 0, stopped_said_at: null },
		]);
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

		expect(Object.keys(await rowsOf(ada)).toSorted()).toEqual(["ended_sign_ins", "person"]);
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

	it("is refused for as long as a token may still be let in, and five minutes more", async () => {
		const { ada } = await withEverything();
		await ada.erase(3600);
		moveOn(ada.store, 64 * MINUTE);
		await ada.alarm();
		expect(await refusal(await ada.ask("GET", "/devices"))).toBe("410 account.deleted");
		moveOn(ada.store, MINUTE);
		await ada.alarm();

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
		expect(Object.keys(await rowsOf(ada)).toSorted()).toEqual(["person", "tunnels"]);
		expect(await refusal(await ada.ask("GET", "/devices"))).toBe("410 account.deleted");
		CLOUD.down = false;
		moveOn(ada.store, 60 * MINUTE);
		await ada.alarm();
		errors.mockRestore();

		expect(isUp()).toBe(false);
		expect(await left(ada)).toEqual(NOTHING);
	});

	it.each([
		["shorter", "longer", 0, 3600],
		["longer", "shorter", 3600, 0],
	])(
		"deleted twice, for a %s time and then a %s one, is refused until the later end",
		async (_first, _then, once, again) => {
			const { ada } = await withEverything();
			await ada.erase(once);
			await ada.erase(again);
			moveOn(ada.store, 59 * MINUTE);
			await ada.alarm();
			expect(await refusal(await ada.ask("GET", "/devices"))).toBe("410 account.deleted");
			moveOn(ada.store, 6 * MINUTE);
			await ada.alarm();

			expect(await left(ada)).toEqual(NOTHING);
		},
	);

	it("that never used Connect can't begin to, and leaves nothing behind", async () => {
		const ada = newPerson();
		expect(await ada.erase()).toEqual({ left: false });
		moveOn(ada.store, 5 * MINUTE);

		expect(await refusal(await ada.register(await newDevice("mac", "Study Mac")))).toBe(
			"410 account.deleted",
		);
		moveOn(ada.store, 5 * MINUTE);
		await ada.alarm();
		expect(await left(ada)).toEqual(NOTHING);
	});

	it("says whether a tunnel of theirs is left, and goes on with it when asked again, also without its alarm", async () => {
		const { ada, isUp } = await withEverything();
		CLOUD.down = true;
		expect(await ada.erase()).toEqual({ left: true });
		await ada.alarm();
		await runInDurableObject(ada.stub(), async (_store, { storage }) => storage.deleteAlarm());
		CLOUD.down = false;
		moveOn(ada.store, 24 * 60 * MINUTE);
		expect(await ada.alarm()).toBe(false);
		expect(isUp()).toBe(true);

		expect(await ada.erase()).toEqual({ left: true });
		expect(await ada.alarm()).toBe(true);
		await expect.poll(isUp).toBe(false);

		// The mark that refuses every call stands still, and is no work.
		expect(await ada.erase()).toEqual({ left: false });
		expect(Object.keys(await rowsOf(ada))).toEqual(["person"]);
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
		const before = await rowsOf(bo);
		await ada.erase();

		expect(await rowsOf(bo)).toEqual(before);
	});
});
