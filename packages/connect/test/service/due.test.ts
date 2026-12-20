import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DUE } from "../../src/store/due.ts";
import { newDevice } from "../devices/device.ts";
import type { Device } from "../devices/device.ts";
import { madeId } from "../devices/between.ts";
import { moveOn, timeOf } from "./clock.ts";
import { PHONE, resetPhone } from "./phone.ts";
import { macOn, newPerson, stranger } from "./service.ts";
import type { Person } from "./service.ts";
import { CLOUD, resetCloud } from "./tunnels.ts";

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
		const left = macOn(ada, await ada.add("mac", "Laptop"));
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

		const line = await left.connect();
		await line.take();
		const ask = madeId();
		const { orders } = await ada.remove({ ask, device: gone.id });
		const asked = { order: orders[0]?.id ?? "", ask, device: gone.id };
		const seen = await left.seen(1);
		const signature = await left.removed(asked, [], seen);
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

describe("an alarm that fails", () => {
	it("is set again, for a minute on", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		await ada.openWindow(mac);
		await runInDurableObject(ada.stub(), (_store, { storage }) => {
			storage.sql.exec("ALTER TABLE windows RENAME TO windows_gone");
		});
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
