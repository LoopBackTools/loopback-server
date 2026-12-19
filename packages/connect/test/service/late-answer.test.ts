// A Mac and a phone written from the contract alone, over the real edge and store, with a network that can
// keep back what one of them says.
import { describe, expect, it } from "vitest";
import { macAt, newPhone, pair, soon } from "../devices/household.ts";
import { Time } from "../devices/lines.ts";
import type { Heard, Line, Service } from "../devices/lines.ts";
import { through } from "../devices/through.ts";
import { newPerson, until } from "./service.ts";

/** A service whose newest line to a Mac is in the test's hands: what is said on it, or heard, can be kept back. */
const keptBack = (service: Service) => {
	const kept: Array<string> = [];
	const net = { asked: 0, says: false, hears: false, kept, land: () => {}, cut: () => {} };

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
				const heard = await Promise.race([line.next(), gone.promise]);

				return net.hears && "said" in heard ? gone.promise : heard;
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
			(await ada.devices()).removals.some(({ answer }) => answer !== undefined),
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
				removals.every(({ answer }) => answer !== undefined)
			);
		});

		expect(mac.listed).toEqual([]);
		expect(await soon(phone.reach(mac))).toHaveProperty("why");

		const { devices, removals } = await ada.devices();
		expect(devices.map(({ id }) => id)).not.toContain(phone.device.id);
		expect(removals.map(({ answer }) => answer?.out.length)).toEqual([1, 1]);
	});
});

/** A Mac at the real service, and a phone that is registered and on no list yet. */
const meeting = async () => {
	const ada = newPerson();
	const time = new Time();
	const { service } = keptBack(through(ada));
	const { mac } = await macAt(service, time);
	await mac.turnOn();
	await until(async () => mac.storage.read()?.expecting === undefined);
	const phone = await newPhone(service, time);
	await ada.register(phone.device);

	return { ada, mac, phone };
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

	it("stays out at whatever moment that is, unless it was approved anew after that", async () => {
		const ended = [];

		for (let wait = 0; wait < 24; wait += 2) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const { ada, mac, phone } = await meeting();
			const fresh = mac.freshNumber.bind(mac);
			let carriedOut = 0;

			mac.freshNumber = () => {
				carriedOut = mac.carriedOut.length;

				return fresh();
			};

			const pairing = Promise.allSettled([pair(mac, phone, [mac])]);
			// oxlint-disable-next-line no-await-in-loop -- as above
			await new Promise((resolve) => {
				setTimeout(resolve, wait);
			});
			// oxlint-disable-next-line no-await-in-loop -- as above
			await ada.remove({ device: phone.device.id });
			// oxlint-disable-next-line no-await-in-loop -- as above
			await until(async () =>
				(await ada.devices()).removals.every(({ answer }) => answer !== undefined),
			);
			// oxlint-disable-next-line no-await-in-loop -- as above
			await soon(pairing);
			ended.push(mac.listed.length === 0 || carriedOut === mac.carriedOut.length);
		}

		expect(ended).toEqual(ended.map(() => true));
	});
});
