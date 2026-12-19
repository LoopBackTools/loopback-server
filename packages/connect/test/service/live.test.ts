import { evictDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { MacDoing, Seen } from "../../src/contract/index.ts";
import { newKey } from "../devices/keys.ts";
import { moveOn } from "./clock.ts";
import { fetchIt, listen, macOn, newPerson, signed, until } from "./service.ts";
import type { Person } from "./service.ts";

const state = (seen: Seen, held?: string, doing: MacDoing = "awake") => ({
	type: "state",
	doing,
	version: "0.12.2",
	address: "https://mac.example.com",
	seen,
	...(held !== undefined && { held }),
});

/** What the list says of a Mac now. */
const macIn = async (person: Person, id: string) =>
	(await person.devices()).devices.find((device) => device.id === id)?.mac;

/** Ada, with a Mac whose connection has had its first `seen` read. */
const connected = async () => {
	const ada = newPerson();
	const device = await ada.add("mac", "Study Mac");
	const mac = macOn(ada, device);
	const line = await mac.connect();

	expect(await line.take()).toEqual({ type: "seen", waiting: 0 });

	return { ada, device, mac, line };
};

describe("a Mac's connection", () => {
	it("starts with the last `seen`, and `state` is kept and answered with the one before it", async () => {
		const { ada, device, mac, line } = await connected();
		const first = await mac.seen(1);
		const second = await mac.seen(2);

		line.say(state(first));
		expect(await line.take()).toEqual({ type: "seen" });
		line.say(state(second, first.print));
		expect(await line.take()).toEqual({ type: "seen", seen: first });

		expect(await macIn(ada, device.id)).toMatchObject({
			presence: "online",
			version: "0.12.2",
			address: "https://mac.example.com",
		});

		const again = await mac.connect();

		expect(await again.take()).toEqual({ type: "seen", seen: second, waiting: 0 });
	});

	it("keeps no `seen` that is lower, not the Mac's own, or that doesn't name the one held", async () => {
		const { mac, line } = await connected();
		const ours = await mac.seen(5);
		line.say(state(ours));
		await line.take();

		const stranger = await newKey();

		for (const [what, seen, held] of [
			["a lower number", await mac.seen(4), ours.print],
			["the same number, another print", await mac.seen(5), ours.print],
			["another's signature", await mac.seen(6, undefined, stranger), ours.print],
			["another print named", await mac.seen(6), (await mac.seen(1)).print],
			["ours named as empty", await mac.seen(6), undefined],
		] as const) {
			line.say(state(seen, held));
			// oxlint-disable-next-line no-await-in-loop -- one after another, on one connection
			expect(await line.take(), what).toEqual({ type: "seen", seen: ours });
		}

		const again = await mac.connect();

		expect(await again.take()).toEqual({ type: "seen", seen: ours, waiting: 0 });
	});

	it("still starts with a `seen` the Mac never accounted for, when the answer to it was lost", async () => {
		const { ada, mac, line } = await connected();
		const real = await mac.seen(3);
		line.say(state(real));
		await line.take();

		// An older list was put back, and the Mac went on from it without hearing us.
		const strayed = await mac.seen(4);
		line.say(state(strayed, (await mac.seen(2)).print));
		line.socket.close();

		const again = await mac.connect();

		expect(await again.take()).toEqual({ type: "seen", seen: real, waiting: 0 });
		expect(JSON.stringify(await ada.everything())).not.toContain(strayed.print);
	});

	it("is one at a time: a newer one closes it with 4004, and its closing changes nothing", async () => {
		const { ada, device, mac, line } = await connected();
		line.say(state(await mac.seen(1)));
		await line.take();
		const nonce = "AAECAwQFBgcICQoLDA0ODw";

		const newer = listen(
			await fetchIt(await signed(device, `/stores/${ada.store}/live`, { upgrade: true, nonce })),
		);

		expect(await line.closed).toBe(4004);
		// So a Mac can tell a late try of its own from another copy of itself.
		expect(await line.why).toBe(nonce);
		await newer.next();
		expect(await macIn(ada, device.id)).toMatchObject({ presence: "online" });
	});

	it("is closed with 4005 by a message we can't read, and by that alone", async () => {
		const bad = [
			"not json",
			JSON.stringify({ type: "state", doing: "awake" }),
			JSON.stringify({ type: "removed", order: "x" }),
			new Uint8Array([1, 2, 3]),
		];

		const { mac, line } = await connected();
		line.say({ type: "from-a-newer-mac", mood: "good" });
		line.say(state(await mac.seen(1)));
		expect(await line.take()).toEqual({ type: "seen" });

		for (const message of bad) {
			// oxlint-disable-next-line no-await-in-loop -- each on a connection of its own
			const one = await mac.connect();
			one.socket.send(message);
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await one.closed).toBe(4005);
		}
	});

	it("answers `ping` without waking the store", async () => {
		const { line } = await connected();
		line.socket.send("ping");

		expect(await line.next()).toBe("pong");
	});
});

describe("whether a Mac can be reached", () => {
	it("is no longer once it hasn't been heard from for 76 seconds, and it was last seen then", async () => {
		const { ada, device, mac, line } = await connected();
		line.say(state(await mac.seen(1)));
		await line.take();
		const online = await macIn(ada, device.id);

		expect(online?.presence).toBe("online");
		moveOn(ada.store, 70_000);
		expect((await macIn(ada, device.id))?.presence).toBe("online");
		moveOn(ada.store, 6000);
		expect(await macIn(ada, device.id)).toMatchObject({
			presence: "offline",
			lastSeen: online?.lastSeen,
		});
	});

	it("is updating for 5 minutes, connected or not, until its next `state`", async () => {
		const { ada, device, mac, line } = await connected();
		const first = await mac.seen(1);
		line.say(state(first, undefined, "updating"));
		await line.take();
		line.socket.close(4001);
		moveOn(ada.store, 299_000);
		expect((await macIn(ada, device.id))?.presence).toBe("updating");
		moveOn(ada.store, 2000);
		expect((await macIn(ada, device.id))?.presence).toBe("offline");

		const again = await mac.connect();
		await again.take();
		again.say(state(first, first.print, "updating"));
		await again.take();
		expect((await macIn(ada, device.id))?.presence).toBe("updating");
		again.say(state(first, first.print));
		await again.take();
		expect((await macIn(ada, device.id))?.presence).toBe("online");
	});

	it("is asleep once it says so", async () => {
		const { ada, device, mac, line } = await connected();
		line.say(state(await mac.seen(1), undefined, "asleep"));
		await line.take();
		line.socket.close();
		moveOn(ada.store, 3_600_000);

		expect((await macIn(ada, device.id))?.presence).toBe("asleep");
	});

	it("still holds after the store has slept", async () => {
		const { ada, device, mac, line } = await connected();
		const first = await mac.seen(1);
		line.say(state(first));
		await line.take();
		await evictDurableObject(ada.stub());

		expect((await macIn(ada, device.id))?.presence).toBe("online");
		line.say(state(await mac.seen(2), first.print, "asleep"));
		expect(await line.take()).toEqual({ type: "seen", seen: first });
		await until(async () => (await macIn(ada, device.id))?.presence === "asleep");
	});
});
