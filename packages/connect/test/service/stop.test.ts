// An account that we stopped: it loses our tunnels and gets no other, and nothing else of it changes.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { Effect, Predicate } from "effect";
import { beforeEach, describe, expect, it } from "vitest";
import type { Removals, Tunnel } from "../../src/contract/index.ts";
import type { Refusal } from "../../src/domain/refusals.ts";
import { liftStop, stopAccount } from "../../src/store/index.ts";
import { change } from "../../src/store/storage.ts";
import { moveTunnel, replaceTunnelKey, startTunnel, stop } from "../../src/store/tunnels.ts";
import { madeId } from "../devices/between.ts";
import { newDevice } from "../devices/device.ts";
import type { Removing } from "../devices/signed.ts";
import { moveOn } from "./clock.ts";
import { PHONE, resetPhone } from "./phone.ts";
import { answerTo, left, macOn, newPerson, NOTHING, refusal, rowsOf } from "./service.ts";
import type { Person } from "./service.ts";
import { inside } from "./steps.ts";
import type { Services } from "./steps.ts";
import { CLOUD, resetCloud } from "./tunnels.ts";

type Mac = ReturnType<typeof macOn>;

beforeEach(() => {
	resetCloud();
	resetPhone();
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** What doing it to the store of that name came to. */
const doneTo = async (
	doing: typeof stopAccount,
	store: string,
	stores: Parameters<typeof stopAccount>[0] = exports.ConnectStore,
) =>
	Effect.runPromise(
		Effect.match(doing(stores, { store, saidAt: 1 }, {}), {
			onFailure: ({ _tag }) => _tag,
			onSuccess: (word) => word,
		}),
	);

/** What a call came to: its status, with the code it was refused with if it was. */
const answerOf = async (response: Response) =>
	response.ok ? String(response.status) : refusal(response);

/**
 * What a Mac's connection has brought since it was last looked at, which is all that was said until now,
 * and the code it was closed with if it was.
 */
const saidOn = async ({ socket, next, closed }: Awaited<ReturnType<Mac["connect"]>>) => {
	const said: Array<string> = [];
	const end = (async () => `closed with ${await closed}`)();
	const hear = async () => Promise.race([next(), end]);
	socket.send("ping");

	// oxlint-disable-next-line no-await-in-loop -- one message after another
	for (let text = await hear(); text !== "pong"; text = await hear()) {
		said.push(text);

		if (text.startsWith("closed with ")) {
			break;
		}
	}

	return said;
};

/** What a Mac is told when its tunnel changed, and when it is sent this removal, as they cross. */
const TUNNEL = JSON.stringify({ type: "tunnel" });

/** What every connection begins with, where no removal waits. */
const SEEN = JSON.stringify({ type: "seen", waiting: [] });

const removalOf = (asked: Removing) => JSON.stringify({ type: "removal", ...asked });

/** Every call about a tunnel but the one that lets it go. */
const REFUSED = [
	["POST", "/tunnel"],
	["GET", "/tunnel"],
	["POST", "/tunnel/replace"],
	["POST", "/tunnel/move"],
] as const;

/** Ada, with a Mac. */
const withMac = async () => {
	const ada = newPerson();
	const device = await ada.add("mac", "Study Mac");

	return { ada, device, mac: macOn(ada, device) };
};

const tunnelOf = async (mac: Mac): Promise<Tunnel> => (await mac.call("GET", "/tunnel")).json();

const nameIn = ({ address }: Tunnel) => new URL(address ?? "").hostname.replace(".mac.test", "");

/** Asks for a tunnel, and waits until it is up. */
const tunnelUp = async (mac: Mac) => {
	expect((await mac.call("POST", "/tunnel")).status).toBe(202);
	await expect.poll(async () => tunnelOf(mac)).toMatchObject({ status: "ready" });
	const tunnel = await tunnelOf(mac);

	return { tunnel, name: nameIn(tunnel) };
};

/** Ada's Mac, with its tunnel up. */
const withTunnel = async () => {
	const of = await withMac();

	return { ...of, ...(await tunnelUp(of.mac)) };
};

/** The tunnels a person's store still has to do with, as it wrote them down. */
const tunnelsOf = async (person: Person) => (await rowsOf(person))["tunnels"] ?? [];

const namesOf = async (person: Person) =>
	(await tunnelsOf(person)).flatMap(({ name }) => (Predicate.isString(name) ? [name] : []));

/** Whether a store has it written down that its account is stopped. */
const standingOf = (rows: Awaited<ReturnType<typeof rowsOf>>) =>
	rows["person"]?.map(({ stopped }) => stopped);

/** What the calls to remove this tunnel said of the account, in turn. */
const saidOf = (name: string) =>
	CLOUD.removals.filter((of) => of.name === name).map(({ isStopped }) => isStopped);

/** What was asked of this tunnel, in turn, whatever other tests' stores are still doing. */
const callsOf = (name: string) =>
	CLOUD.calls.filter((call) => call.endsWith(name)).map((call) => call.split(" ")[0]);

/**
 * Runs a store's alarm until `what` is so. Once its time was moved on it doesn't run by itself, and one
 * that is running already can't be run again.
 */
const comesTo = async <A>(person: Person, what: () => A, as: A) => {
	await expect
		.poll(async () => {
			await person.alarm();

			return what();
		})
		.toEqual(as);
};

/** Waits until nothing is left of a tunnel, here or at the tunnels. */
const goes = async (person: Person, name: string) => {
	await comesTo(person, () => CLOUD.removed.has(name), true);
	await expect.poll(async () => tunnelsOf(person)).toEqual([]);
	expect(CLOUD.made.has(name)).toBe(false);
};

describe("an account that we stopped", () => {
	it("is refused every call about a tunnel but `DELETE`, and is told why", async () => {
		const { ada, mac } = await withTunnel();
		const other = macOn(ada, await ada.add("mac", "Work Mac"));
		await ada.stop();

		for (const each of [mac, other]) {
			for (const [method, path] of REFUSED) {
				// oxlint-disable-next-line no-await-in-loop -- one after another
				expect(await answerOf(await each.call(method, path)), `${method} ${path}`).toBe(
					"403 tunnel.stopped",
				);
			}

			// oxlint-disable-next-line no-await-in-loop -- as above
			expect((await each.call("DELETE", "/tunnel")).status).toBe(204);
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await (await each.call("GET", "/tunnel")).json()).toEqual({
				code: "tunnel.stopped",
				message: "Loopback has turned off its tunnels for this account.",
			});
		}
	});

	it("is refused so by a store that started again, and by a server that has no tunnels now", async () => {
		const { ada, mac } = await withTunnel();
		await ada.stop();
		CLOUD.deployed = false;
		await evictDurableObject(ada.stub());

		for (const [method, path] of REFUSED) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await answerOf(await mac.call(method, path)), `${method} ${path}`).toBe(
				"403 tunnel.stopped",
			);
		}
	});

	it("loses the tunnel its Mac has and the one it moves to, with their addresses", async () => {
		const { ada, device, mac, name } = await withTunnel();
		await mac.call("POST", "/tunnel/move");
		await expect.poll(async () => nameIn(await tunnelOf(mac))).not.toBe(name);
		const next = nameIn(await tunnelOf(mac));
		expect([CLOUD.made.has(name), CLOUD.made.has(next)]).toEqual([true, true]);
		await ada.stop();

		await goes(ada, name);
		await goes(ada, next);

		const listed = (await ada.devices()).devices.find(({ id }) => id === device.id);

		expect(listed?.mac).not.toHaveProperty("way");
		expect(listed?.mac).not.toHaveProperty("address");
	});

	it("loses one that rests, though nobody uses it", async () => {
		const { ada, name } = await withTunnel();
		moveOn(ada.store, 31 * DAY);
		await ada.alarm();
		await expect.poll(() => CLOUD.made.get(name)?.up).toBe(false);
		await ada.stop();

		await goes(ada, name);
	});

	it("gets none of the tunnels there was no room for, once there is", async () => {
		const { ada, mac } = await withMac();
		CLOUD.full = true;
		await mac.call("POST", "/tunnel");
		const [name = ""] = await namesOf(ada);
		await expect.poll(async () => tunnelOf(mac)).toEqual({ status: "full" });
		await ada.stop();
		CLOUD.full = false;
		CLOUD.calls = [];
		moveOn(ada.store, HOUR);

		await goes(ada, name);
		expect(callsOf(name)).toEqual(["remove"]);
	});

	it("has each Mac that loses one told so, if it is connected, and no other", async () => {
		const { ada, mac } = await withTunnel();
		const other = macOn(ada, await ada.add("mac", "Work Mac"));
		const [line, others] = [await mac.connect(), await other.connect()];
		await Promise.all([saidOn(line), saidOn(others)]);
		await ada.stop();

		expect(await saidOn(line)).toEqual([TUNNEL]);
		await ada.stop();
		expect(await saidOn(line)).toEqual([]);
		expect(await saidOn(others)).toEqual([]);
	});

	it("has a connected Mac told before its tunnel is removed, while Cloudflare holds the removal", async () => {
		const { ada, mac } = await withTunnel();
		const [name] = await namesOf(ada);
		const line = await mac.connect();
		await saidOn(line);
		const held = Promise.withResolvers<void>();
		CLOUD.hung.set("remove", held.promise);

		await ada.stop();
		await expect.poll(() => callsOf(name ?? "")).toContain("remove");

		expect(await saidOn(line)).toEqual([TUNNEL]);
		expect(CLOUD.removed.has(name ?? "")).toBe(false);
		held.resolve();
		await expect.poll(() => CLOUD.removed.has(name ?? "")).toBe(true);
		expect(await saidOn(line)).toEqual([]);
	});

	it("has a Mac that was away told as it comes back, until it has asked", async () => {
		const { ada, mac } = await withTunnel();
		await ada.stop();

		expect(await saidOn(await mac.connect())).toEqual([SEEN, TUNNEL]);
		// It slept before it had asked.
		expect(await saidOn(await mac.connect())).toEqual([SEEN, TUNNEL]);
		expect(await refusal(await mac.call("GET", "/tunnel"))).toBe("403 tunnel.stopped");
		expect(await saidOn(await mac.connect())).toEqual([SEEN]);
	});

	it("doesn't get an address back by a Mac that hasn't heard of the stop yet, and says its old one", async () => {
		const { ada, device, mac, tunnel } = await withTunnel();
		const line = await mac.connect();
		await saidOn(line);
		const seen = await mac.seen(1);
		const state = { type: "state", doing: "awake", version: "1", address: tunnel.address, seen };
		const shown = async () => (await ada.devices()).devices.find(({ id }) => id === device.id)?.mac;

		line.say(state);
		await expect.poll(shown).toMatchObject({ presence: "online", address: tunnel.address });
		await ada.stop();
		line.say({ ...state, doing: "asleep" });
		await expect.poll(shown).toMatchObject({ presence: "asleep" });

		expect(await shown()).not.toHaveProperty("address");
	});

	it("doesn't get its old address back once it may have a tunnel again: only the new one counts", async () => {
		const { ada, device, mac, tunnel } = await withTunnel();
		const line = await mac.connect();
		await saidOn(line);
		const state = { type: "state", doing: "awake", version: "1", seen: await mac.seen(1) };
		const shown = async () => (await ada.devices()).devices.find(({ id }) => id === device.id)?.mac;
		await ada.stop();
		await ada.lift();
		expect((await mac.call("POST", "/tunnel")).status).toBe(202);
		const { address }: Tunnel = await (await mac.call("GET", "/tunnel")).json();
		expect(address).not.toBe(tunnel.address);

		// The Mac hasn't stored its new address yet.
		line.say({ ...state, doing: "asleep", address: tunnel.address });
		await expect.poll(shown).toMatchObject({ presence: "asleep" });
		expect(await shown()).not.toHaveProperty("address");
		line.say({ ...state, address });
		await expect.poll(shown).toMatchObject({ presence: "online", address });
	});

	it("has a phone removed as ever: the order arrives on the Mac's connection, and is answered", async () => {
		const { ada, device, mac } = await withTunnel();
		const phone = await ada.add("phone", "iPhone");
		const line = await mac.connect();
		await saidOn(line);
		await ada.stop();
		expect(await saidOn(line)).toEqual([TUNNEL]);

		const ask = madeId();
		const response = await ada.ask("POST", "/removals", { ask, device: phone.id });
		expect(response.status).toBe(200);
		const { orders }: Removals = await response.json();
		const order = orders[0]?.id ?? "";
		expect(orders).toEqual([{ id: order, mac: device.id }]);
		const asked = { order, ask, device: phone.id };
		expect(await saidOn(line)).toEqual([removalOf(asked)]);

		const out = [{ id: phone.id, name: phone.name }];
		const seen = await mac.seen(1);
		const signature = await mac.removed(asked, out, seen);
		line.say({ type: "removed", ...asked, out, seen, signature });
		await expect.poll(() => line.heard).toEqual(['{"type":"seen"}']);

		const { devices, removals } = await ada.devices();

		expect(devices.map(({ id }) => id)).toEqual([device.id]);
		expect(removals).toMatchObject([{ id: order, finished: { out: 1 } }]);
		expect(await answerTo(ada, order)).toMatchObject({ out, proof: { seen, signature } });
	});

	it("has a phone removed as ever where the Mac was away: the order waits for it", async () => {
		const { ada, mac } = await withTunnel();
		const phone = await ada.add("phone", "iPhone");
		await ada.stop();
		const ask = madeId();
		const { orders } = await ada.remove({ ask, device: phone.id });

		expect(await saidOn(await mac.connect())).toEqual([
			JSON.stringify({ type: "seen", waiting: orders.map(({ id }) => id) }),
			removalOf({ order: orders[0]?.id ?? "", ask, device: phone.id }),
			TUNNEL,
		]);
	});

	it("goes on with all the rest: devices, windows, an address of its own, and telling the phone", async () => {
		const { ada, device, mac } = await withTunnel();
		await ada.stop();
		const phone = await newDevice("phone", "iPhone");
		const second = await newDevice("mac", "Work Mac");
		const address = { way: "your-address", address: "https://mac.example.com" } as const;

		expect((await ada.register(phone)).status).toBe(200);
		expect((await ada.register(second)).status).toBe(200);
		expect((await ada.ask("POST", "/windows", { holder: phone.id })).status).toBe(200);
		expect((await ada.ask("GET", "/devices")).status).toBe(200);
		expect((await ada.ask("POST", "/removals", { ask: madeId(), device: second.id })).status).toBe(
			200,
		);
		expect((await mac.call("PUT", "/address", address)).status).toBe(204);
		expect((await mac.call("GET", "/macs")).status).toBe(200);
		expect((await mac.call("POST", "/waiting", { id: "a".repeat(32) })).status).toBe(202);
		await expect.poll(() => PHONE.calls).toMatchObject([{ what: "waiting", mac: device.id }]);
		expect((await mac.call("DELETE", `/waiting/${"a".repeat(32)}`)).status).toBe(204);
		expect((await mac.open()).status).toBe(101);

		const { devices } = await ada.devices();

		expect(devices.flatMap(({ id, leaving }) => (leaving ? [] : [id])).toSorted()).toEqual(
			[device.id, phone.id].toSorted(),
		);
		expect(devices.find(({ id }) => id === device.id)?.mac).toMatchObject(address);
	});

	it("keeps an address of the person's own that a Mac already has", async () => {
		const { ada, device, mac } = await withMac();
		const address = { way: "your-account", address: "https://mac.example.com" } as const;
		await mac.call("PUT", "/address", address);
		await ada.stop();

		expect((await ada.devices()).devices.find(({ id }) => id === device.id)?.mac).toMatchObject(
			address,
		);
	});

	it("stopped twice is as stopped once: what is tried again waits as long as it did", async () => {
		const { ada, name } = await withTunnel();
		CLOUD.down = true;
		await ada.stop();
		await expect.poll(async () => tunnelsOf(ada)).toMatchObject([{ tries: 1 }]);
		moveOn(ada.store, HOUR);
		await comesTo(ada, () => saidOf(name), [true, true]);
		const once = await rowsOf(ada);
		await ada.stop();

		const twice = await rowsOf(ada);
		expect(twice).toEqual({ ...once, person: twice["person"] });
		expect(standingOf(twice)).toEqual([1]);
	});

	it("is nobody else: another person's tunnel is as it was", async () => {
		const [{ ada }, { ada: bo, mac, tunnel }] = [await withTunnel(), await withTunnel()];
		const before = await rowsOf(bo);
		await ada.stop();

		expect(await rowsOf(bo)).toEqual(before);
		expect(await tunnelOf(mac)).toEqual(tunnel);
	});
});

describe("what was said of an account, where it comes late", () => {
	it("doesn't stop one again whose stop was lifted since, nor lift a stop said since", async () => {
		const { ada, mac } = await withTunnel();
		expect(await ada.stop(100)).toBe("stands");
		expect(await ada.stop(100)).toBe("stands");
		expect(await ada.lift(200)).toBe("stands");
		await tunnelUp(mac);

		// The queue brings the first stop once more.
		expect(await ada.stop(100)).toBe("late");
		expect(await tunnelOf(mac)).toMatchObject({ status: "ready" });

		expect(await ada.stop(300)).toBe("stands");
		expect(await ada.lift(200)).toBe("late");
		expect(await refusal(await mac.call("POST", "/tunnel"))).toBe("403 tunnel.stopped");
	});

	it("comes to the same where the lift came before its stop did", async () => {
		const { ada, mac, tunnel } = await withTunnel();
		await ada.lift(200);
		await ada.stop(100);

		expect(await tunnelOf(mac)).toEqual(tunnel);
	});

	it("is still told apart once the store began anew, and once the account was deleted", async () => {
		const { ada, name } = await withTunnel();
		CLOUD.down = true;
		await ada.lift(200);
		await evictDurableObject(ada.stub());
		await ada.erase();
		await ada.stop(100);
		expect(standingOf(await rowsOf(ada))).toEqual([0]);

		await ada.stop(300);
		expect(standingOf(await rowsOf(ada))).toEqual([1]);
		await expect.poll(() => saidOf(name).at(-1)).toBe(true);
	});
});

describe("a stop that was lifted", () => {
	it("lets a Mac ask for a tunnel anew, which has a new address", async () => {
		const { ada, mac, tunnel, name } = await withTunnel();
		await ada.stop();
		await goes(ada, name);
		await ada.lift();

		expect(await refusal(await mac.call("GET", "/tunnel"))).toBe("404 tunnel.not_found");
		const again = await tunnelUp(mac);
		expect(again.tunnel.address).not.toBe(tunnel.address);
		expect((await mac.call("POST", "/tunnel/replace")).status).toBe(200);
		expect((await mac.call("POST", "/tunnel/move")).status).toBe(202);
	});

	it("is told to every Mac, one that has asked for a tunnel in vain as well, and one that was away", async () => {
		const { ada, mac } = await withTunnel();
		const other = macOn(ada, await ada.add("mac", "Work Mac"));
		await ada.stop();
		expect(await refusal(await other.call("POST", "/tunnel"))).toBe("403 tunnel.stopped");
		const line = await other.connect();
		expect(await saidOn(line)).toEqual([SEEN]);
		await ada.lift();

		expect(await saidOn(line)).toEqual([TUNNEL]);
		await ada.lift();
		expect(await saidOn(line)).toEqual([]);
		expect(await saidOn(await mac.connect())).toEqual([SEEN, TUNNEL]);
		expect(await refusal(await mac.call("GET", "/tunnel"))).toBe("404 tunnel.not_found");
		expect(await saidOn(await mac.connect())).toEqual([SEEN]);
	});

	it("twice is as once, and changes nothing of an account that never was stopped", async () => {
		const { ada, mac, tunnel } = await withTunnel();
		const before = await rowsOf(ada);
		await ada.lift();
		const after = await rowsOf(ada);
		expect(after).toEqual({ ...before, person: after["person"] });
		expect(standingOf(after)).toEqual([0]);
		expect(await tunnelOf(mac)).toEqual(tunnel);

		await ada.stop();
		await ada.lift();
		const once = await rowsOf(ada);
		await ada.lift();
		expect(standingOf(await rowsOf(ada))).toEqual(standingOf(once));
		expect((await mac.call("POST", "/tunnel")).status).toBe(202);
	});
});

/** Lets a Mac's tunnel go while the tunnels are down, for so long that it is tried once an hour by now. */
const failingForHours = async (ada: Person, mac: Mac, name: string) => {
	CLOUD.down = true;
	await mac.call("DELETE", "/tunnel");
	await expect.poll(async () => tunnelsOf(ada)).toMatchObject([{ tries: 1 }]);

	for (let hour = 0; hour < 12; hour += 1) {
		moveOn(ada.store, HOUR);
		// oxlint-disable-next-line no-await-in-loop -- one after another
		await ada.alarm();
	}

	expect(new Set(saidOf(name))).toEqual(new Set([false]));
	CLOUD.removals = [];
};

describe("each call to remove a tunnel", () => {
	it("says whether its account is stopped then, whenever the removal was wanted", async () => {
		const { ada, mac, name } = await withTunnel();
		await failingForHours(ada, mac, name);
		await ada.stop();
		// It is due at once, and not an hour later.
		await ada.alarm();
		expect(saidOf(name)).toEqual([true]);
		await ada.lift();
		moveOn(ada.store, HOUR);
		await ada.alarm();
		expect(saidOf(name)).toEqual([true, false]);
		CLOUD.down = false;
		moveOn(ada.store, HOUR);
		await ada.alarm();

		expect(saidOf(name)).toEqual([true, false, false]);
		await goes(ada, name);
	});

	it("says so at once of one that was being tried as the stop came, though that fails late", async () => {
		const { ada, mac, name } = await withTunnel();
		await failingForHours(ada, mac, name);
		const { promise, resolve } = Promise.withResolvers<void>();
		CLOUD.until = promise;
		moveOn(ada.store, HOUR);
		const trying = ada.alarm();
		await expect.poll(() => saidOf(name)).toEqual([false]);
		await ada.stop();
		CLOUD.until = Promise.resolve();
		resolve();
		await trying;

		await comesTo(ada, () => saidOf(name), [false, true]);
	});

	it("says so of a Mac that its person removes while stopped", async () => {
		const { ada, device, name } = await withTunnel();
		CLOUD.down = true;
		await ada.stop();
		await expect.poll(() => saidOf(name)).toEqual([true]);
		await ada.remove({ device: device.id });
		CLOUD.down = false;
		moveOn(ada.store, HOUR);

		await goes(ada, name);
		expect(new Set(saidOf(name))).toEqual(new Set([true]));
	});
});

describe("a stopped account that is deleted", () => {
	it("stays stopped until its last tunnel is gone, and then leaves nothing", async () => {
		const { ada, name } = await withTunnel();
		CLOUD.down = true;
		await ada.stop();
		await expect.poll(() => saidOf(name)).toEqual([true]);
		await ada.erase();
		CLOUD.removals = [];
		CLOUD.down = false;
		moveOn(ada.store, HOUR);

		await comesTo(ada, () => CLOUD.removed.has(name), true);
		expect(new Set(saidOf(name))).toEqual(new Set([true]));
		expect(await left(ada)).toEqual(NOTHING);
	});

	it("can be stopped after it was deleted, while its tunnels still wait", async () => {
		const { ada, name } = await withTunnel();
		CLOUD.down = true;
		await ada.erase();
		await expect.poll(() => saidOf(name)).toEqual([false]);
		expect(await doneTo(stopAccount, ada.store)).toBe("stands");
		await expect.poll(() => saidOf(name)).toEqual([false, true]);
		expect(await refusal(await ada.ask("GET", "/devices"))).toBe("410 account.deleted");
		await ada.lift();
		CLOUD.down = false;
		moveOn(ada.store, HOUR);

		await comesTo(ada, () => saidOf(name).slice(-1), [false]);
		expect(await left(ada)).toEqual(NOTHING);
	});
});

describe("what was under way as an account was stopped", () => {
	it("comes to nothing: a tunnel that was being made is never had, and goes", async () => {
		const { ada, mac } = await withMac();
		const { promise, resolve } = Promise.withResolvers<void>();
		CLOUD.until = promise;
		await mac.call("POST", "/tunnel");
		const [name = ""] = await namesOf(ada);
		await expect.poll(() => callsOf(name)).toEqual(["make"]);
		await ada.stop();
		CLOUD.until = Promise.resolve();
		resolve();

		// The tunnels did make it, after it was wanted gone.
		await goes(ada, name);
		expect(callsOf(name)).toEqual(["make", "remove"]);
		expect(await refusal(await mac.call("GET", "/tunnel"))).toBe("403 tunnel.stopped");
	});

	it.each([
		["GET", "/tunnel", "a key"],
		["GET", "/tunnel", "unavailable"],
		["POST", "/tunnel/replace", "a key"],
		["POST", "/tunnel/replace", "unavailable"],
	] as const)("hands out no key: %s %s, answered late with %s", async (method, path, late) => {
		const { ada, mac, name } = await withTunnel();
		const { promise, resolve } = Promise.withResolvers<void>();
		CLOUD.until = promise;
		CLOUD.calls = [];
		const asked = mac.call(method, path);
		await expect.poll(() => callsOf(name).length).toBe(1);
		await ada.stop();
		CLOUD.down = late === "unavailable";
		resolve();

		expect(await answerOf(await asked)).toBe("403 tunnel.stopped");
		CLOUD.down = false;
		moveOn(ada.store, MINUTE);
		await ada.alarm();
		await goes(ada, name);
	});

	it("hands out no key though the stop was lifted again before it came", async () => {
		const { ada, mac, name } = await withTunnel();
		const { promise, resolve } = Promise.withResolvers<void>();
		CLOUD.until = promise;
		CLOUD.calls = [];
		const asked = mac.call("POST", "/tunnel/replace");
		await expect.poll(() => callsOf(name).length).toBe(1);
		await ada.stop();
		await ada.lift();
		resolve();

		expect(await answerOf(await asked)).toBe("503 retry_later");
	});

	it.each<
		readonly [string, boolean, (mac: string) => Effect.Effect<unknown, Refusal, Services>, string]
	>([
		["a new tunnel", false, startTunnel, "done"],
		["a move", true, moveTunnel, "done"],
		["a new key", true, replaceTunnelKey, "tunnel.stopped"],
	])(
		"leaves none up that was asked for in that very moment: %s",
		async (_what, isUp, step, answer) => {
			const { ada, device } = isUp ? await withTunnel() : await withMac();
			const names = await namesOf(ada);
			CLOUD.calls = [];
			let answered = "";

			const after = await inside(ada, async ({ take, rows: all }) => {
				// Both wait for a change that is under way, and then go on in turn, as each comes to its next.
				const before = change(
					Effect.promise(async () => {
						for (let turn = 0; turn < 100; turn += 1) {
							// oxlint-disable-next-line no-await-in-loop -- it is there to take a while
							await Promise.resolve();
						}
					}),
				);

				const asked = Effect.match(step(device.id), {
					onFailure: (refused) => {
						answered = refused.code;
					},
					onSuccess: () => {
						answered = "done";
					},
				});

				await take(Effect.all([before, asked, stop(1)], { concurrency: "unbounded" }));

				return all();
			});

			expect(answered).toBe(answer);
			expect(after["person"]).toMatchObject([{ stopped: 1 }]);
			expect(after["tunnels"]?.filter((of) => "wanted" in of && of.wanted !== "gone")).toEqual([]);
			expect(after["key_changes"]).toBeUndefined();
			expect(names.flatMap(callsOf)).toEqual([]);
		},
	);
});

const away = async () => {
	throw new Error("It is asked too much.");
};

/** The stores, where none of them answers. */
const AWAY: Parameters<typeof stopAccount>[0] = {
	idFromString: (id) => exports.ConnectStore.idFromString(id),
	get: () => ({ stop: away, lift: away }),
};

describe("a store that is nobody's", () => {
	const DOING = [
		["stopping", stopAccount],
		["lifting", liftStop],
	] as const;

	it.each(DOING)("is refused, and holds nothing after: %s", async (_what, doing) => {
		const ada = newPerson();

		expect(await doneTo(doing, ada.store)).toBe("StoreNotFound");
		expect(await left(ada)).toEqual(NOTHING);
		await evictDurableObject(ada.stub());
		expect(await left(ada)).toEqual(NOTHING);
	});

	it.each(DOING)("is refused where the name is no store's at all: %s", async (_what, doing) => {
		const { ada, mac } = await withTunnel();
		const { store } = ada;
		const mistyped = `${store.slice(0, -1)}${store.endsWith("0") ? "1" : "0"}`;

		for (const name of ["", ada.name, store.slice(1), mistyped]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await doneTo(doing, name), name).toBe("StoreNotFound");
		}

		expect(await tunnelOf(mac)).toMatchObject({ status: "ready" });
	});

	it.each(DOING)(
		"is refused where its tables are there, and no person: %s",
		async (_what, doing) => {
			const ada = newPerson();
			await ada.add("phone", "iPhone");
			await runInDurableObject(ada.stub(), (_store, { storage }) => {
				storage.sql.exec("DELETE FROM person");
			});
			const before = await rowsOf(ada);

			expect(await doneTo(doing, ada.store)).toBe("StoreNotFound");
			expect(await rowsOf(ada)).toEqual(before);
		},
	);

	it.each(DOING)("is refused once a deleted account has left nothing: %s", async (_what, doing) => {
		const ada = newPerson();
		await ada.add("mac", "Study Mac");
		await ada.erase();
		moveOn(ada.store, 10 * MINUTE);
		await ada.alarm();

		expect(await doneTo(doing, ada.store)).toBe("StoreNotFound");
		expect(await left(ada)).toEqual(NOTHING);
		expect((await ada.register(await newDevice("mac", "Study Mac"))).status).toBe(200);
	});

	it.each(DOING)("isn't what one that can't be reached is: %s", async (_what, doing) => {
		const { store } = newPerson();

		expect(await doneTo(doing, store, AWAY)).toBe("StoreUnreachable");
	});
});
