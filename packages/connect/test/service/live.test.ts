import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import type { MacDoing, Seen, ToMac } from "../../src/contract/index.ts";
import { DIAL_HEADER, Dialling } from "../../src/store/calls.ts";
import type { Called } from "../../src/store/calls.ts";
import { machineOf } from "../devices/device.ts";
import { askedIn } from "../devices/signed.ts";
import type { Removing } from "../devices/signed.ts";
import type { Device } from "../devices/device.ts";
import { b64u, newKey, randomBytes } from "../devices/keys.ts";
import { askedAt, comesLate, moveOn } from "./clock.ts";
import {
	failingAt,
	fetchIt,
	listen,
	macOn,
	newPerson,
	nextDealtWith,
	refusal,
	rowsOf,
	signed,
	stranger,
	until,
} from "./service.ts";
import type { Person } from "./service.ts";
import { HELD } from "./worker.ts";

/** The removal a Mac was sent, to answer it. */
const askedOf = (message: ToMac): Removing => {
	if (message.type !== "removal") {
		throw new Error(`Not a removal: ${message.type}`);
	}

	return askedIn(message);
};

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

/** The code a connection's Close is answered with, or that none came within five seconds of listening. */
const answered = (closed: Promise<number>) =>
	Promise.race([
		closed,
		new Promise<"unanswered">((resolve) => {
			setTimeout(() => resolve("unanswered"), 5000);
		}),
	]);

/** Ada, with a Mac whose connection has had its first `seen` read. */
const connected = async () => {
	const ada = newPerson();
	const device = await ada.add("mac", "Study Mac");
	const mac = macOn(ada, device);
	const line = await mac.connect();

	expect(await line.take()).toEqual({ type: "seen", waiting: [] });

	return { ada, device, mac, line };
};

/** Opens a Mac's connection at the store itself, by a call made when `called` says. */
const openedBy = async (person: Person, mac: Device, called: Called, nonce: string) =>
	person.stub().fetch(
		new Request("https://store/", {
			headers: {
				Upgrade: "websocket",
				[DIAL_HEADER]: Schema.encodeSync(Dialling)({
					dial: {
						to: "live",
						by: { key: machineOf(mac).id, nonce, created: called.signed },
						taken: called.taken,
					},
					calling: {},
				}),
			},
		}),
	);

describe("a Mac's connection", () => {
	it("starts with the last `seen`, and `state` is kept and answered with the one before it", async () => {
		const { ada, device, mac, line } = await connected();
		const first = await mac.seen(1);
		const second = await mac.seen(2);
		const address = { way: "your-address", address: "https://old.example.com" };
		expect((await mac.call("PUT", "/address", address)).status).toBe(204);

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

		expect(await again.take()).toEqual({ type: "seen", seen: second, waiting: [] });
	});

	it("keeps no `seen` that is lower, not the Mac's own, or that doesn't name the one held", async () => {
		const { mac, line } = await connected();
		const ours = await mac.seen(5);
		line.say(state(ours));
		await line.take();

		const another = await newKey();

		for (const [what, seen, held] of [
			["a lower number", await mac.seen(4), ours.print],
			["the same number, another print", await mac.seen(5), ours.print],
			["another's signature", await mac.seen(6, undefined, another), ours.print],
			["another print named", await mac.seen(6), (await mac.seen(1)).print],
			["ours named as empty", await mac.seen(6), undefined],
		] as const) {
			line.say(state(seen, held));
			// oxlint-disable-next-line no-await-in-loop -- one after another, on one connection
			expect(await line.take(), what).toEqual({ type: "seen", seen: ours });
		}

		const again = await mac.connect();

		expect(await again.take()).toEqual({ type: "seen", seen: ours, waiting: [] });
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

		expect(await again.take()).toEqual({ type: "seen", seen: real, waiting: [] });
		expect(JSON.stringify(await ada.everything())).not.toContain(strayed.print);
	});

	it("is heard to its end: a `state` said just before the Mac closes it is kept", async () => {
		const { ada, mac, line } = await connected();
		const last = await mac.seen(3);
		line.say(state(last));
		line.socket.close(1000);

		await expect.poll(async () => JSON.stringify(await ada.everything())).toContain(last.print);
	});

	it("is answered with a Close of 1000 where the Mac closes it with no code, and with 4000 where it closes it with 4000", async () => {
		const silent = await connected();
		const own = await connected();
		const silentAnswer = answered(silent.line.closed);
		const ownAnswer = answered(own.line.closed);

		// A Close with no code arrives as 1005, which no endpoint may send back.
		silent.line.socket.close();
		own.line.socket.close(4000, "The Mac's own.");

		expect(await silentAnswer).toBe(1000);
		expect(await ownAnswer).toBe(4000);
	});

	it("is closed with 1011 where it refuses a message while open, and the refusal is logged", async () => {
		const { ada, mac, line } = await connected();
		// The store's end of the connection refuses the next message, as the platform refuses one too large.
		await runInDurableObject(ada.stub(), (_store, held) => {
			for (const socket of held.getWebSockets()) {
				socket.send = () => {
					throw new TypeError("The message is too large.");
				};
			}
		});
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

		try {
			const answer = answered(line.closed);
			line.say(state(await mac.seen(1)));

			expect(await answer).toBe(1011);

			const refused = logged.mock.calls.filter(([written]) => {
				const read: { event?: unknown } | undefined = written;

				return read?.event === "connect.frame_refused";
			});

			expect(refused).toEqual([
				[
					expect.objectContaining({
						message: "A socket refused a message, so it's closed",
						"exception.type": "TypeError",
					}),
				],
			]);
			expect(JSON.stringify(refused)).not.toContain("The message is too large.");
		} finally {
			logged.mockRestore();
		}
	});

	it("takes 120 messages a minute, and is then closed with 4009 until it is opened again", async () => {
		const warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const { ada, mac, line } = await connected();
		const seen = await mac.seen(1);

		const says120 = async () => {
			for (let n = 0; n < 120; n += 1) {
				line.say(state(seen));
			}

			for (let n = 0; n < 120; n += 1) {
				// oxlint-disable-next-line no-await-in-loop -- each answer in turn
				expect(await line.take()).toMatchObject({ type: "seen" });
			}
		};

		await says120();
		// A minute on, it may say as many again.
		moveOn(ada.store, 60_000);
		await says120();

		// As one that talks in a loop would, which has said more before it hears that it was closed.
		for (let n = 0; n < 50; n += 1) {
			line.say(state(seen));
		}

		expect(await line.closed).toBe(4009);

		const again = await mac.connect();
		await again.take();
		again.say(state(seen));
		expect(await again.take()).toMatchObject({ type: "seen" });

		// That was taken after all of the others, as each is in its turn.
		const lines = warnings.mock.calls
			.map((each) => JSON.stringify(each))
			.filter((each) => each.includes("connect.said_too_much"));

		warnings.mockRestore();
		expect(lines).toHaveLength(1);
		expect(lines[0]).not.toContain("Study Mac");
	});

	it("takes any number of answers to the removals it was sent, and counts one said again", async () => {
		const { ada, device, mac, line } = await connected();
		let held: Seen | undefined;
		let last = {};

		const asked = async () => {
			await ada.remove({ mac: device.id, device: stranger() });
			const message = await line.take();

			return askedOf(message);
		};

		for (let n = 0; n < 130; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another: 50 may wait at once
			const removal = await asked();
			// oxlint-disable-next-line no-await-in-loop -- as above
			const seen = await mac.seen(n);

			last = {
				type: "removed",
				...removal,
				out: [],
				seen,
				...(held !== undefined && { held: held.print }),
				// oxlint-disable-next-line no-await-in-loop -- as above
				signature: await mac.removed(removal, [], seen),
			};
			line.say(last);
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await line.take()).toMatchObject({ type: "seen" });
			held = seen;
		}

		// As one caught in a loop would: the answer to an order it has already finished.
		for (let n = 0; n < 121; n += 1) {
			line.say(last);
		}

		expect(await line.closed).toBe(4009);
	});

	it("takes an answer for each time it was sent one removal, however often that was pressed", async () => {
		const { ada, mac, line } = await connected();
		const phone = await ada.add("phone", "Stolen phone");
		const seen = await mac.seen(1);
		line.say(state(seen));
		await line.take();

		// 130 in a minute, as somebody who holds the phone might, where a Mac may say 120 unasked.
		for (let n = 0; n < 130; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await ada.remove({ device: phone.id });
		}

		for (let n = 0; n < 130; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- as above
			const message = await line.take();

			if (message.type !== "removal") {
				throw new Error(`Not a removal: ${message.type}`);
			}

			// oxlint-disable-next-line no-await-in-loop -- as above
			const signature = await mac.removed(message, [], seen);
			line.say({
				type: "removed",
				...askedIn(message),
				out: [],
				seen,
				held: seen.print,
				signature,
			});
		}

		line.say(state(seen, seen.print));

		for (let n = 0; n < 131; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- each answer in turn
			expect(await line.take()).toEqual({ type: "seen", seen });
		}
	});

	it("takes the answers to a removal that it sends again, and counts none of them", async () => {
		const { ada, mac, line } = await connected();
		const phone = await ada.add("phone", "Phone");
		const seen = await mac.seen(5);

		// All but one of what it may say unasked in a minute.
		for (let n = 0; n < 119; n += 1) {
			line.say(state(seen));
			// oxlint-disable-next-line no-await-in-loop -- each answer in turn
			await line.take();
		}

		await ada.remove({ device: phone.id });
		const removal = await line.take();
		const asked = askedOf(removal);
		const old = await mac.seen(4);
		const signature = await mac.removed(asked, [], old);

		// Beside an old list none of them finishes it, so it is sent again after each, 5 times at most.
		for (let n = 0; n < 6; n += 1) {
			line.say({ type: "removed", ...asked, out: [], seen: old, signature });
			// oxlint-disable-next-line no-await-in-loop -- as above
			const heard = [await line.take(), ...(n < 5 ? [await line.take()] : [])];

			expect(heard).toEqual([{ type: "seen", seen }, ...(n < 5 ? [removal] : [])]);
		}

		line.say(state(seen));
		expect(await line.take()).toEqual({ type: "seen", seen });
		line.say(state(seen));
		expect(await line.closed).toBe(4009);
	});

	it("owes an answer only for what it was sent on the connection it has", async () => {
		const ada = newPerson();
		const mac = macOn(ada, await ada.add("mac", "Study Mac"));
		const phone = await ada.add("phone", "Phone");
		await ada.remove({ device: phone.id });

		const sentIt = async () => {
			const line = await mac.connect();
			const first = await line.take();
			const asked = askedOf(await line.take());
			expect(first).toEqual({ type: "seen", waiting: [asked.order] });

			return { line, asked };
		};

		// It is sent it on three connections, and answers on the last.
		await sentIt();
		await sentIt();
		const { line, asked } = await sentIt();
		const seen = await mac.seen(1);
		const signature = await mac.removed(asked, [], seen);
		const answer = { type: "removed", ...asked, out: [], seen, signature };
		line.say(answer);
		expect(await line.take()).toEqual({ type: "seen" });

		// So it may say 120 more, and not one for each earlier connection as well.
		for (let n = 0; n < 120; n += 1) {
			line.say({ ...answer, held: seen.print });
			// oxlint-disable-next-line no-await-in-loop -- each answer in turn
			expect(await line.take()).toEqual({ type: "seen", seen });
		}

		line.say({ ...answer, held: seen.print });
		expect(await Promise.race([line.closed, line.take()])).toBe(4009);
	});

	it("says its version in text that every reader can read", async () => {
		const { ada, device, mac, line } = await connected();
		line.say({ ...state(await mac.seen(1)), version: "\ud800" });
		await line.take();

		expect((await macIn(ada, device.id))?.version?.isWellFormed()).toBe(true);
	});

	it("is closed by an answer whose `seen` isn't signed, though the answer over it is", async () => {
		const { ada, mac, line } = await connected();
		const phone = await ada.add("phone", "Phone");
		await ada.remove({ device: phone.id });
		const message = await line.take();
		const seen = { ...(await mac.seen(1)), sig: b64u(randomBytes(64)) };
		const asked = askedOf(message);
		const signature = await mac.removed(asked, [], seen);
		line.say({ type: "removed", ...asked, out: [], seen, signature });

		expect(await line.closed).toBe(4005);
		expect((await ada.devices()).removals[0]?.finished).toBeUndefined();
		expect(await (await mac.connect()).take()).toEqual({ type: "seen", waiting: [asked.order] });
	});

	it.each<[string, (home: Awaited<ReturnType<typeof connected>>) => Promise<void>]>([
		[
			"it says something",
			async ({ mac, line }) => {
				line.say(state(await mac.seen(1)));
			},
		],
		[
			"its Mac connects again",
			async ({ mac }) => {
				await mac.connect();
			},
		],
		[
			"its Mac is removed",
			async ({ ada, device }) => {
				await ada.remove({ device: device.id });
			},
		],
		[
			"a removal is to be sent on it",
			async ({ ada, device }) => {
				await ada.remove({ mac: device.id, device: stranger() });
			},
		],
	])(
		"is closed, where other code of ours opened it and we can't read whose it is, as %s",
		async (_when, finds) => {
			const home = await connected();
			await runInDurableObject(home.ada.stub(), (_store, storeState) => {
				for (const socket of storeState.getWebSockets()) {
					socket.serializeAttachment({ signed: 1, taken: 1 });
				}
			});

			await finds(home);
			expect(await home.line.closed).toBe(1011);
		},
	);

	it("is closed where the store fails on what it said, so that its Mac says it again", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const ended = new Set<string>();
		let isWhole = false;

		for (let at = 1; !isWhole; at += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one statement at a time
			const { ada, mac, line } = await connected();
			// oxlint-disable-next-line no-await-in-loop -- as above
			const phone = await ada.add("phone", "Phone");
			// oxlint-disable-next-line no-await-in-loop -- as above
			await ada.remove({ device: phone.id });
			// oxlint-disable-next-line no-await-in-loop -- as above
			const message = await line.take();
			const asked = askedOf(message);
			// oxlint-disable-next-line no-await-in-loop -- as above
			const seen = await mac.seen(1);
			// oxlint-disable-next-line no-await-in-loop -- as above
			const signature = await mac.removed(asked, [], seen);

			// oxlint-disable-next-line no-await-in-loop -- as above
			const failed = await failingAt(ada, at, async () => {
				const { dealtWith } = await nextDealtWith(ada);
				line.say({ type: "removed", ...asked, out: [], seen, signature });
				await dealtWith;
			});

			isWhole = failed === undefined;

			if (!isWhole) {
				// oxlint-disable-next-line no-await-in-loop -- as above
				const { removals } = await ada.devices();

				// oxlint-disable-next-line no-await-in-loop -- as above
				const came = await Promise.race([
					line.closed.then(String),
					line.take().then(({ type }) => type),
				]);

				ended.add(`${came}, ${removals[0]?.finished === undefined ? "waits" : "finished"}`);
			}
		}

		errors.mockRestore();
		// Where only the alarm can't be set for what is due, the answer counts, and the alarm comes in a minute.
		expect([...ended].toSorted()).toEqual(["1011, waits", "seen, finished"]);
	});

	it("stays when a call the edge gave up on reaches the store late, which changes nothing", async () => {
		const ada = newPerson();
		const mac = macOn(ada, await ada.add("mac", "Study Mac"));
		const lost = await ada.add("phone", "Lost phone");
		const sold = await ada.add("phone", "Sold phone");
		await mac.call("POST", "/tunnel");
		await expect
			.poll(async () => (await mac.call("GET", "/tunnel")).json())
			.toMatchObject({ status: "ready" });
		const { orders } = await ada.remove({ device: lost.id });
		const held: Array<Request> = [];
		HELD.set(ada.store, held);
		expect(await refusal(await mac.open())).toBe("503 retry_later");
		HELD.delete(ada.store);

		const next = await mac.connect();
		expect(await next.take()).toEqual({ type: "seen", waiting: orders.map(({ id }) => id) });
		expect(await next.take()).toMatchObject({ type: "removal", device: lost.id });

		// All but the number of the late call itself, which is used up.
		const kept = async () => (await ada.everything()).filter(({ table }) => table !== "nonces");

		// As after an answer that didn't finish the removal, so a connection that begins would count afresh.
		await runInDurableObject(ada.stub(), (_, { storage }) => {
			storage.sql.exec("UPDATE orders SET again = 2");
		});
		const before = await kept();
		moveOn(ada.store, 1000);

		const [old] = held;
		const late = await ada.stub().fetch(old ?? "https://store/");
		expect(late.webSocket).toBeNull();
		expect(await late.json()).toMatchObject({ refused: { code: "retry_later" } });
		expect(await kept()).toEqual(before);

		await ada.remove({ device: sold.id });
		expect(await next.take()).toMatchObject({ type: "removal", device: sold.id });
		expect(next.socket.readyState).toBe(WebSocket.OPEN);
	});

	it("stays when a call signed earlier was held back, and is let through after it", async () => {
		const { ada, device, line } = await connected();
		const phone = await ada.add("phone", "Lost phone");

		const held = await signed(device, `/stores/${ada.store}/live`, {
			upgrade: true,
			at: Date.now() - 30_000,
		});

		expect(await refusal(await fetchIt(held))).toBe("503 retry_later");
		await ada.remove({ device: phone.id });
		expect(await line.take()).toMatchObject({ type: "removal", device: phone.id });
		expect(line.socket.readyState).toBe(WebSocket.OPEN);
	});

	it("is replaced by a call signed later, or in the same second and taken no earlier, after a sleep too", async () => {
		const { ada, device, line } = await connected();
		const soon = Date.now() + 30_000;
		const by = async (called: Called, nonce: string) => openedBy(ada, device, called, nonce);

		const first = listen(await by({ signed: soon, taken: soon }, "first"));
		expect(await line.closed).toBe(4004);
		const second = listen(await by({ signed: soon, taken: soon }, "second"));
		expect(await first.closed).toBe(4004);
		expect(await first.why).toBe("second");

		await evictDurableObject(ada.stub());

		for (const older of [
			{ signed: soon, taken: soon - 1 },
			{ signed: soon - 1000, taken: soon + 1 },
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect((await by(older, `older ${older.taken}`)).webSocket).toBeNull();
		}

		expect(second.socket.readyState).toBe(WebSocket.OPEN);
		const last = listen(await by({ signed: soon + 1000, taken: soon - 1 }, "last"));
		expect(await second.closed).toBe(4004);
		expect(await second.why).toBe("last");
		last.socket.close();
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

	it("leaves behind when it last pinged, also where the Mac hangs up at the moment the store does", async () => {
		const { ada, device, line } = await connected();
		const before = Date.now();
		await scheduler.wait(5);
		line.socket.send("ping");
		expect(await line.next()).toBe("pong");
		// The store closes it for the first, with the second on its way already.
		line.socket.send("{}");
		line.socket.close();

		await expect
			.poll(async () => (await rowsOf(ada))["macs"])
			.toMatchObject([{ device: device.id, heard_at: expect.toSatisfy((at) => at > before) }]);
	});
});

describe("whether a Mac can be reached", () => {
	it("is said by when its call was made, and not by when its store came to it", async () => {
		const { ada, device, mac, line } = await connected();
		line.say(state(await mac.seen(1)));
		await line.take();
		line.socket.close();
		moveOn(ada.store, 77_000);
		expect(await macIn(ada, device.id)).toMatchObject({ presence: "offline" });

		// The Mac gave up on it, and went to sleep without a word. The edge hangs up on it.
		const made = askedAt(ada.store);
		comesLate(ada.store, 50_000);
		const late = listen(await openedBy(ada, device, { signed: made, taken: made }, "late"));
		late.socket.close(1001, "This end stopped waiting.");
		moveOn(ada.store, 27_000);
		expect(await macIn(ada, device.id)).toMatchObject({ presence: "offline" });
	});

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

	it("is online while it does something we don't know, as a newer app may say, and stays connected", async () => {
		const { ada, device, mac, line } = await connected();
		const said = state(await mac.seen(1));
		line.say({ ...said, doing: "dreaming" });
		expect(await line.take()).toEqual({ type: "seen" });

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
