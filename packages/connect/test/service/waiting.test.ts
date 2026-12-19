import { evictDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { newDevice } from "../devices/device.ts";
import { moveOn } from "./clock.ts";
import { PHONE, resetPhone } from "./phone.ts";
import { macOn, newPerson, refusal } from "./service.ts";

beforeEach(resetPhone);

const MINUTE = 60_000;
const idOf = (n: number) => n.toString(16).padStart(32, "0");
const ID = idOf(7);

/** Ada, with a Mac. Her store's time is moved on, so its alarm waits until a test runs it. */
const withMac = async () => {
	const ada = newPerson();
	const device = await ada.add("mac", "Ada\u2019s Study Mac");
	moveOn(ada.store, 60 * MINUTE);
	const mac = macOn(ada, device);

	return {
		ada,
		device,
		mac,
		needs: async (id = ID) => mac.call("POST", "/waiting", { id }),
		settles: async (id = ID) => mac.call("DELETE", `/waiting/${id}`),
	};
};

const said = () => PHONE.calls.map(({ what, id }) => [what, id]);

describe("something on a Mac that needs the person", () => {
	it("is told to their phone once, though the Mac says it twice, with the Mac's id and no name", async () => {
		const { ada, device, needs } = await withMac();
		const response = await needs();

		expect([response.status, await response.text()]).toEqual([202, ""]);
		expect((await needs()).status).toBe(202);
		await ada.alarm();
		expect((await needs()).status).toBe(202);
		await ada.alarm();

		expect(PHONE.calls).toEqual([
			{
				what: "waiting",
				person: expect.any(String),
				signIns: [],
				by: `${ada.name}-app`,
				mac: device.id,
				id: ID,
			},
		]);
	});

	it("is told by the store's own alarm, with nothing else to wake it", async () => {
		const ada = newPerson();
		const mac = macOn(ada, await ada.add("mac", "Study Mac"));
		await mac.call("POST", "/waiting", { id: ID });

		await expect.poll(said).toEqual([["waiting", ID]]);
	});

	it("takes an id and nothing beside it: a word about what it is goes no further", async () => {
		const { ada, mac } = await withMac();
		await mac.call("POST", "/waiting", { id: ID, title: "Deploy the very-secret thing?" });
		await ada.alarm();

		expect(JSON.stringify(PHONE.calls)).not.toContain("very-secret");
		expect(JSON.stringify(await ada.everything())).not.toContain("very-secret");
	});

	it("that was settled before the phone was told is never told", async () => {
		const { ada, needs, settles } = await withMac();
		await needs();
		const response = await settles();

		expect([response.status, await response.text()]).toEqual([204, ""]);
		await ada.alarm();
		expect(PHONE.calls).toEqual([]);
		expect(await ada.everything()).toContainEqual({ table: "waiting", rows: [] });
	});

	it("that is settled is told so once, and one nobody knows is settled already", async () => {
		const { ada, needs, settles } = await withMac();
		await needs();
		await ada.alarm();
		await settles();
		await settles();
		await ada.alarm();
		expect((await settles()).status).toBe(204);
		expect((await settles(idOf(8))).status).toBe(204);
		await ada.alarm();

		expect(said()).toEqual([
			["waiting", ID],
			["settled", ID],
		]);
		expect(await ada.everything()).toContainEqual({ table: "waiting", rows: [] });
	});

	it("that is settled while the phone is being told is told so after, though the first failed", async () => {
		const { ada, needs, settles } = await withMac();
		const { promise, resolve } = Promise.withResolvers<void>();
		PHONE.until = promise;
		PHONE.down = true;
		await needs();
		const telling = ada.alarm();
		await expect.poll(said).toEqual([["waiting", ID]]);
		await settles();
		resolve();
		await telling;
		PHONE.down = false;
		await ada.alarm();

		expect(said()).toEqual([
			["waiting", ID],
			["settled", ID],
		]);
	});

	it("that needs them again while the phone is being told it was settled is told again after", async () => {
		const { ada, needs, settles } = await withMac();
		await needs();
		await ada.alarm();
		await settles();
		const { promise, resolve } = Promise.withResolvers<void>();
		PHONE.until = promise;
		const settling = ada.alarm();
		await expect.poll(() => PHONE.calls.length).toBe(2);
		await needs();
		resolve();
		await settling;
		await ada.alarm();

		expect(said()).toEqual([
			["waiting", ID],
			["settled", ID],
			["waiting", ID],
		]);
	});

	it("is tried again for an hour when the phone can't be told, then dropped with one error", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const { ada, needs } = await withMac();
		PHONE.down = true;
		await needs();

		// The waits grow, and what is left of the hour is the last: 781 seconds have gone by then.
		for (const [tried, seconds] of [0, 1, 5, 25, 125, 625, 3600 - 781].entries()) {
			moveOn(ada.store, seconds * 1000);
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await ada.alarm();
			expect(said()).toHaveLength(tried + 1);
		}

		for (let n = 0; n < 5; n += 1) {
			moveOn(ada.store, 60 * MINUTE);
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await ada.alarm();
		}

		const lines = errors.mock.calls.map((line) => JSON.stringify(line));
		errors.mockRestore();

		expect(said()).toHaveLength(7);
		expect(lines.filter((line) => line.includes("connect.phone_untold"))).toHaveLength(1);
		expect(lines.join("\n")).not.toMatch(/Study|0{20}/);
		expect(await ada.everything()).toContainEqual({ table: "waiting", rows: [] });

		// Said again later, it is a new thing.
		PHONE.down = false;
		await needs();
		await ada.alarm();
		expect(said()).toHaveLength(8);
	});

	it("goes with its Mac: everything the phone was told of is settled when the Mac is removed", async () => {
		const { ada, device, needs } = await withMac();
		const other = macOn(ada, await ada.add("mac", "Work Mac"));
		await needs(idOf(1));
		await needs(idOf(2));
		await other.call("POST", "/waiting", { id: idOf(1) });
		await ada.alarm();
		await needs(idOf(3));
		PHONE.calls = [];
		await ada.remove({ device: device.id });
		await ada.alarm();

		expect(said()).toHaveLength(2);
		expect(said()).toContainEqual(["settled", idOf(1)]);
		expect(said()).toContainEqual(["settled", idOf(2)]);
		expect((await ada.everything()).find(({ table }) => table === "waiting")?.rows).toHaveLength(1);
	});

	it("is told to the phones in Connect by their sign-ins, and to none that was removed", async () => {
		const { ada, device, needs } = await withMac();

		const [kept, removed] = await Promise.all([
			newDevice("phone", "Phone"),
			newDevice("phone", "Old phone"),
		]);

		await ada.register(kept, "s1");
		await ada.register(removed, "s2");
		await ada.register(device, "s3");
		await needs();
		await ada.alarm();
		// The Mac hasn't answered yet, so the phone is listed still, as leaving.
		await ada.remove({ device: removed.id });
		await needs(idOf(8));
		await ada.alarm();

		expect(PHONE.calls).toMatchObject([
			{ id: ID, signIns: ["s1", "s2"] },
			{ id: idOf(8), signIns: ["s1"] },
		]);
	});

	it("is told with the sign-in that registered its Mac, so that the phone can count by it", async () => {
		const { ada, device, needs } = await withMac();
		const another = await newDevice("mac", "Somebody's Mac");
		await ada.register(device, "s1");
		await ada.register(another, "s2");
		await needs();
		await ada.alarm();
		await macOn(ada, another).call("POST", "/waiting", { id: idOf(8) });
		await ada.alarm();
		await ada.register(device, "s3");
		await needs(idOf(9));
		await ada.alarm();

		expect(PHONE.calls).toMatchObject([
			{ mac: device.id, by: "s1" },
			{ mac: another.id, by: "s2" },
			{ mac: device.id, by: "s3" },
		]);
	});

	it("that is settled while telling the phone is still being tried is never told of again", async () => {
		const { ada, needs, settles } = await withMac();
		PHONE.down = true;
		await needs();
		await ada.alarm();
		await settles();
		PHONE.down = false;
		moveOn(ada.store, 2 * MINUTE);
		await ada.alarm();
		moveOn(ada.store, 60 * MINUTE);
		await ada.alarm();

		// The first came to nothing as far as we know, and may have reached the phone, so it is settled.
		expect(said()).toEqual([
			["waiting", ID],
			["settled", ID],
		]);
	});

	it("is one of 30 new ones an hour on one Mac, one that was settled and needs them again among them", async () => {
		const { ada, needs, settles } = await withMac();
		const other = macOn(ada, await ada.add("mac", "Work Mac"));

		for (let n = 0; n < 15; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect((await needs(idOf(n))).status).toBe(202);
			// oxlint-disable-next-line no-await-in-loop -- as above
			await ada.alarm();
			// oxlint-disable-next-line no-await-in-loop -- as above
			await settles(idOf(n));
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect((await needs(idOf(n))).status).toBe(202);
		}

		const refused = await needs(idOf(40));

		expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(3500);
		expect(await refusal(refused)).toBe("429 rate.limited");
		expect((await needs(idOf(3))).status).toBe(202);
		expect((await settles(idOf(3))).status).toBe(204);
		expect(await refusal(await needs(idOf(3)))).toBe("429 rate.limited");
		expect((await other.call("POST", "/waiting", { id: ID })).status).toBe(202);
		moveOn(ada.store, 61 * MINUTE);
		expect((await needs(idOf(40))).status).toBe(202);
	});

	it("is its own Mac's: another of the person's can't settle it", async () => {
		const { ada, needs } = await withMac();
		const other = macOn(ada, await ada.add("mac", "Work Mac"));
		await needs();
		await ada.alarm();
		await other.call("DELETE", `/waiting/${ID}`);
		await ada.alarm();

		expect(said()).toEqual([["waiting", ID]]);
	});

	it("is told still when another Mac settles the same id before the phone heard of it", async () => {
		const { ada, device, needs } = await withMac();
		const other = macOn(ada, await ada.add("mac", "Work Mac"));
		await needs();
		await other.call("DELETE", `/waiting/${ID}`);
		await ada.alarm();

		expect(PHONE.calls.map(({ what, mac, id }) => [what, mac, id])).toEqual([
			["waiting", device.id, ID],
		]);
	});

	it("is settled for its own Mac alone, where two Macs use the same id", async () => {
		const { ada, device, needs, settles } = await withMac();
		const work = await ada.add("mac", "Work Mac");
		const other = macOn(ada, work);
		await needs();
		await ada.alarm();
		await other.call("POST", "/waiting", { id: ID });
		await ada.alarm();
		await settles();
		await ada.alarm();

		expect(PHONE.calls.map(({ what, mac, id }) => [what, mac, id])).toEqual([
			["waiting", device.id, ID],
			["waiting", work.id, ID],
			["settled", device.id, ID],
		]);
	});

	it("is one of 50 at most on one Mac, whatever became of telling the phone", async () => {
		const { ada, needs, settles } = await withMac();
		const other = macOn(ada, await ada.add("mac", "Work Mac"));

		for (let n = 0; n < 50; n += 1) {
			if (n === 30) {
				// Past the hour's 30 new ones.
				moveOn(ada.store, 61 * MINUTE);
			}

			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect((await needs(idOf(n))).status).toBe(202);
		}

		const full = await needs(idOf(50));

		expect(full.headers.get("Retry-After")).toBe("60");
		expect(await refusal(full)).toBe("429 rate.limited");
		expect((await needs(idOf(49))).status).toBe(202);
		expect((await other.call("POST", "/waiting", { id: idOf(50) })).status).toBe(202);
		await settles(idOf(0));
		expect((await needs(idOf(50))).status).toBe(202);
	});

	it("is let go a week after the phone was told, should its Mac never settle it", async () => {
		const { ada, needs } = await withMac();
		await needs();
		await ada.alarm();
		moveOn(ada.store, 7 * 24 * 60 * MINUTE);
		await ada.alarm();

		expect(said()).toEqual([["waiting", ID]]);
		expect(await ada.everything()).toContainEqual({ table: "waiting", rows: [] });
	});

	it("is named by 32 to 64 hex characters, and nothing else", async () => {
		const { ada, needs, settles } = await withMac();

		for (const id of [
			"7",
			"A".repeat(32),
			"a".repeat(65),
			"Deploy the website now, please?!",
			"",
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await refusal(await needs(id)), id).toBe("400 request.invalid");
		}

		expect((await settles("a".repeat(65))).status).toBeGreaterThanOrEqual(400);
		expect((await needs("a".repeat(64))).status).toBe(202);
		await ada.alarm();
		expect(said()).toEqual([["waiting", "a".repeat(64)]]);
	});

	it("is answered as taken where the server can reach no phone, and nothing is kept", async () => {
		const { ada, needs, settles } = await withMac();
		PHONE.deployed = false;
		await evictDurableObject(ada.stub());

		expect((await needs()).status).toBe(202);
		expect((await settles()).status).toBe(204);
		expect(await ada.everything()).toContainEqual({ table: "waiting", rows: [] });
	});
});
