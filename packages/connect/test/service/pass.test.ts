import { afterEach, describe, expect, it, vi } from "vitest";
import type { Devices, Problem, Registered } from "../../src/contract/index.ts";
import { newDevice } from "../devices/device.ts";
import type { Device } from "../devices/device.ts";
import { reallyHome, restarted, soon } from "../devices/household.ts";
import { moveOn } from "./clock.ts";
import { newPassKey, passFor } from "./passes.ts";
import { fetchIt, listen, macOn, newPerson, refusal, send, signed, until } from "./service.ts";
import type { Person } from "./service.ts";
import { LIMITED, REACHED, SECRET } from "./worker.ts";

const FIRST = SECRET.key ?? "";

const DAY = 86_400_000;

afterEach(() => {
	SECRET.key = FIRST;
});

/** Every kind of call a Mac makes. */
const CALLS = [
	["GET", "/live", undefined],
	["GET", "/macs", undefined],
	["PUT", "/address", { way: "your-address", address: "https://a.example.com" }],
	["POST", "/tunnel", undefined],
	["GET", "/tunnel", undefined],
	["DELETE", "/tunnel", undefined],
	["POST", "/tunnel/replace", undefined],
	["POST", "/tunnel/move", undefined],
	["POST", "/waiting", { id: "a".repeat(32) }],
	["DELETE", `/waiting/${"a".repeat(32)}`, undefined],
] as const;

/** One of those calls, signed, with this pass or with none. */
const calling = async (
	store: string,
	device: Device,
	[method, path, body]: (typeof CALLS)[number],
	pass: string | false,
) =>
	signed(device, `/stores/${store}${path}`, {
		method,
		upgrade: path === "/live",
		pass,
		...(body !== undefined && { body: JSON.stringify(body) }),
	});

/** A text with its first letter another one, so it is still as long and in the same form. */
const oneLetterOff = (text: string) => `${text.startsWith("A") ? "B" : "A"}${text.slice(1)}`;

/** The same request, with a signature nobody's key made. */
const unsigned = (request: Request) => {
	const headers = new Headers(request.headers);
	headers.set("Signature", `connect=:${"A".repeat(6170)}==:`);

	return new Request(request, { headers });
};

/** What opening a Mac's connection with this pass brings first. */
const firstSeen = async (person: Person, device: Device, pass: string) => {
	const line = listen(
		await fetchIt(await signed(device, `/stores/${person.store}/live`, { upgrade: true, pass })),
	);

	const first: unknown = JSON.parse(await line.next());

	return { line, first };
};

const registered = async (person: Person, name: string, signIn: string | false = false) => {
	const device = await newDevice("mac", name);
	const response = await person.register(device, signIn);

	return { device, response };
};

/** Registers Macs and removes each again, as somebody collecting passes would. */
const collect = async (person: Person, signIn: string, times: number) => {
	for (let n = 0; n < times; n += 1) {
		// oxlint-disable-next-line no-await-in-loop -- one after another
		const { device, response } = await registered(person, `Mac ${n}`, signIn);
		expect(response.status, String(n)).toBe(200);
		// oxlint-disable-next-line no-await-in-loop -- as above
		await person.remove({ device: device.id });
	}
};

describe("a Mac's call", () => {
	it("with no pass, another Mac's, another store's or one letter changed never wakes the store", async () => {
		const ada = newPerson();
		const bo = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		const other = await ada.add("mac", "Work Mac");
		await bo.add("mac", "Bo's Mac");
		const good = await passFor(ada.store, mac);

		const wrong = {
			none: false,
			empty: "",
			"another Mac's": await passFor(ada.store, other),
			"another store's": await passFor(bo.store, mac),
			"another deployment's": await passFor(ada.store, mac, newPassKey()),
			"one letter changed": oneLetterOff(good),
			"cut short": good.slice(0, -1),
			padded: `${good}=`,
		} as const;

		const before = REACHED.get(ada.store);

		for (const call of CALLS) {
			for (const [what, pass] of Object.entries(wrong)) {
				// oxlint-disable-next-line no-await-in-loop -- one after another
				const response = await fetchIt(await calling(ada.store, mac, call, pass));

				// oxlint-disable-next-line no-await-in-loop -- as above
				expect(await refusal(response), `${call[0]} ${call[1]}, ${what}`).toBe("401 pass.invalid");
			}
		}

		expect(REACHED.get(ada.store)).toBe(before);

		// The same calls reach it with the Mac's own.
		for (const call of CALLS) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const response = await fetchIt(await calling(ada.store, mac, call, good));
			expect(response.headers.get("Loopback-Connect-Refusal"), call[1]).not.toBe("pass.invalid");
		}

		expect(REACHED.get(ada.store)).toBe((before ?? 0) + CALLS.length);
	});

	it("with a stranger's key gets no further, however many it makes, and isn't even counted", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		const taken = await passFor(ada.store, mac);
		const before = REACHED.get(ada.store);

		for (let n = 0; n < 3; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const stranger = await newDevice("mac", "Nobody's Mac");
			// Asked, the limiter would refuse it as called too often.
			LIMITED.add(`live ${stranger.id}`);

			// The pass of a Mac that is one of hers does nothing for another key.
			// oxlint-disable-next-line no-await-in-loop -- as above
			const request = await calling(ada.store, stranger, CALLS[0], taken);
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await refusal(await fetchIt(request))).toBe("401 pass.invalid");
		}

		expect(REACHED.get(ada.store)).toBe(before);
	});

	it("has its pass looked at first, then its signature, then how often that key calls", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		const path = `/stores/${ada.store}/live`;
		const bad = oneLetterOff(await passFor(ada.store, mac));
		LIMITED.add(`live ${mac.id}`);

		const changed = async (pass: string | undefined, at?: number) => {
			const request = await signed(mac, path, {
				upgrade: true,
				...(pass !== undefined && { pass }),
				...(at !== undefined && { at }),
			});

			return request;
		};

		const late = Date.now() - 62_000;

		// With neither it is the pass that is missing, as that is what nobody gets past.
		expect(await refusal(await send(path, { headers: { Upgrade: "websocket" } }))).toBe(
			"401 pass.invalid",
		);
		expect(await refusal(await fetchIt(unsigned(await changed(bad))))).toBe("401 pass.invalid");
		expect(await refusal(await fetchIt(await changed(bad, late)))).toBe("401 pass.invalid");
		expect(await refusal(await fetchIt(unsigned(await changed(undefined))))).toBe(
			"401 signature.invalid",
		);
		expect(await refusal(await fetchIt(await changed(undefined, late)))).toBe(
			"401 signature.clock",
		);
		expect(await refusal(await fetchIt(await changed(undefined)))).toBe("429 rate.limited");
	});

	it("with the pass of a Mac that was removed is told `mac.unknown`, as that is the store's to say", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		await ada.add("mac", "Work Mac");
		const pass = await passFor(ada.store, mac);
		await ada.remove({ device: mac.id });

		for (const call of CALLS) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const response = await fetchIt(await calling(ada.store, mac, call, pass));
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await refusal(response), call[1]).toBe("401 mac.unknown");
		}
	});
});

describe("a Mac's pass", () => {
	it("comes with its registration and in the list, the same each time, and a phone has none", async () => {
		const ada = newPerson();
		const { device, response } = await registered(ada, "Study Mac");
		const pass = await passFor(ada.store, device);
		expect(await response.json()).toEqual({ store: ada.store, id: device.id, pass });
		expect(await (await ada.register(device)).json()).toEqual({
			store: ada.store,
			id: device.id,
			pass,
		});

		const phone = await newDevice("phone", "Phone");
		const other: Registered = await (await ada.register(phone)).json();
		expect(other).toEqual({ store: ada.store, id: phone.id });

		const { devices } = await ada.devices();
		expect(devices.find(({ id }) => id === device.id)?.mac?.pass).toBe(pass);
		expect(JSON.stringify(devices.find(({ id }) => id === phone.id))).not.toContain("pass");
	});

	it("is never given to a sign-in that may only list and remove", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		const pass = await passFor(ada.store, mac);
		const seen = await (await ada.ask("GET", "/devices", undefined, true)).text();
		const devices: Devices = JSON.parse(seen);

		expect(devices.devices.map(({ id }) => id)).toEqual([mac.id]);
		expect(seen).not.toContain("pass");
		expect(seen).not.toContain(pass);

		// It can register none either.
		const other = await newDevice("mac", "Web's Mac");
		expect(await refusal(await ada.register(other, "web"))).toBe("403 auth.not_allowed");
	});

	it("of the older key works, and brings the Mac its new one in its first `seen` alone", async () => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		const older = await passFor(ada.store, mac);
		const key = newPassKey();
		const newest = await passFor(ada.store, mac, key);

		// The first deploy takes both, and still makes them with the older one.
		SECRET.key = `${FIRST},${key}`;
		expect((await firstSeen(ada, mac, older)).first).toEqual({ type: "seen", waiting: [] });
		expect((await ada.devices()).devices[0]?.mac?.pass).toBe(older);

		// The second makes them with the newer, and a Mac with one of the older gets its new one.
		SECRET.key = `${key},${FIRST}`;
		const { first, line } = await firstSeen(ada, mac, older);
		expect(first).toEqual({ type: "seen", waiting: [], pass: newest });
		const { seen } = macOn(ada, mac);
		line.socket.send(
			JSON.stringify({ type: "state", doing: "awake", version: "1", seen: await seen(1) }),
		);
		expect(JSON.parse(await line.next())).toEqual({ type: "seen" });
		expect((await firstSeen(ada, mac, newest)).first).toMatchObject({ type: "seen", waiting: [] });
		expect((await firstSeen(ada, mac, newest)).first).not.toHaveProperty("pass");
		expect((await ada.devices()).devices[0]?.mac?.pass).toBe(newest);

		// The other calls work with either, and only the connection brings a new one.
		for (const pass of [older, newest]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const response = await fetchIt(await calling(ada.store, mac, CALLS[1], pass));
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await response.json()).toEqual({ macs: [] });
		}

		// The third drops the older key.
		SECRET.key = key;
		const before = REACHED.get(ada.store);
		expect(await refusal(await fetchIt(await calling(ada.store, mac, CALLS[0], older)))).toBe(
			"401 pass.invalid",
		);
		expect(REACHED.get(ada.store)).toBe(before);
		expect((await firstSeen(ada, mac, newest)).first).toMatchObject({ type: "seen", waiting: [] });
	});

	it("changes under a Mac that nobody opens, which takes its new one and is never shut out", async () => {
		const { ada, mac } = await reallyHome();
		const key = newPassKey();
		const shows = () => mac.storage.read()?.passes;
		const older = await passFor(ada.store, mac.device);
		const newest = await passFor(ada.store, mac.device, key);
		expect(shows()).toEqual({ pass: older, refused: false });

		SECRET.key = `${FIRST},${key}`;
		mac.reconnect();
		await until(async () => mac.door === "open");
		expect(shows()).toEqual({ pass: older, refused: false });

		SECRET.key = `${key},${FIRST}`;
		const second = restarted(mac);
		expect(await soon(second.start())).toBe("known");
		expect(shows()).toEqual({ pass: older, newer: newest, refused: false });

		SECRET.key = key;
		const third = restarted(mac);
		expect(await soon(third.start())).toBe("known");
		expect(shows()).toEqual({ pass: newest, refused: false });
		expect(third.door).toBe("open");
	});

	it("that a Mac missed the change of is told to its app, which reads the right one", async () => {
		const { ada, mac } = await reallyHome();
		SECRET.key = newPassKey();
		const again = restarted(mac);

		expect(await soon(again.start())).toBe("another answer");
		expect([again.on, again.refused, again.door]).toEqual([true, false, "waiting"]);
		expect(await again.openApp()).toBe(true);
		await until(async () => again.door === "open");
		expect(again.storage.read()?.passes).toEqual({
			pass: await passFor(ada.store, mac.device, SECRET.key),
			refused: false,
		});
	});
});

describe("registering Macs", () => {
	it("is limited to 20 in a day by one sign-in, and by no other's", async () => {
		const ada = newPerson();
		await collect(ada, "s1", 19);
		moveOn(ada.store, 60_000);
		const { device: last, response } = await registered(ada, "The twentieth", "s1");
		expect(response.status).toBe(200);

		const { response: refused } = await registered(ada, "One too many", "s1");
		const { headers } = refused;
		expect(await refusal(refused.clone())).toBe("429 rate.limited");
		const problem: Problem = await refused.json();

		// Until the first of them is a day old.
		expect(Number(headers.get("Retry-After"))).toBe(problem.retryAfterSeconds);
		expect(problem.retryAfterSeconds).toBeGreaterThan(86_300);
		expect(problem.retryAfterSeconds).toBeLessThanOrEqual(86_340);
		expect((await ada.devices()).devices.map(({ id }) => id)).toEqual([last.id]);

		// The same Mac again is none more, whether it is there still or was removed. A phone is no Mac.
		expect((await ada.register(last, "s1")).status).toBe(200);
		await ada.remove({ device: last.id });
		expect((await ada.register(last, "s1")).status).toBe(200);
		expect((await ada.register(await newDevice("phone", "Phone"), "s1")).status).toBe(200);

		// What one sign-in uses up, another still has: the person's own, say, where a phone was stolen.
		expect((await registered(ada, "Her own", "s2")).response.status).toBe(200);
		expect((await registered(ada, "With none named")).response.status).toBe(200);
		expect((await registered(newPerson(), "Another's", "s1")).response.status).toBe(200);

		moveOn(ada.store, DAY - 60_000);
		expect((await registered(ada, "A day later", "s1")).response.status).toBe(200);
	}, 60_000);

	it("that is refused for something else counts as none", async () => {
		const ada = newPerson();

		for (let n = 0; n < 10; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect((await registered(ada, `Mac ${n}`, "s1")).response.status).toBe(200);
		}

		for (let n = 0; n < 12; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const { response } = await registered(ada, "Too many at once", "s1");
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await refusal(response)).toBe("409 devices.full");
		}

		const rows = (await ada.everything()).find(({ table }) => table === "macs_new")?.rows;
		expect(rows).toHaveLength(10);
	});
});

describe("a deployment's secret", () => {
	it.each([
		["nothing", undefined],
		["empty", ""],
		["text", "not a key"],
		["31 bytes", btoa("a".repeat(31))],
		["33 bytes", btoa("a".repeat(33))],
		["no padding", FIRST.replace("=", "")],
		["base64url", btoa("\u00fb".repeat(32)).replaceAll("+", "-").replaceAll("/", "_")],
		["a key and nothing", `${FIRST},`],
		["nothing and a key", `,${FIRST}`],
		["a key and text", `${FIRST},a secret`],
		["three keys", `${FIRST},${FIRST},${FIRST}`],
	])(
		"that is %s has every call answered that it isn't set up, and no store asked",
		async (_what, key) => {
			const ada = newPerson();
			const mac = await ada.add("mac", "Study Mac");
			const before = REACHED.get(ada.store);
			const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
			SECRET.key = key;

			const responses = [
				await ada.ask("GET", "/devices"),
				await ada.ask("GET", "/devices", undefined, true),
				await ada.register(mac),
				await ada.join("a".repeat(32)),
				await fetchIt(
					await calling(ada.store, mac, CALLS[0], await passFor(ada.store, mac, FIRST)),
				),
				await fetchIt(await calling(ada.store, mac, CALLS[1], false)),
				await send("/nothing"),
			];

			const logged = JSON.stringify(errors.mock.calls);
			errors.mockRestore();

			for (const response of responses) {
				const told = response.clone();
				// oxlint-disable-next-line no-await-in-loop -- one after another
				expect(await refusal(response)).toBe("500 server.not_configured");
				// oxlint-disable-next-line no-await-in-loop -- as above
				const { message }: Problem = await told.json();
				expect(message).toContain("CONNECT_KEY must be set");

				// What it has to be, and never what it is.
				expect(message + logged).not.toContain(key === undefined || key === "" ? FIRST : key);
			}

			expect(REACHED.get(ada.store)).toBe(before);
			expect(logged.match(/connect\.not_configured/g)).toHaveLength(responses.length);
		},
	);

	it("is never logged, and neither is a pass, whatever a call comes to", async () => {
		const lines: Array<string> = [];

		const spies = (["debug", "info", "log", "warn", "error"] as const).map((level) =>
			vi.spyOn(console, level).mockImplementation((...line) => {
				lines.push(JSON.stringify(line));
			}),
		);

		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");
		const older = await passFor(ada.store, mac);
		const key = newPassKey();
		const newest = await passFor(ada.store, mac, key);
		const wrong = oneLetterOff(older);
		SECRET.key = `${key},${FIRST}`;
		await firstSeen(ada, mac, older);
		await firstSeen(ada, mac, newest);
		await fetchIt(await calling(ada.store, mac, CALLS[0], wrong));
		await ada.devices();

		// A store that dies at a call is the likeliest to have it logged, and so is one that was never set up.
		const { storage } = await ada.breakStore();
		await fetchIt(await calling(ada.store, mac, CALLS[0], older));
		await fetchIt(await calling(ada.store, mac, CALLS[1], older));
		await ada.ask("GET", "/devices");
		SECRET.key = `${FIRST},${key},${key}`;
		await ada.ask("GET", "/devices");

		for (const spy of spies) {
			spy.mockRestore();
		}

		const logged = lines.join("\n");
		expect(storage).toBe("broken");
		expect(logged).toContain("connect.call_failed");
		expect(logged).toContain("connect.not_configured");

		for (const secret of [older, newest, wrong, FIRST, key]) {
			expect(logged).not.toContain(secret);
		}
	});
});
