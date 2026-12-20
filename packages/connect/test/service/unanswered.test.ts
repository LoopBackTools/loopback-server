// What a Mac owes an answer to on its connection: one that was lost on its way ends the connection, and
// the next brings it again.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RemovalMessage, Seen, ToMac, Tunnel } from "../../src/contract/index.ts";
import { openLive } from "../../src/store/live.ts";
import { cutOffLate } from "../../src/store/unanswered.ts";
import { b64u, randomBytes } from "../devices/keys.ts";
import { askedIn } from "../devices/signed.ts";
import { moveOn } from "./clock.ts";
import { macOn, newPerson, refusal } from "./service.ts";
import type { Person } from "./service.ts";
import { inside } from "./steps.ts";
import { CLOUD, resetCloud } from "./tunnels.ts";
import { LIMITED } from "./worker.ts";

type Mac = ReturnType<typeof macOn>;

type Line = Awaited<ReturnType<Mac["connect"]>>;

beforeEach(resetCloud);

const TUNNEL = { type: "tunnel" };

/** Ada, with a Mac and a phone. */
const household = async () => {
	const ada = newPerson();
	const device = await ada.add("mac", "Study Mac");

	return { ada, device, phone: await ada.add("phone", "Phone"), mac: macOn(ada, device) };
};

const removalIn = (message: ToMac): RemovalMessage => {
	if (message.type !== "removal") {
		throw new Error(`Not a removal: ${message.type}`);
	}

	return message;
};

/** Asks for `times` removals of devices that were never registered, 8 at most of each. */
const removalsOf = async (ada: Person, times: number) => {
	for (let left = times; left > 0; left -= 6) {
		const device = b64u(randomBytes(32));
		// oxlint-disable-next-line no-await-in-loop -- as a person's calls come, a few at a time
		await Promise.all(
			Array.from({ length: Math.min(6, left) }, async () => ada.remove({ device })),
		);
	}
};

/** A Mac's end of its connection: the removals it was sent, and its answers, which come beside each other. */
const answering = async (mac: Mac, line: Line) => {
	const seen = await mac.seen(1);
	const waiting: Array<RemovalMessage> = [];
	let held: Seen | undefined;

	return {
		/** Takes the next removal, and says nothing to it. */
		next: async () => waiting.shift() ?? removalIn(await line.take()),
		/** Says what it shut out for `removal`, which is nothing, with its `seen` or with `other`. */
		answer: async (removal: RemovalMessage, other = seen) => {
			line.say({
				type: "removed",
				...askedIn(removal),
				out: [],
				seen: other,
				...(held !== undefined && { held: held.print }),
				signature: await mac.removed(removal, [], other),
			});

			// What was sent before the answer to this comes before it.
			let message = await line.take();

			while (message.type === "removal") {
				waiting.push(message);
				// oxlint-disable-next-line no-await-in-loop -- one message after another
				message = await line.take();
			}

			expect(message).toMatchObject({ type: "seen" });

			if (other === seen) {
				held = seen;
			}
		},
	};
};

/** Expects a connection to be open, whatever it still has to bring. */
const isOpen = ({ socket }: Line) => {
	expect(socket.readyState).toBe(WebSocket.OPEN);
};

/** Expects a connection to be open, and to have brought nothing since it was last looked at. */
const isQuiet = async (line: Line) => {
	line.socket.send("ping");
	expect(await line.next()).toBe("pong");
	expect(line.socket.readyState).toBe(WebSocket.OPEN);
};

/** Lets this many seconds go by for a person's store, and has it do what is due. */
const after = async ({ store, alarm }: Person, seconds: number) => {
	moveOn(store, seconds * 1000);
	await alarm();
};

/** The lines that were logged of a Mac that was cut off, until the test ends. */
const logged = () => {
	const warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined);

	return {
		lines: () =>
			warnings.mock.calls
				.map((each) => JSON.stringify(each))
				.filter((each) => each.includes("connect.unanswered")),
		end: () => {
			warnings.mockRestore();
		},
	};
};

describe("a removal that a connected Mac doesn't answer", () => {
	it("ends the connection after a minute, though its `ping`s are answered, and comes on the next", async () => {
		const log = logged();
		const { ada, phone, mac } = await household();
		const other = macOn(ada, await ada.add("mac", "Work Mac"));
		const [line, elsewhere] = [await mac.connect(), await other.connect()];
		await Promise.all([line.take(), elsewhere.take()]);
		await ada.remove({ device: phone.id });

		// It comes to nobody here. The store can't tell that from one that was lost on its way.
		const removal = removalIn(await line.take());
		const theirs = await answering(other, elsewhere);
		await theirs.answer(await theirs.next());

		await after(ada, 59);
		await isQuiet(line);
		await after(ada, 1.5);
		expect(await line.closed).toBe(1011);
		expect(log.lines()).toHaveLength(1);
		expect(log.lines()[0]).not.toContain(phone.id);
		log.end();

		// The Mac that answered stays. This one hears it afresh, and has a minute of its own to answer in.
		await isQuiet(elsewhere);
		const again = await mac.connect();
		expect(await again.take()).toMatchObject({ type: "seen", waiting: [removal.order] });
		const { next, answer } = await answering(mac, again);
		expect(await next()).toEqual(removal);
		await after(ada, 59);
		await answer(removal);
		await after(ada, 120);
		await isQuiet(again);
		expect((await ada.devices()).removals[0]?.finished).toBeDefined();
	});

	it("ends each connection, also after the store has slept, with one line until it answers", async () => {
		const log = logged();
		const { ada, phone, mac } = await household();
		await ada.remove({ device: phone.id });

		const ignored = async () => {
			const line = await mac.connect();
			await line.take();
			await line.take();
			await evictDurableObject(ada.stub());
			await after(ada, 60.5);
			expect(await line.closed).toBe(1011);
		};

		await ignored();
		await ignored();
		await ignored();
		expect(log.lines()).toHaveLength(1);

		const line = await mac.connect();
		await line.take();
		const { next, answer } = await answering(mac, line);
		await answer(await next());
		line.socket.close();

		await ada.remove({ device: (await ada.add("phone", "Other phone")).id });
		await ignored();
		expect(log.lines()).toHaveLength(2);
		log.end();
	});

	it("isn't taken for lost while the Mac works through 300, for 90 seconds", async () => {
		const { ada, mac } = await household();
		await removalsOf(ada, 300);
		const line = await mac.connect();
		const first = await line.take();
		expect("waiting" in first && first.waiting).toHaveLength(300);
		const { next, answer } = await answering(mac, line);

		for (let n = 0; n < 300; n += 1) {
			if (n % 10 === 0) {
				// oxlint-disable-next-line no-await-in-loop -- one after another, on one connection
				await after(ada, 3);
			}

			// oxlint-disable-next-line no-await-in-loop -- as above
			await answer(await next());
		}

		await after(ada, 120);
		await isQuiet(line);
		expect((await ada.devices()).removals.every(({ finished }) => finished !== undefined)).toBe(
			true,
		);
	});

	it("is known to be lost once a later one is answered, and ends the connection at once", async () => {
		const log = logged();
		const { ada, mac } = await household();
		await removalsOf(ada, 300);
		const line = await mac.connect();
		await line.take();
		const { next, answer } = await answering(mac, line);

		for (let n = 1; n < 150; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another, on one connection
			await answer(await next());
		}

		isOpen(line);
		const lost = await next();
		await answer(await next());
		expect(await line.closed).toBe(1011);
		expect(log.lines()).toHaveLength(1);
		log.end();

		// The answer that showed it counts.
		const again = await mac.connect();
		const first = await again.take();
		expect("waiting" in first && first.waiting).toHaveLength(150);
		expect("waiting" in first && first.waiting?.[0]).toBe(lost.order);
		expect(await again.take()).toEqual(lost);
	});

	it("takes its place behind those that were sent after it, where its answer gets it sent again", async () => {
		const { ada, mac } = await household();
		const line = await mac.connect();
		await line.take();
		line.say({ type: "state", doing: "awake", version: "1", seen: await mac.seen(5) });
		await line.take();
		await removalsOf(ada, 2);
		const { next, answer } = await answering(mac, line);
		const [first, second] = [await next(), await next()];

		// This `seen` is older than ours, so the order isn't finished, and comes once more.
		const old = await mac.seen(4);
		await answer(first, old);
		expect(await next()).toEqual(first);
		await answer(second, old);
		expect(await next()).toEqual(second);
		await isQuiet(line);
	});

	it("isn't waited for any more once its answers didn't finish it 5 times", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const { ada, phone, mac } = await household();
		const line = await mac.connect();
		await line.take();
		line.say({ type: "state", doing: "awake", version: "1", seen: await mac.seen(5) });
		await line.take();
		await ada.remove({ device: phone.id });
		const { next, answer } = await answering(mac, line);
		const old = await mac.seen(4);

		// Each answer gets it sent again, which is to be answered in its turn.
		for (let n = 0; n < 6; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another, on one connection
			await after(ada, 50);
			// oxlint-disable-next-line no-await-in-loop -- as above
			await answer(await next(), old);
		}

		await after(ada, 120);
		errors.mockRestore();
		await isQuiet(line);
		expect((await ada.devices()).removals[0]?.finished).toBeUndefined();
	});

	it("is owed by no Mac that isn't connected, and afresh by one that came back", async () => {
		const { ada, phone, mac } = await household();
		await ada.remove({ device: phone.id });

		const alarm = async () =>
			runInDurableObject(ada.stub(), async (_store, { storage }) => storage.getAlarm());

		expect(await alarm()).toBeNull();

		const line = await mac.connect();
		await line.take();
		await line.take();
		moveOn(ada.store, 50_000);
		const again = await mac.connect();
		await again.take();
		await again.take();
		await after(ada, 50);
		await isQuiet(again);
	});
});

const tunnelOf = async (mac: Mac): Promise<Tunnel> => (await mac.call("GET", "/tunnel")).json();

/** Ada's Mac, connected, as it is told that its tunnel is ready. */
const told = async () => {
	const { ada, device, mac, phone } = await household();
	const line = await mac.connect();
	await line.take();
	expect((await mac.call("POST", "/tunnel")).status).toBe(202);
	expect(await line.take()).toEqual(TUNNEL);

	return { ada, device, mac, line, phone };
};

describe("a `tunnel` that a connected Mac doesn't answer", () => {
	it("ends the connection after a minute, and comes on the next, until the Mac has asked", async () => {
		const log = logged();
		const { ada, mac, line } = await told();
		await after(ada, 59);
		await isQuiet(line);
		await after(ada, 1.5);
		expect(await line.closed).toBe(1011);
		expect(log.lines()).toHaveLength(1);

		const again = await mac.connect();
		await again.take();
		expect(await again.take()).toEqual(TUNNEL);
		await evictDurableObject(ada.stub());
		await after(ada, 60.5);
		expect(await again.closed).toBe(1011);
		expect(log.lines()).toHaveLength(1);
		log.end();

		const third = await mac.connect();
		await third.take();
		expect(await third.take()).toEqual(TUNNEL);
		expect(await tunnelOf(mac)).toMatchObject({ status: "ready" });
		await after(ada, 120);
		await isQuiet(third);
	});

	it("comes on the next connection too where it was a stop's, which left no tunnel", async () => {
		const { ada, mac, line } = await told();
		await tunnelOf(mac);
		await ada.stop();
		// Lost on its way, as nobody here takes it.
		await after(ada, 61);
		expect(await line.closed).toBe(1011);

		const again = await mac.connect();
		await again.take();
		expect(await again.take()).toEqual(TUNNEL);
		expect(await refusal(await mac.call("GET", "/tunnel"))).toBe("403 tunnel.stopped");

		// Once it has asked, there is nothing more to say.
		const third = await mac.connect();
		await third.take();
		await after(ada, 120);
		await isQuiet(third);
	});

	it("isn't hidden by removals that go on being answered", async () => {
		const { ada, mac, line } = await told();
		await removalsOf(ada, 6);
		const { next, answer } = await answering(mac, line);

		for (let n = 0; n < 5; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another, on one connection
			await after(ada, 11);
			// oxlint-disable-next-line no-await-in-loop -- as above
			await answer(await next());
		}

		isOpen(line);
		await after(ada, 6);
		expect(await line.closed).toBe(1011);
	});

	it("gives a removal no time either", async () => {
		const { ada, mac, line, phone } = await told();
		await ada.remove({ device: phone.id });
		removalIn(await line.take());
		await after(ada, 50);
		await tunnelOf(mac);
		await after(ada, 11);
		expect(await line.closed).toBe(1011);
	});

	it("is answered by the Mac's asking, though that is refused", async () => {
		const { ada, mac, line } = await told();
		CLOUD.down = true;
		expect(await refusal(await mac.call("GET", "/tunnel"))).toBe("503 retry_later");
		await after(ada, 120);
		await isQuiet(line);
		CLOUD.down = false;

		await ada.stop();
		expect(await line.take()).toEqual(TUNNEL);
		expect(await refusal(await mac.call("GET", "/tunnel"))).toBe("403 tunnel.stopped");
		await after(ada, 120);
		await isQuiet(line);

		await ada.lift();
		expect(await line.take()).toEqual(TUNNEL);
		expect((await mac.call("POST", "/tunnel")).status).toBe(202);
		// The store's time is ahead of the platform's here, which would run this minutes from now.
		await ada.alarm();
		expect(await line.take()).toEqual(TUNNEL);
		await ada.stop();
		expect(await line.take()).toEqual(TUNNEL);
		await ada.lift();
		expect(await line.take()).toEqual(TUNNEL);
		expect(await refusal(await mac.call("GET", "/tunnel"))).toBe("404 tunnel.not_found");
		await after(ada, 120);
		await isQuiet(line);
	});

	it("is answered though every other call of the Mac's is one too many, and never uses up its connection", async () => {
		const { ada, device, mac, line } = await told();
		LIMITED.add(`calls ${device.id}`);

		for (const [method, path] of [
			["GET", "/macs"],
			["POST", "/tunnel"],
			["DELETE", "/tunnel"],
			["POST", "/tunnel/replace"],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await refusal(await mac.call(method, path)), path).toBe("429 rate.limited");
		}

		expect(await tunnelOf(mac)).toMatchObject({ status: "ready" });
		await after(ada, 120);
		await isQuiet(line);

		LIMITED.add(`tunnel ${device.id}`);
		expect(await refusal(await mac.call("GET", "/tunnel"))).toBe("429 rate.limited");
		expect(await refusal(await mac.call("DELETE", "/tunnel"))).toBe("429 rate.limited");
		expect(await (await mac.connect()).take()).toMatchObject({ type: "seen" });
	});
});

describe("a Mac that connects again just as it is found to be late", () => {
	it("keeps its new connection, whenever between the two that comes", async () => {
		const warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const { ada, device, mac } = await household();
		const other = await ada.add("mac", "Work Mac");
		const lines = [await mac.connect(), await macOn(ada, other).connect()];
		await ada.remove({ device: b64u(randomBytes(32)) });

		const lost = new Array<number>();

		for (let turns = 0; turns < 60; turns += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one race after another
			await runInDurableObject(ada.stub(), (_store, { storage }) => {
				storage.sql.exec("UPDATE orders SET sent_at = 1, place = 1");
			});

			// oxlint-disable-next-line no-await-in-loop -- as above
			const isKept = await inside(ada, async ({ take, rows }) => {
				const cutting = take(cutOffLate(Date.now()));

				for (let turn = 0; turn < turns; turn += 1) {
					// oxlint-disable-next-line no-await-in-loop -- so many turns later
					await Promise.resolve();
				}

				const by = { key: "", nonce: "n", created: Date.now() };
				await Promise.all([cutting, take(openLive(device.id, by, Date.now()))]);

				return (rows()["orders"] ?? []).some(
					(row) =>
						"mac" in row && row.mac === device.id && "sent_at" in row && row.sent_at !== null,
				);
			});

			if (!isKept) {
				lost.push(turns);
			}
		}

		warnings.mockRestore();
		expect(lost).toEqual([]);

		for (const line of lines) {
			line.socket.close();
		}
	});
});
