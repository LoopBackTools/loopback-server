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

		expect(mac.listed).toEqual([]);
		expect(await soon(phone.reach(mac))).toHaveProperty("why");

		const { devices, removals } = await ada.devices();
		expect(devices.map(({ id }) => id)).not.toContain(phone.device.id);
		expect(removals.map(({ answer }) => answer?.out.length)).toEqual([1, 1]);
	});
});
