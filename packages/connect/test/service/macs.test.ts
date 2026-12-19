import { describe, expect, it } from "vitest";
import type { OtherMacs } from "../../src/contract/index.ts";
import { macOn, newPerson, refusal } from "./service.ts";

/** Ada, with a phone and two Macs, the second of which has an address and is awake. */
const household = async () => {
	const ada = newPerson();
	const study = await ada.add("mac", "Study Mac");
	const work = await ada.add("mac", "Work Mac");
	const phone = await ada.add("phone", "Her phone");
	const address = "https://work.example.com";
	await macOn(ada, work).call("PUT", "/address", { way: "your-address", address });
	const line = await macOn(ada, work).connect();
	await line.take();
	const seen = await macOn(ada, work).seen(1);
	line.say({ type: "state", doing: "awake", version: "1.2.3", address, seen });
	await line.take();

	return { ada, study, work, phone, address };
};

describe("a Mac that asks where the others are", () => {
	it("is told each other Mac's id, address and whether it can be reached, and nothing else", async () => {
		const { ada, study, work, phone, address } = await household();
		const response = await macOn(ada, study).call("GET", "/macs");
		const text = await response.clone().text();
		const { macs }: OtherMacs = await response.json();

		expect(macs).toEqual([
			{ id: work.id, presence: "online", address, lastSeen: expect.any(String) },
		]);

		for (const hidden of [phone.id, phone.name, work.name, study.id, "1.2.3"]) {
			expect(text).not.toContain(hidden);
		}

		// The other way round, the first has no address and was never heard from.
		expect(await (await macOn(ada, work).call("GET", "/macs")).json()).toEqual({
			macs: [{ id: study.id, presence: "offline" }],
		});
	});

	it("is never told of another person's", async () => {
		const { study, work } = await household();
		const bob = newPerson();
		const his = await bob.add("mac", "Bob's Mac");

		expect(await (await macOn(bob, his).call("GET", "/macs")).json()).toEqual({ macs: [] });

		for (const hers of [study, work]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await refusal(await macOn(bob, hers).call("GET", "/macs"))).toBe("401 mac.unknown");
		}
	});

	it("is told of none that was removed, though another has still to answer, and may not ask once it is", async () => {
		const { ada, study, work } = await household();
		const third = await ada.add("mac", "A Mac that is off");
		await ada.remove({ device: work.id });

		expect((await ada.devices()).devices.find(({ id }) => id === work.id)?.leaving).toBe(true);
		expect(await (await macOn(ada, study).call("GET", "/macs")).json()).toEqual({
			macs: [{ id: third.id, presence: "offline" }],
		});
		expect(await refusal(await macOn(ada, work).call("GET", "/macs"))).toBe("401 mac.unknown");
	});
});

describe("a Mac's address", () => {
	it("is told to the person's apps, and not to the web", async () => {
		const { ada, work, address } = await household();
		const web = await (await ada.ask("GET", "/devices", undefined, true)).text();

		expect((await ada.devices()).devices.find(({ id }) => id === work.id)?.mac?.address).toBe(
			address,
		);
		expect(web).toContain(work.id);
		expect(web).not.toContain("work.example.com");
	});
});
