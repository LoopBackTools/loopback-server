// A Mac and a phone written from the contract alone, over the real edge and store, with a network that can
// keep back what one of them says.
import { describe, expect, it, vi } from "vitest";
import { macAt, newPhone, pair, soon } from "../devices/household.ts";
import { Time } from "../devices/lines.ts";
import type { Heard, Line, Service } from "../devices/lines.ts";
import { through } from "../devices/through.ts";
import { newPerson, until } from "./service.ts";

/** A service whose newest line to a Mac is in the test's hands: what is said on it, or heard, can be kept back. */
const keptBack = (service: Service) => {
	const kept: Array<string> = [];
	const heard: Array<string> = [];
	const net = { asked: 0, says: false, hears: false, kept, heard, land: () => {}, cut: () => {} };

	const live: Service["live"] = async (...call) => {
		net.asked += 1;
		const called = await service.live(...call);

		if (!("line" in called)) {
			return called;
		}

		const { line } = called;
		const gone = Promise.withResolvers<Heard>();

		net.land = () => {
			for (const text of kept.splice(0)) {
				line.say(text);
			}
		};

		net.cut = () => {
			line.close();
			gone.resolve({ closed: 1006 });
		};

		const mine: Line = {
			say: (text) => {
				if (net.says && text !== "ping") {
					kept.push(text);
				} else {
					line.say(text);
				}
			},
			next: async () => {
				const next = await Promise.race([line.next(), gone.promise]);

				if (net.hears && "said" in next) {
					return gone.promise;
				}

				if ("said" in next) {
					heard.push(next.said);
				}

				return next;
			},
			close: (code) => {
				line.close(code);
			},
		};

		return { line: mine };
	};

	return { net, service: { ...service, live } };
};

describe("a late answer to a removal", () => {
	it("never finishes a newer one, so a phone that was added back in between and removed again stays out", async () => {
		const ada = newPerson();
		const time = new Time();
		const { net, service } = keptBack(through(ada));
		const { mac } = await macAt(service, time);
		await mac.turnOn();
		await until(async () => mac.storage.read()?.expecting === undefined);
		const phone = await newPhone(service, time);
		await ada.register(phone.device);
		await pair(mac, phone, [mac]);
		expect(mac.listed).toHaveLength(1);

		// The Mac carries out the first, and its answer is kept back.
		net.says = true;
		await ada.remove({ device: phone.device.id });
		await until(
			async () => mac.listed.length === 0 && net.kept.some((text) => text.includes('"removed"')),
		);

		// The person adds the phone back, and then removes it again, of which the Mac hears nothing.
		await ada.register(phone.device);
		await pair(mac, phone, [mac]);
		expect(mac.listed).toHaveLength(1);
		net.hears = true;
		await ada.remove({ device: phone.device.id });

		net.land();
		await until(async () =>
			(await ada.devices()).removals.some(({ finished }) => finished !== undefined),
		);
		const { asked } = net;
		net.cut();
		net.says = false;
		net.hears = false;

		// It finds its line gone, and asks the service again on a new one. Its clock moves on only until it
		// asks: while the real service answers, as slowly as it may here, no time goes by for the Mac.
		await until(async () => mac.door !== "open");
		await until(async () => {
			if (net.asked === asked) {
				time.pass(1000);
			}

			return net.asked > asked;
		});
		await until(async () => mac.door === "open");

		// The door opens once the order is stored, which can be before the service has heard its answer.
		await until(async () => {
			const { devices, removals } = await ada.devices();

			return (
				devices.every(({ id }) => id !== phone.device.id) &&
				removals.length === 2 &&
				removals.every(({ finished }) => finished !== undefined)
			);
		});

		expect(mac.listed).toEqual([]);
		expect(await soon(phone.reach(mac))).toHaveProperty("why");

		const { devices, removals } = await ada.devices();
		expect(devices.map(({ id }) => id)).not.toContain(phone.device.id);
		expect(removals.map(({ finished }) => finished?.out)).toEqual([1, 1]);
	});
});

/** A Mac at the real service, and a phone that is registered and on no list yet. */
const meeting = async () => {
	const ada = newPerson();
	const time = new Time();
	const { net, service } = keptBack(through(ada));
	const { mac } = await macAt(service, time);
	await mac.turnOn();
	await until(async () => mac.storage.read()?.expecting === undefined);
	const phone = await newPhone(service, time);
	await ada.register(phone.device);

	return { ada, net, mac, phone };
};

/**
 * A pairing that stands still at one of its signatures, checks and hashes, counted from when the Mac gave out its
 * number and up to when it lists the phone, until the Mac has heard that the phone is removed. How many
 * the Mac lists after that.
 */
const removedAt = async (moment: number) => {
	const { ada, net, mac, phone } = await meeting();
	const { subtle } = crypto;
	const sign = subtle.sign.bind(subtle);
	const verify = subtle.verify.bind(subtle);
	const digest = subtle.digest.bind(subtle);
	const fresh = mac.freshNumber.bind(mac);
	let isGiven = false;
	let isReached = false;
	let step = 0;

	mac.freshNumber = () => {
		isGiven = true;

		return fresh();
	};

	const stand = async () => {
		step += isGiven && mac.listed.length === 0 ? 1 : 0;

		if (step === moment && !isReached) {
			isReached = true;
			await ada.remove({ device: phone.device.id });
			await until(async () => net.heard.some((text) => text.includes('"removal"')));
		}
	};

	const spies = [
		vi.spyOn(subtle, "sign").mockImplementation(async (...asked) => {
			await stand();

			return sign(...asked);
		}),
		vi.spyOn(subtle, "verify").mockImplementation(async (...asked) => {
			await stand();

			return verify(...asked);
		}),
		vi.spyOn(subtle, "digest").mockImplementation(async (...asked) => {
			await stand();

			return digest(...asked);
		}),
	];

	await Promise.allSettled([pair(mac, phone, [mac])]);

	for (const spy of spies) {
		spy.mockRestore();
	}

	await until(async () =>
		(await ada.devices()).removals.every(({ finished }) => finished !== undefined),
	);

	return { isReached, listed: mac.listed.length };
};

describe("a phone that is removed while it's being added", () => {
	it("stays out, though it was removed only as its approval was about to reach the Mac", async () => {
		const { ada, mac, phone } = await meeting();
		const approve = mac.approve.bind(mac);

		// The Mac gave out the number, and then heard the removal before it heard the approval.
		mac.approve = async (asked) => {
			await ada.remove({ device: phone.device.id });
			await until(async () => mac.carriedOut.length === 1);

			return approve(asked);
		};

		await Promise.allSettled([pair(mac, phone, [mac])]);
		expect(mac.carriedOut).toHaveLength(1);
		expect(mac.listed).toEqual([]);
		expect(await soon(phone.reach(mac))).toHaveProperty("why");
	});

	it("stays out, whichever signature, check or hash of the pairing the Mac hears of it at", async () => {
		const listed = [];
		let round = await removedAt(1);

		while (round.isReached) {
			listed.push(round.listed);
			// oxlint-disable-next-line no-await-in-loop -- one after another
			round = await removedAt(listed.length + 1);
		}

		expect(listed.length).toBeGreaterThan(5);
		expect(listed).toEqual(listed.map(() => 0));

		// The pairing has no more steps than those, so nothing was removed in the last round.
		expect(round.listed).toBe(1);
		// A whole pairing for each step: up to 18 seconds on a busy machine.
	}, 60_000);
});
