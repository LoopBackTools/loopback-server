import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { Effect, Predicate } from "effect";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Tunnel } from "../../src/contract/index.ts";
import { TunnelsOvertaken } from "../../src/store/index.ts";
import { remove } from "../../src/store/removals.ts";
import { replaceTunnelKey, startTunnel } from "../../src/store/tunnels.ts";
import { madeId } from "../devices/between.ts";
import { moveOn } from "./clock.ts";
import { macOn, newPerson, refusal, until } from "./service.ts";
import type { Person } from "./service.ts";
import { inside } from "./steps.ts";
import { CLOUD, keyOf, resetCloud, tunnels as standIn } from "./tunnels.ts";

type Mac = ReturnType<typeof macOn>;

const DAY = 86_400_000;

beforeEach(resetCloud);

/** Ada, with a Mac. */
const withMac = async () => {
	const ada = newPerson();
	const device = await ada.add("mac", "Study Mac");

	return { ada, device, mac: macOn(ada, device) };
};

const tunnelOf = async (mac: Mac): Promise<Tunnel> => (await mac.call("GET", "/tunnel")).json();

/** Waits until a Mac's tunnel is as `as` says. */
const comes = async (mac: Mac, as: Partial<Tunnel>) => {
	await expect.poll(async () => tunnelOf(mac)).toMatchObject(as);

	return tunnelOf(mac);
};

/** The name in a tunnel's address. */
const nameIn = ({ address }: Tunnel) =>
	/^https:\/\/([0-9a-f]{32})\.mac\.test$/.exec(address ?? "")?.[1] ?? "";

/** Ada's Mac, with its tunnel up. */
const withTunnel = async () => {
	const { ada, device, mac } = await withMac();

	expect((await mac.call("POST", "/tunnel")).status).toBe(202);

	const tunnel = await comes(mac, { status: "ready" });

	return { ada, device, mac, tunnel, name: nameIn(tunnel) };
};

/** Says where this Mac is reached now, on a connection of its own. */
const says = async (mac: Mac, address: string) => {
	const line = await mac.connect();
	await line.take();
	line.say({ type: "state", doing: "awake", version: "1", address, seen: await mac.seen(1) });
	await until(async () => {
		await line.take();

		return true;
	});
	line.socket.close();
};

const callsOf = (name: string) => CLOUD.calls.filter((call) => call.endsWith(name));

/** The names of a person's tunnels, whatever other tests' stores are still doing. */
const namesOf = async (person: Person) =>
	(await person.everything())
		.filter(({ table }) => table === "tunnels")
		.flatMap(({ rows }) => rows.flatMap(({ name }) => (Predicate.isString(name) ? [name] : [])));

/** How often each of a person's tunnels was tried in vain, as their store has written it down. */
const triesOf = async (person: Person) =>
	(await person.everything())
		.filter(({ table }) => table === "tunnels")
		.flatMap(({ rows }) => rows.map(({ tries }) => tries));

const alarmIn = async (person: Person) =>
	runInDurableObject(person.stub(), async (_store, { storage }) => storage.getAlarm());

describe("a tunnel of ours", () => {
	it("is asked for with a 202, is `making`, and then `ready` with its address and key", async () => {
		const { mac } = await withMac();
		const { promise, resolve } = Promise.withResolvers<void>();
		CLOUD.until = promise;
		const response = await mac.call("POST", "/tunnel");

		expect([response.status, await response.text()]).toEqual([202, ""]);
		expect(await tunnelOf(mac)).toEqual({ status: "making" });
		resolve();

		const tunnel = await comes(mac, { status: "ready" });

		expect(nameIn(tunnel)).toMatch(/^[0-9a-f]{32}$/);
		expect(tunnel).toEqual({
			status: "ready",
			address: `https://${nameIn(tunnel)}.mac.test`,
			key: keyOf(nameIn(tunnel)),
		});
	});

	it("tells the Mac when it is ready, at once or when it next connects", async () => {
		const { mac } = await withMac();
		const line = await mac.connect();
		await line.take();
		await mac.call("POST", "/tunnel");

		expect(await line.take()).toEqual({ type: "tunnel" });
		line.socket.close();

		const again = await mac.connect();
		await again.take();
		expect(await again.take()).toEqual({ type: "tunnel" });
		again.socket.close();
		await tunnelOf(mac);

		// It has asked, so there is nothing to tell it.
		const third = await mac.connect();
		await third.take();
		third.socket.send("ping");
		expect(await third.next()).toBe("pong");
	});

	it("never has its key written down", async () => {
		const { ada, mac } = await withTunnel();
		await mac.call("POST", "/tunnel/replace");

		expect(JSON.stringify(await ada.everything())).not.toContain("very-secret");
	});

	it("is `full` when there is no room, and is made once there is", async () => {
		const { ada, mac } = await withMac();
		CLOUD.full = true;
		await mac.call("POST", "/tunnel");
		await comes(mac, { status: "full" });
		CLOUD.full = false;
		moveOn(ada.store, 2000);
		await ada.alarm();

		expect(await tunnelOf(mac)).toMatchObject({ status: "ready" });
	});

	it("that can't be made is tried after 1, 5 and 25 seconds, then up to an hour apart, and is `failed`", async () => {
		const { ada, mac } = await withMac();
		CLOUD.down = true;
		await mac.call("POST", "/tunnel");
		const [name = ""] = await namesOf(ada);
		// The next try counts from when this one's end was written down, and not from its call.
		await expect.poll(async () => triesOf(ada)).toEqual([1]);

		for (const [seconds, status] of [
			[1, "making"],
			[5, "making"],
			[25, "failed"],
			[125, "failed"],
			[625, "failed"],
			[3125, "failed"],
			[3600, "failed"],
			[3600, "failed"],
		] as const) {
			const before = callsOf(name).length;
			moveOn(ada.store, seconds * 1000 - 900);
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await ada.alarm();
			expect(callsOf(name), `${seconds} seconds, too soon`).toHaveLength(before);
			moveOn(ada.store, 900);
			// oxlint-disable-next-line no-await-in-loop -- as above
			await ada.alarm();
			expect(callsOf(name), `${seconds} seconds`).toHaveLength(before + 1);
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await tunnelOf(mac)).toEqual({ status });
		}

		CLOUD.down = false;
		await mac.call("POST", "/tunnel");
		await ada.alarm();
		expect(await tunnelOf(mac)).toMatchObject({ status: "ready" });
	});

	it("is one Mac's: another's is refused, until the first has left", async () => {
		const { ada, mac } = await withTunnel();
		const second = macOn(ada, await ada.add("mac", "Work Mac"));

		expect(await refusal(await second.call("POST", "/tunnel"))).toBe("409 tunnel.one_mac");
		expect(await refusal(await second.call("GET", "/tunnel"))).toBe("404 tunnel.not_found");
		expect(await refusal(await second.call("POST", "/tunnel/move"))).toBe("404 tunnel.not_found");
		expect(await refusal(await second.call("POST", "/tunnel/replace"))).toBe(
			"404 tunnel.not_found",
		);
		expect((await second.call("DELETE", "/tunnel")).status).toBe(204);
		expect(await tunnelOf(mac)).toMatchObject({ status: "ready" });

		expect((await mac.call("DELETE", "/tunnel")).status).toBe(204);
		expect((await second.call("POST", "/tunnel")).status).toBe(202);
		await comes(second, { status: "ready" });
	});

	it("gets a new name each time, at most 5 an hour", async () => {
		const { ada, mac } = await withMac();
		const names = new Set<string>();

		for (let n = 0; n < 5; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect((await mac.call("POST", "/tunnel")).status).toBe(202);
			// oxlint-disable-next-line no-await-in-loop -- as above
			names.add(nameIn(await comes(mac, { status: "ready" })));
			// oxlint-disable-next-line no-await-in-loop -- as above
			await mac.call("DELETE", "/tunnel");
		}

		expect(names.size).toBe(5);

		const sixth = await mac.call("POST", "/tunnel");

		expect(Number(sixth.headers.get("Retry-After"))).toBeGreaterThan(3500);
		expect(await refusal(sixth)).toBe("429 rate.limited");
		moveOn(ada.store, 3_600_000);
		expect((await mac.call("POST", "/tunnel")).status).toBe(202);
	});

	it("gets another key when the Mac asks, and keeps its address", async () => {
		const { mac, tunnel } = await withTunnel();
		const replaced: Tunnel = await (await mac.call("POST", "/tunnel/replace")).json();

		expect(replaced).toEqual({ ...tunnel, key: keyOf(nameIn(tunnel)) });
		expect(replaced.key).not.toBe(tunnel.key);
		expect(await tunnelOf(mac)).toEqual(replaced);
	});

	it("keeps the key it was given last, though an earlier change comes to the tunnels after it", async () => {
		const { mac, name } = await withTunnel();
		const made = CLOUD.turns.get(name) ?? 0;
		await mac.call("POST", "/tunnel/replace");
		const first = CLOUD.turns.get(name) ?? 0;
		const last: Tunnel = await (await mac.call("POST", "/tunnel/replace")).json();

		expect(first).toBeGreaterThan(made);
		expect(CLOUD.turns.get(name)).toBeGreaterThan(first);
		expect(
			await Effect.runPromise(Effect.flip(standIn.replaceKey({ name, turn: first }))),
		).toBeInstanceOf(TunnelsOvertaken);
		expect(await tunnelOf(mac)).toEqual(last);
	});

	it("has no key to change until it is ready, and says so", async () => {
		const { mac } = await withMac();
		CLOUD.full = true;
		await mac.call("POST", "/tunnel");
		await comes(mac, { status: "full" });
		const refused = await mac.call("POST", "/tunnel/replace");
		expect(refused.headers.get("Retry-After")).toBe("60");
		expect(await refusal(refused)).toBe("503 retry_later");
		expect(CLOUD.calls.filter((call) => call.startsWith("replaceKey "))).toEqual([]);
	});

	it("changes its key once at a time: a Mac that asks twice at once gets the same one", async () => {
		const { mac, name } = await withTunnel();
		const { promise, resolve } = Promise.withResolvers<void>();
		CLOUD.until = promise;
		const first = mac.call("POST", "/tunnel/replace");
		await expect.poll(() => callsOf(name)).toContain(`replaceKey ${name}`);
		const second = mac.call("POST", "/tunnel/replace");
		// Long enough for the second to have reached the tunnels, if it were going to.
		await scheduler.wait(200);
		resolve();

		const [one, two]: ReadonlyArray<Tunnel> = await Promise.all(
			[first, second].map(async (asked) => (await asked).json()),
		);

		expect(one).toMatchObject({ status: "ready", key: keyOf(name) });
		expect(two).toEqual(one);
		expect(callsOf(name).filter((call) => call.startsWith("replaceKey "))).toHaveLength(1);
	});

	it("changes its key 10 times an hour at most, and a change that came to nothing isn't counted", async () => {
		const { ada, mac, name } = await withTunnel();
		const replace = async () => mac.call("POST", "/tunnel/replace");
		CLOUD.down = true;

		for (let n = 0; n < 12; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await refusal(await replace())).toBe("503 retry_later");
		}

		CLOUD.down = false;
		CLOUD.calls = [];

		for (let n = 0; n < 10; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect((await replace()).status).toBe(200);
		}

		const refused = await replace();

		expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(3500);
		expect(await refusal(refused)).toBe("429 rate.limited");
		expect(callsOf(name)).toHaveLength(10);
		expect(await tunnelOf(mac)).toMatchObject({ status: "ready", key: keyOf(name) });
		moveOn(ada.store, 3_601_000);
		expect((await replace()).status).toBe(200);
	});

	it("changes its key 20 times an hour at most, whichever of the person's Macs has it", async () => {
		const ada = newPerson();

		/** A Mac that has the tunnel now, and has changed its key `times` times. */
		const after = async (times: number) => {
			const device = await ada.add("mac", "A Mac");
			const mac = macOn(ada, device);
			expect((await mac.call("POST", "/tunnel")).status).toBe(202);
			await comes(mac, { status: "ready" });

			for (let n = 0; n < times; n += 1) {
				// oxlint-disable-next-line no-await-in-loop -- one after another
				expect((await mac.call("POST", "/tunnel/replace")).status).toBe(200);
			}

			return { device, mac };
		};

		// Neither giving the tunnel up nor being removed brings any back.
		const { mac: first } = await after(10);
		expect((await first.call("DELETE", "/tunnel")).status).toBe(204);
		const { device } = await after(9);
		await ada.remove({ device: device.id });
		const { mac } = await after(1);

		const refused = await mac.call("POST", "/tunnel/replace");

		expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(3400);
		expect(await refusal(refused)).toBe("429 rate.limited");
		moveOn(ada.store, 3_601_000);
		expect((await mac.call("POST", "/tunnel/replace")).status).toBe(200);
	});

	it("has a change of its key tried 30 times an hour at most, though none comes to anything", async () => {
		const { ada, mac, name } = await withTunnel();
		const replace = async () => mac.call("POST", "/tunnel/replace");
		CLOUD.calls = [];
		CLOUD.down = true;

		for (let n = 0; n < 30; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await refusal(await replace())).toBe("503 retry_later");
		}

		const refused = await replace();

		expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(3500);
		expect(await refusal(refused)).toBe("429 rate.limited");
		expect(callsOf(name)).toHaveLength(30);
		CLOUD.down = false;
		moveOn(ada.store, 3_601_000);
		expect((await replace()).status).toBe(200);
	});

	it("isn't made for a Mac that was removed as it asked", async () => {
		const { ada, device } = await withMac();

		const tunnels = await inside(ada, async ({ take, rows }) => {
			await take(
				remove(
					{ signIn: "another", expiresAt: Infinity },
					{ ask: madeId(), device: device.id },
					"everything",
				),
			);
			await take(startTunnel(device.id));

			return rows()["tunnels"];
		});

		expect(tunnels).toBeUndefined();
	});

	it("leaves nothing of a try to change its key by a Mac that was removed as it asked", async () => {
		const { ada, device } = await withTunnel();

		const changes = await inside(ada, async ({ take, rows }) => {
			await Promise.all([
				take(replaceTunnelKey(device.id)),
				take(
					remove(
						{ signIn: "another", expiresAt: Infinity },
						{ ask: madeId(), device: device.id },
						"everything",
					),
				),
			]);

			return rows()["key_changes"];
		});

		expect(changes).toBeUndefined();
	});

	it("isn't made while 5 of the person's are still going, and letting one go is never refused", async () => {
		const { ada, mac } = await withMac();
		CLOUD.down = true;

		for (let n = 0; n < 5; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect((await mac.call("POST", "/tunnel")).status).toBe(202);
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect((await mac.call("DELETE", "/tunnel")).status).toBe(204);
		}

		// Past the hour in which 5 may be made, so it is only that they are still here.
		moveOn(ada.store, 3_601_000);
		expect(await refusal(await mac.call("POST", "/tunnel"))).toBe("429 rate.limited");
		expect((await mac.call("DELETE", "/tunnel")).status).toBe(204);
		CLOUD.down = false;
		moveOn(ada.store, 3_601_000);
		await ada.alarm();
		expect((await mac.call("POST", "/tunnel")).status).toBe(202);
	});

	it("is there still when its key can't be had just now", async () => {
		const { mac } = await withTunnel();
		CLOUD.down = true;
		const response = await mac.call("GET", "/tunnel");

		expect(response.headers.get("Retry-After")).toBe("60");
		expect(await refusal(response)).toBe("503 retry_later");
		CLOUD.down = false;
		expect(await tunnelOf(mac)).toMatchObject({ status: "ready" });
	});

	it("isn't to be had where the server has none, and the other two ways work", async () => {
		CLOUD.deployed = false;
		const { ada, device, mac } = await withMac();

		for (const [method, path] of [
			["POST", "/tunnel"],
			["GET", "/tunnel"],
			["POST", "/tunnel/replace"],
			["POST", "/tunnel/move"],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await refusal(await mac.call(method, path))).toBe("409 tunnel.unavailable");
		}

		for (const way of ["your-account", "your-address"] as const) {
			const address = `https://${way}.example.com`;
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect((await mac.call("PUT", "/address", { way, address })).status).toBe(204);
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect((await ada.devices()).devices.find(({ id }) => id === device.id)?.mac).toMatchObject({
				way,
				address,
			});
		}
	});
});

describe("a Mac's own address", () => {
	it("takes our tunnel's place, and the tunnel goes", async () => {
		const { mac, name } = await withTunnel();
		const address = { way: "your-address", address: "https://mac.example.com:8443" };

		expect((await mac.call("PUT", "/address", address)).status).toBe(204);
		await expect.poll(() => CLOUD.made.has(name)).toBe(false);
		expect(await refusal(await mac.call("GET", "/tunnel"))).toBe("404 tunnel.not_found");
	});

	it("is an `https://` host and nothing after it", async () => {
		const { mac } = await withMac();

		for (const address of [
			"http://mac.example.com",
			"https://mac.example.com/door",
			"https://Mac.example.com",
			"https://me@mac.example.com",
			"javascript:alert(1)",
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const response = await mac.call("PUT", "/address", { way: "your-address", address });

			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await refusal(response)).toBe("400 request.invalid");
		}
	});
});

describe("moving a Mac to a new address", () => {
	it("makes the new one first, and lets the old go only once the Mac is reached at the new", async () => {
		const { ada, mac, tunnel, name } = await withTunnel();

		expect((await mac.call("POST", "/tunnel/move")).status).toBe(202);
		await expect.poll(async () => nameIn(await tunnelOf(mac))).not.toBe(name);

		const moved = await tunnelOf(mac);

		expect(moved).toEqual({
			status: "ready",
			address: `https://${nameIn(moved)}.mac.test`,
			key: keyOf(nameIn(moved)),
		});
		// Naming the old address, as it does while it changes over, lets go of nothing.
		await says(mac, tunnel.address ?? "");
		await ada.alarm();
		expect(CLOUD.made.has(name)).toBe(true);

		await says(mac, moved.address ?? "");
		await expect.poll(() => CLOUD.made.has(name)).toBe(false);
		expect(await tunnelOf(mac)).toEqual(moved);
	});

	it("stays where it is when there is no room, and says so", async () => {
		const { mac, tunnel, name } = await withTunnel();
		CLOUD.full = true;
		await mac.call("POST", "/tunnel/move");
		await comes(mac, { move: "full" });

		expect(await tunnelOf(mac)).toEqual({ ...tunnel, move: "full" });
		expect(CLOUD.made.has(name)).toBe(true);
	});

	it("asked again while one is under way, is the same move", async () => {
		const { mac } = await withTunnel();
		CLOUD.full = true;
		await mac.call("POST", "/tunnel/move");
		await comes(mac, { move: "full" });
		CLOUD.full = false;
		await mac.call("POST", "/tunnel/move");
		await expect.poll(async () => (await tunnelOf(mac)).move).toBeUndefined();
		await mac.call("POST", "/tunnel/move");

		const names = new Set(
			CLOUD.calls.filter((call) => call.startsWith("make ")).map((call) => call.slice(5)),
		);

		expect(names.size).toBe(2);
	});

	it("keeps its old tunnel where it comes back after 30 days and says the new address too early", async () => {
		const { ada, mac, name } = await withTunnel();
		await mac.call("POST", "/tunnel/move");
		await expect.poll(async () => nameIn(await tunnelOf(mac))).not.toBe(name);
		const moved = await tunnelOf(mac);
		moveOn(ada.store, 31 * DAY);
		await ada.alarm();
		await ada.alarm();
		expect([CLOUD.made.get(name)?.up, CLOUD.made.get(nameIn(moved))?.up]).toEqual([false, false]);

		// Both are to come back, and neither has yet.
		CLOUD.down = true;
		await says(mac, moved.address ?? "");
		await ada.alarm();
		expect(callsOf(name)).not.toContain(`remove ${name}`);

		CLOUD.down = false;
		moveOn(ada.store, 10_000);
		await ada.alarm();
		expect(await tunnelOf(mac)).toMatchObject({ status: "ready", address: moved.address });
		expect(CLOUD.made.get(name)?.up).toBe(true);

		await says(mac, moved.address ?? "");
		await ada.alarm();
		expect(CLOUD.removed.has(name)).toBe(true);
	});
});

describe("a tunnel nobody uses", () => {
	it("rests after 30 days, and comes back at the same address with the Mac", async () => {
		const { ada, mac, tunnel, name } = await withTunnel();
		moveOn(ada.store, 29 * DAY);
		await ada.alarm();
		expect(CLOUD.made.get(name)?.up).toBe(true);
		moveOn(ada.store, 2 * DAY);
		await ada.alarm();
		await ada.alarm();
		expect(CLOUD.made.get(name)?.up).toBe(false);

		const line = await mac.connect();
		await line.take();
		await ada.alarm();
		expect(CLOUD.made.get(name)?.up).toBe(true);
		expect((await tunnelOf(mac)).address).toBe(tunnel.address);
	});

	it("doesn't rest while its Mac is connected, though the Mac has only pinged", async () => {
		const { ada, mac, name } = await withTunnel();
		const line = await mac.connect();
		await line.take();
		moveOn(ada.store, 20 * DAY);
		line.say({ type: "state", doing: "awake", version: "1", seen: await mac.seen(1) });
		await line.take();
		moveOn(ada.store, 20 * DAY);
		await ada.alarm();

		expect(CLOUD.made.get(name)?.up).toBe(true);
	});
});

describe("what is wanted of a tunnel", () => {
	it.each(["unavailable", "a key"])(
		"decides what is asked: after the Mac is removed, %s to a late `make` is followed by `remove` alone",
		async (late) => {
			const { ada, device, mac } = await withMac();
			const { promise, resolve } = Promise.withResolvers<void>();
			CLOUD.until = promise;
			await mac.call("POST", "/tunnel");
			const [name = ""] = await namesOf(ada);
			await expect.poll(() => callsOf(name).length).toBe(1);
			await ada.remove({ ask: madeId(), device: device.id });
			CLOUD.down = late === "unavailable";
			resolve();
			await expect.poll(() => callsOf(name).length).toBeGreaterThan(1);
			CLOUD.down = false;
			moveOn(ada.store, 5000);
			await ada.alarm();
			await expect.poll(() => CLOUD.removed.has(name)).toBe(true);

			expect(callsOf(name).filter((call) => call.startsWith("make "))).toHaveLength(1);
			expect(CLOUD.made.has(name)).toBe(false);
			expect((await ada.everything()).find(({ table }) => table === "tunnels")?.rows).toEqual([]);
		},
	);

	it("comes back by itself once its Mac asked for another key, though that was refused", async () => {
		const { ada, mac, name } = await withTunnel();
		moveOn(ada.store, 31 * DAY);
		await ada.alarm();
		expect(callsOf(name).at(-1)).toBe(`rest ${name}`);

		expect(await refusal(await mac.call("POST", "/tunnel/replace"))).toBe("503 retry_later");
		await ada.alarm();
		expect(callsOf(name).at(-1)).toBe(`make ${name}`);
	});

	it("isn't changed by a `rest` that can't be done, until the Mac comes back", async () => {
		const { ada, mac, name } = await withTunnel();
		moveOn(ada.store, 31 * DAY);
		CLOUD.down = true;
		CLOUD.calls = [];
		await ada.alarm();
		await ada.alarm();
		moveOn(ada.store, 10_000);
		await ada.alarm();

		expect(new Set(callsOf(name))).toEqual(new Set([`rest ${name}`]));
		CLOUD.down = false;
		await mac.connect();
		await ada.alarm();
		expect(callsOf(name).at(-1)).toBe(`make ${name}`);
		expect(await tunnelOf(mac)).toMatchObject({ status: "ready" });
	});

	it("is forgotten only when it is gone, however long that takes, with one error after a day", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const { ada, mac, name } = await withTunnel();
		CLOUD.down = true;
		await mac.call("DELETE", "/tunnel");
		await expect.poll(() => callsOf(name)).toContain(`remove ${name}`);

		for (let hours = 0; hours < 40; hours += 1) {
			moveOn(ada.store, 3_601_000);
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await ada.alarm();
		}

		const lines = errors.mock.calls.map((line) => JSON.stringify(line));
		errors.mockRestore();

		expect(lines.filter((line) => line.includes("connect.tunnel_stuck"))).toHaveLength(1);
		expect(lines.join("\n")).not.toContain(name);
		CLOUD.down = false;
		moveOn(ada.store, 3_601_000);
		await ada.alarm();
		expect(CLOUD.removed.has(name)).toBe(true);
	});

	it("is tried no more than once an hour while the server has no tunnels, with one error, and then done", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const { ada, mac, name } = await withTunnel();
		CLOUD.deployed = false;
		await evictDurableObject(ada.stub());
		expect((await mac.call("DELETE", "/tunnel")).status).toBe(204);

		for (let hours = 0; hours < 40; hours += 1) {
			moveOn(ada.store, 3_601_000);
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await ada.alarm();
		}

		const lines = errors.mock.calls.map((line) => JSON.stringify(line));
		errors.mockRestore();

		expect(lines.filter((line) => line.includes("connect.tunnel_stuck"))).toHaveLength(1);
		expect(await alarmIn(ada)).toBeGreaterThan(Date.now() + 3_000_000);
		expect(CLOUD.made.has(name)).toBe(true);
		CLOUD.deployed = true;
		await evictDurableObject(ada.stub());
		moveOn(ada.store, 3_601_000);
		await ada.alarm();
		expect(CLOUD.removed.has(name)).toBe(true);
	});

	it("is carried on with by a store that stopped halfway", async () => {
		const { ada, mac } = await withMac();
		const { promise, resolve } = Promise.withResolvers<void>();
		CLOUD.until = promise;
		await mac.call("POST", "/tunnel");
		const [name = ""] = await namesOf(ada);
		await expect.poll(() => callsOf(name).length).toBe(1);
		await runInDurableObject(ada.stub(), (_store, ctx) => {
			ctx.abort("The test stopped it.");
		}).catch(() => undefined);
		CLOUD.until = Promise.resolve();
		resolve();

		// Nothing but the Mac's asking wakes it here: the alarm it had is the platform's to run again.
		await comes(mac, { status: "ready" });
	});

	it("never stops a window from closing: a call that dies is tried again", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const { ada, device, mac } = await withMac();
		CLOUD.broken = true;
		await mac.call("POST", "/tunnel");
		const [name = ""] = await namesOf(ada);
		await expect.poll(() => callsOf(name).length).toBe(1);
		await ada.openWindow(device);
		moveOn(ada.store, 301_000);
		await ada.alarm();
		expect((await ada.devices()).windows).toEqual([]);
		CLOUD.broken = false;
		await mac.call("POST", "/tunnel");
		await ada.alarm();
		expect(await tunnelOf(mac)).toMatchObject({ status: "ready" });
		expect(JSON.stringify(errors.mock.calls)).toContain("connect.tunnel_died");
		errors.mockRestore();
	});

	it("leaves no alarm once there is nothing to do", async () => {
		const { ada, mac, name } = await withTunnel();

		expect(await alarmIn(ada)).toBeGreaterThan(Date.now() + 29 * DAY);
		await mac.call("DELETE", "/tunnel");
		await expect.poll(() => CLOUD.removed.has(name)).toBe(true);
		await evictDurableObject(ada.stub());
		await expect.poll(async () => alarmIn(ada)).toBeNull();
	});
});

/** Logged errors that a tunnel knew of something its store doesn't, until the test ends. */
const logged = () => {
	const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

	return {
		lines: () =>
			errors.mock.calls
				.map((each) => JSON.stringify(each))
				.filter((each) => each.includes("connect.tunnel_overtaken")),
		end: () => {
			errors.mockRestore();
		},
	};
};

describe("a store that was put back to an earlier time", () => {
	it("has its tunnel again, by a new turn, where that was asked for something since", async () => {
		const log = logged();
		const { ada, mac, name, tunnel } = await withTunnel();
		const turn = CLOUD.turns.get(name) ?? 0;
		expect(turn).toBeGreaterThan(Date.now() - 60_000);
		CLOUD.turns.set(name, turn + 1);

		expect(await refusal(await mac.call("GET", "/tunnel"))).toBe("503 retry_later");
		expect(log.lines()).toHaveLength(1);
		expect(log.lines()[0]).not.toContain(name);
		expect(await tunnelOf(mac)).toEqual(tunnel);
		expect(CLOUD.turns.get(name)).toBeGreaterThan(turn);

		// And so where the store itself asks, as it rests.
		CLOUD.turns.set(name, (CLOUD.turns.get(name) ?? 0) + 32 * DAY);
		moveOn(ada.store, 31 * DAY);
		await ada.alarm();
		expect(log.lines()).toHaveLength(2);
		expect(CLOUD.made.get(name)?.up).toBe(true);

		// The tunnel's turn is of a time still to come, so it's caught up with once that has passed.
		moveOn(ada.store, 2 * DAY);
		await ada.alarm();
		expect(log.lines()).toHaveLength(3);
		moveOn(ada.store, DAY);
		await ada.alarm();
		expect(CLOUD.made.get(name)?.up).toBe(false);
		log.end();
	});

	it("gives up a tunnel that was removed since, and its Mac starts another", async () => {
		const log = logged();
		const { ada, mac, name } = await withTunnel();
		const line = await mac.connect();
		await line.take();
		CLOUD.made.delete(name);
		CLOUD.removed.add(name);

		expect(await refusal(await mac.call("GET", "/tunnel"))).toBe("503 retry_later");
		expect(await line.take()).toEqual({ type: "tunnel" });
		expect(await refusal(await mac.call("GET", "/tunnel"))).toBe("404 tunnel.not_found");
		expect(log.lines()).toHaveLength(1);
		await expect.poll(async () => namesOf(ada)).toEqual([]);

		expect((await mac.call("POST", "/tunnel")).status).toBe(202);
		expect(nameIn(await comes(mac, { status: "ready" }))).not.toBe(name);
		log.end();
	});

	it("keeps the tunnel its Mac has, where the one it was moving to was removed since", async () => {
		const log = logged();
		const { ada, mac, tunnel, name } = await withTunnel();
		const hangs = Promise.withResolvers<void>();
		CLOUD.hung.set("make", hangs.promise);
		expect((await mac.call("POST", "/tunnel/move")).status).toBe(202);
		await expect.poll(async () => namesOf(ada)).toHaveLength(2);
		const next = (await namesOf(ada)).find((each) => each !== name) ?? "";
		CLOUD.removed.add(next);
		hangs.resolve();

		await expect.poll(async () => namesOf(ada)).toEqual([name]);
		expect(await tunnelOf(mac)).toEqual(tunnel);
		expect(log.lines()).toHaveLength(1);
		log.end();
	});

	it("leaves its Mac the tunnel it has, where that was still being made when the store was put back to", async () => {
		const log = logged();
		const { ada, mac, name } = await withTunnel();
		expect((await mac.call("POST", "/tunnel/move")).status).toBe(202);
		await expect.poll(async () => nameIn(await tunnelOf(mac))).not.toBe(name);
		const has = await tunnelOf(mac);

		// The Mac is there by now, and the old one is gone. The store is put back to before it knew of either.
		CLOUD.made.delete(name);
		CLOUD.removed.add(name);
		await runInDurableObject(ada.stub(), (_store, { storage }) => {
			storage.sql.exec(
				"UPDATE tunnels SET status = 'making', address = NULL, due_at = ? WHERE part = 'next'",
				Date.now() + DAY,
			);
		});

		expect(await refusal(await mac.call("GET", "/tunnel"))).toBe("503 retry_later");
		expect(await comes(mac, { status: "ready" })).toEqual({
			status: has.status,
			address: has.address,
			key: has.key,
		});
		await expect.poll(async () => namesOf(ada)).toEqual([nameIn(has)]);
		expect(log.lines()).toHaveLength(1);
		log.end();
	});

	it("logs nothing where it wants something else by now", async () => {
		const log = logged();
		const { mac, name } = await withTunnel();
		const hangs = Promise.withResolvers<void>();
		CLOUD.hung.set("make", hangs.promise);
		CLOUD.calls = [];
		const asking = mac.call("GET", "/tunnel");
		await expect.poll(() => callsOf(name)).toEqual([`make ${name}`]);
		await mac.call("DELETE", "/tunnel");
		await expect.poll(() => CLOUD.removed.has(name)).toBe(true);
		hangs.resolve();

		expect(await refusal(await asking)).toBe("503 retry_later");
		expect(log.lines()).toEqual([]);
		log.end();
	});
});
