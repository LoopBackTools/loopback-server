import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, inject, it, onTestFinished } from "vitest";
import { newDevice, registrationOf } from "../devices/device.ts";
import { newSigner } from "../devices/allowed.ts";
import { Time } from "../devices/lines.ts";
import type { Called, Line, Service } from "../devices/lines.ts";
import { FIRST_CALL, Mac } from "../devices/mac.ts";
import { typeBoth } from "../devices/pairing.ts";
import { nextPass } from "../devices/stored.ts";
import { Phone } from "../devices/phone.ts";
import { bearer, opened, overNet } from "./over-net.ts";

const origin = inject("origin");
const { ada, bo, cy } = inject("people");

/** A Mac of the person's, registered, on, and with its door open. It reaches the service by `by`. */
const macOf = async (token: string, by = (service: Service): Service => service) => {
	const net = await overNet(origin, bearer(token));
	const time = new Time();
	const { shelf } = await newSigner();
	const device = await newDevice("mac", "Study Mac");
	const mac = new Mac({ device, service: by(net.service), time, shelf });
	time.pass(FIRST_CALL);

	expect(await mac.turnOn()).toBe("known");
	await expect.poll(() => mac.storage.read()?.expecting).toBeUndefined();

	const pass = nextPass(mac.storage.read()?.passes) ?? "";
	expect(pass).not.toBe("");

	return { ...net, time, mac, pass };
};

it("pairs a phone with a Mac, and takes it off again", async () => {
	const { mac, time, service, devices } = await macOf(ada.inbox);
	const phone = new Phone(await newDevice("phone", "iPhone"), service, time);

	expect(await phone.reach(mac)).toHaveProperty("why");
	expect(await service.register(await registrationOf(phone.device, service.store))).toEqual({
		done: true,
	});

	const holding = await mac.hold([mac]);
	await typeBoth(holding, await phone.join(holding.window));

	expect(mac.listed.map(({ id }) => id)).toEqual([phone.device.id]);
	expect(await phone.reach(mac)).toHaveProperty("visit");

	await service.remove(phone.device.id);
	await expect.poll(() => mac.listed).toEqual([]);
	await expect.poll(async () => (await devices()).removals[0]?.finished?.out).toBe(1);

	// Its door waits until the service has given back what it holds now, and lets nobody in meanwhile.
	const answers: Array<string> = [];
	await expect
		.poll(async () => {
			const came = await phone.reach(mac);
			answers.push("why" in came ? came.why : "let in");

			return answers.at(-1);
		})
		.toBe("not listed");
	expect(answers).not.toContain("let in");
	mac.stop();
});

it("says where a Mac is by each of the person's own ways, with no tunnel and no phone to tell", async () => {
	const { mac, pass, devices, byMac } = await macOf(bo.inbox);

	for (const [way, address] of [
		["your-address", "https://mac.example.com"],
		["your-account", "https://study-mac.example.net"],
	] as const) {
		// oxlint-disable-next-line no-await-in-loop -- one way after the other
		expect((await byMac(mac.device, pass, "PUT", "/address", { way, address })).status).toBe(204);

		// oxlint-disable-next-line no-await-in-loop -- as above
		expect((await devices()).devices).toMatchObject([{ id: mac.id, mac: { way, address } }]);
	}

	const tunnel = await byMac(mac.device, pass, "POST", "/tunnel");

	expect([tunnel.status, await tunnel.json()]).toEqual([
		409,
		expect.objectContaining({ code: "tunnel.unavailable" }),
	]);

	// Nobody is told, and the Mac isn't troubled with that.
	const waiting = { id: "a".repeat(32) };

	expect((await byMac(mac.device, pass, "POST", "/waiting", waiting)).status).toBe(202);
	expect((await byMac(mac.device, pass, "DELETE", `/waiting/${waiting.id}`)).status).toBe(204);
	mac.stop();
});

/** What a server in front of the service does with a call for a Mac's connection. */
type InFront = Parameters<typeof createServer>[1];

/** The address of a server that does that to every call, until the test is over. */
const inFront = async (does: InFront): Promise<string> => {
	const server = createServer({}, does);
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	onTestFinished(() => {
		server.close();
	});
	// SAFETY: a server that listens on a port of an address has both, as Node's own page says of `address()`.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Node types it for a pipe's name as well
	const { port } = server.address() as AddressInfo;

	return `http://127.0.0.1:${port}`;
};

/**
 * A Mac that the service has accepted, and whose line then drops. Each call after that goes to a server in
 * front instead, until it has had `calls` answers there, a second of its own time after another.
 */
const comesBackTo = async (does: InFront, calls: number) => {
	const front = await inFront(does);
	const answers: Array<Called> = [];
	let line: Line | undefined;
	let isDropped = false;

	const { mac, time } = await macOf(cy.inbox, (service) => ({
		...service,
		live: async (...call) => {
			if (isDropped) {
				const answer = await opened(front, {});
				answers.push(answer);

				return answer;
			}

			const called = await service.live(...call);

			if ("line" in called) {
				({ line } = called);
			}

			return called;
		},
	}));

	isDropped = true;
	line?.close();
	await expect
		.poll(
			() => {
				time.pass(1000);

				return answers.length;
			},
			{ interval: 5, timeout: 4000 },
		)
		.toBeGreaterThanOrEqual(calls);
	// Read while it runs: a Mac that has stopped has its door closed.
	const { door } = mac;
	mac.stop();

	return { door, answers };
};

describe("a Mac whose connection was lost, over a real socket", () => {
	// Six answers come within a minute, and silence opens a door after 10 seconds of it.
	it("keeps its door shut where each call is refused, as an answer is no silence", async () => {
		const { door, answers } = await comesBackTo((_, response) => {
			response.writeHead(429, { "Retry-After": "10", "Content-Type": "application/json" });
			response.end(JSON.stringify({ code: "request.rate_limited", message: "Too many requests." }));
		}, 6);

		expect(door).toBe("waiting");
		expect(answers[0]).toEqual({ status: 429, code: "", now: undefined });
	});

	it("opens it to the devices on its list where nothing answers", async () => {
		const { door, answers } = await comesBackTo((request) => {
			request.socket.destroy();
		}, 6);

		expect(door).toBe("open");
		expect(answers[0]).toEqual({ silent: true });
	});
});
