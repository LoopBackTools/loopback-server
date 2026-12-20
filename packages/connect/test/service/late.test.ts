import { runDurableObjectAlarm } from "cloudflare:test";
import { Clock, Effect } from "effect";
import { describe, expect, it } from "vitest";
import type { Problem, WindowOpened } from "../../src/contract/index.ts";
import { API_PATH } from "../../src/contract/index.ts";
import type { Refusal } from "../../src/domain/refusals.ts";
import type { BySignIn } from "../../src/store/calls.ts";
import { checked, register } from "../../src/store/devices.ts";
import { admitMac, forgetOldNonces } from "../../src/store/macs.ts";
import { remove } from "../../src/store/removals.ts";
import { change } from "../../src/store/storage.ts";
import { openWindow, pair } from "../../src/store/windows.ts";
import { madeId } from "../devices/between.ts";
import { machineOf, newDevice, registrationOf } from "../devices/device.ts";
import type { Device } from "../devices/device.ts";
import { clockOf, comesLate, moveOn, timeOf } from "./clock.ts";
import { fetchIt, left, macOn, newPerson, NOTHING, refusal, rowsOf, signed } from "./service.ts";
import type { Person } from "./service.ts";
import { inside } from "./steps.ts";
import type { Services } from "./steps.ts";
import { JUDGED, REACHED } from "./worker.ts";

/**
 * A call is judged when it acts, and not when it began. What lies between can take any time: its body
 * comes slowly, or the store is kept busy. Here the store's time alone is moved on, so the edge has let each
 * call in, and only the store can tell that it isn't good any more.
 */

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** What a call came to: its status, with the code it was refused with if it was. */
const answerOf = async (response: Response) =>
	response.status < 400 ? String(response.status) : refusal(response);

/** A person with a Mac that has a tunnel, a phone, and an open window that nobody is in yet. */
const atHome = async () => {
	const ada = newPerson();
	const study = await ada.add("mac", "Study Mac");
	const phone = await ada.add("phone", "iPhone");
	const mac = macOn(ada, study);
	expect((await mac.call("POST", "/tunnel")).status).toBe(202);

	// So that nothing of it is still under way, and changes the store meanwhile.
	await expect
		.poll(async () => (await mac.call("GET", "/tunnel")).json())
		.toMatchObject({ status: "ready" });

	return { ada, study, phone, window: await ada.openWindow(phone) };
};

type Home = Awaited<ReturnType<typeof atHome>>;

/** Every call a person makes. */
const PERSONS = {
	"a new Mac": async ({ ada }) => ada.register(await newDevice("mac", "A thief's Mac")),
	"the same Mac again": async ({ ada, study }) => ada.register(study),
	"the list": async ({ ada }) => ada.ask("GET", "/devices"),
	"a removal": async ({ ada, study }) =>
		ada.ask("POST", "/removals", { ask: madeId(), device: study.id }),
	"a removal's answer": async ({ ada }) => ada.ask("GET", `/removals/${"0".repeat(32)}`),
	"a window": async ({ ada, phone }) => ada.ask("POST", "/windows", { holder: phone.id }),
	"the holder's place": async ({ ada, window }) => ada.join(window.id, window.seat),
	"the joiner's place": async ({ ada, window }) => ada.join(window.id),
} satisfies Record<string, (home: Home) => Promise<Response>>;

/** Every call a Mac makes. */
const MACS = {
	"its connection": ["GET", "/live"],
	"the other Macs": ["GET", "/macs"],
	"its address": ["PUT", "/address", { way: "your-address", address: "https://mine.example" }],
	"a tunnel": ["POST", "/tunnel"],
	"how its tunnel is": ["GET", "/tunnel"],
	"its tunnel's new key": ["POST", "/tunnel/replace"],
	"its tunnel moved": ["POST", "/tunnel/move"],
	"its tunnel removed": ["DELETE", "/tunnel"],
	"something that waits": ["POST", "/waiting", { id: "7".repeat(32) }],
	"something settled": ["DELETE", `/waiting/${"7".repeat(32)}`],
} as const;

type MacsCall = (typeof MACS)[keyof typeof MACS];

const signedBy = async (ada: Person, mac: Device, [method, path, body]: MacsCall) =>
	signed(mac, `/stores/${ada.store}${path}`, {
		method,
		upgrade: path === "/live",
		...(body !== undefined && { body: JSON.stringify(body) }),
	});

/** A body that is held back after its first byte, until it is let go on. */
const heldBack = (text: string) => {
	const whole = new TextEncoder().encode(text);
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const writer = writable.getWriter();
	const begun = writer.write(whole.slice(0, 1));

	return {
		body: readable,
		goOn: async () => {
			await begun;
			await writer.write(whole.slice(1));
			await writer.close();
		},
	};
};

/**
 * Begins a call to a store whose body is held back, once the edge has let it in. It looks at the time `looks`
 * times before that.
 */
const beginning = async (store: string, looks: number, request: Request, text: string) => {
	const { body, goOn } = heldBack(text);
	const before = JUDGED.get(store) ?? 0;

	const answer = fetchIt(
		new Request(request.url, { method: request.method, headers: request.headers, body }),
	);

	await expect.poll(() => (JUDGED.get(store) ?? 0) - before).toBe(looks);

	return async () => {
		await goOn();

		return answer;
	};
};

const registering = async (ada: Person, signIn: string) => {
	const text = JSON.stringify(
		await registrationOf(await newDevice("mac", "A thief's Mac"), ada.store),
	);

	return beginning(
		ada.store,
		1,
		new Request(`https://loopback.test${API_PATH}/devices`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${ada.name}.${signIn}`,
				"Content-Type": "application/json",
			},
		}),
		text,
	);
};

describe("a person's call that comes to their store after its token has ended", () => {
	it.each(Object.entries(PERSONS))("is refused, and changes nothing: %s", async (_what, call) => {
		const home = await atHome();
		const before = await rowsOf(home.ada);
		comesLate(home.ada.store, 5 * MINUTE);

		expect(await answerOf(await call(home))).toBe("401 auth.unauthorized");
		expect(await rowsOf(home.ada)).toEqual(before);
	});

	it("is taken up to then", async () => {
		const { ada } = await atHome();
		comesLate(ada.store, 5 * MINUTE - 5 * SECOND);

		expect((await ada.register(await newDevice("mac", "Work Mac"))).status).toBe(200);
	});

	it("is taken at any time where its token never ends, and no later than five minutes after it came", async () => {
		const { ada, phone } = await atHome();
		moveOn(ada.store, 365 * 24 * 60 * MINUTE);
		expect((await ada.register(phone, "s0")).status).toBe(200);
		const opened = await ada.ask("POST", "/windows", { holder: phone.id }, "s0");
		const { id }: WindowOpened = await opened.json();
		expect((await ada.join(id, undefined, "s0")).status).toBe(101);

		comesLate(ada.store, 5 * MINUTE);
		expect(await answerOf(await ada.register(phone, "s0"))).toBe("401 auth.unauthorized");
	});

	it.each([
		["GET", "/devices", undefined],
		["GET", `/removals/${"0".repeat(32)}`, undefined],
		["POST", "/removals", { ask: madeId(), device: "A".repeat(43) }],
		["POST", "/windows", { holder: "A".repeat(43) }],
	] as const)("is told nothing where there is no store: %s %s", async (method, path, body) => {
		const ada = newPerson();
		comesLate(ada.store, 5 * MINUTE);

		expect(await answerOf(await ada.ask(method, path, body))).toBe("401 auth.unauthorized");
		expect(await left(ada)).toEqual(NOTHING);
	});

	it("leaves nothing where the person never used Connect", async () => {
		const ada = newPerson();
		comesLate(ada.store, 5 * MINUTE);

		expect(await answerOf(await ada.register(await newDevice("mac", "A thief's Mac")))).toBe(
			"401 auth.unauthorized",
		);
		expect(await left(ada)).toEqual(NOTHING);
	});
});

describe("a Mac's call that comes to the store over a minute after it was signed", () => {
	it.each(Object.entries(MACS))(
		"is refused with the store's own time, and changes nothing: %s",
		async (_what, call) => {
			const { ada, study } = await atHome();
			const before = await rowsOf(ada);
			comesLate(ada.store, 62 * SECOND);
			const response = await fetchIt(await signedBy(ada, study, call));
			const problem: Problem = await response.json();

			expect([response.status, problem.code]).toEqual([401, "signature.clock"]);
			expect(response.headers.get("Loopback-Connect-Now")).toBe(problem.now);
			expect(Math.abs(Date.parse(problem.now ?? "") - timeOf(ada.store))).toBeLessThan(10 * SECOND);
			expect(await rowsOf(ada)).toEqual(before);
		},
	);

	it("is refused also where that minute passed partly before it came to us", async () => {
		const { ada, study } = await atHome();
		const call = await signedBy(ada, study, MACS["its address"]);
		// Forty seconds on its way here, which the edge lets in, and forty more on its way to the store.
		moveOn(ada.store, 40 * SECOND);
		comesLate(ada.store, 40 * SECOND);

		expect(await answerOf(await fetchIt(call))).toBe("401 signature.clock");
	});

	it("is taken once it is signed again, with nothing held against the Mac", async () => {
		const { ada, study } = await atHome();
		comesLate(ada.store, 62 * SECOND);
		const late = await fetchIt(await signedBy(ada, study, MACS["its address"]));
		expect(await answerOf(late)).toBe("401 signature.clock");

		// The store has caught up.
		comesLate(ada.store, -62 * SECOND);
		const again = await fetchIt(await signedBy(ada, study, MACS["its address"]));
		expect(again.status).toBe(204);
	});
});

describe("a call whose body was held back for eleven minutes", () => {
	// The token of `s1` ends in five minutes, and that of `s0` never does.
	const SIGN_INS = ["s1", "s0"];

	it.each(SIGN_INS)(
		"registers no Mac for a sign-in that was ended meanwhile: %s",
		async (signIn) => {
			const { ada } = await atHome();
			const goOn = await registering(ada, signIn);
			await ada.endSignIn(signIn);
			comesLate(ada.store, 11 * MINUTE);
			await ada.alarm();
			const before = await rowsOf(ada);
			expect(before).not.toHaveProperty("ended_sign_ins");

			expect(await answerOf(await goOn())).toBe("401 auth.unauthorized");
			expect(await rowsOf(ada)).toEqual(before);
		},
	);

	it.each(SIGN_INS)(
		"begins no store anew for an account that was deleted meanwhile: %s",
		async (signIn) => {
			const ada = newPerson();
			await ada.add("phone", "iPhone");
			const goOn = await registering(ada, signIn);
			await ada.erase();
			comesLate(ada.store, 11 * MINUTE);
			await runDurableObjectAlarm(ada.stub());
			expect(await left(ada)).toEqual(NOTHING);

			expect(await answerOf(await goOn())).toBe("401 auth.unauthorized");
			expect(await left(ada)).toEqual(NOTHING);
		},
	);

	it("is no second use of a Mac's signature whose number is forgotten by now", async () => {
		const { ada, study } = await atHome();
		const call = MACS["something that waits"];
		const text = JSON.stringify(call[2]);
		const request = await signedBy(ada, study, call);
		const copy = await beginning(ada.store, 2, request.clone(), text);
		expect((await fetchIt(request)).status).toBe(202);
		comesLate(ada.store, 11 * MINUTE);
		await inside(ada, async ({ take }) => take(forgetOldNonces(timeOf(ada.store))));
		expect(await rowsOf(ada)).not.toHaveProperty("nonces");

		expect(await answerOf(await copy())).toBe("401 signature.clock");
	});

	it("is turned away before the store, where a Mac signed it over a minute before its body came", async () => {
		const { ada, study } = await atHome();
		const call = MACS["something that waits"];

		const goOn = await beginning(
			ada.store,
			2,
			await signedBy(ada, study, call),
			JSON.stringify(call[2]),
		);

		const reached = REACHED.get(ada.store);
		moveOn(ada.store, 62 * SECOND);

		expect(await answerOf(await goOn())).toBe("401 signature.clock");
		expect(REACHED.get(ada.store)).toBe(reached);
	});
});

describe("a call that has to wait for its turn in the store", () => {
	type Asking = Effect.Effect<unknown, Refusal, Services>;

	type StepOf = (home: Home, by: BySignIn) => Promise<Asking> | Asking;

	const STEPS = {
		"a new Mac": async ({ ada }, by) => {
			const body = await registrationOf(await newDevice("mac", "A thief's Mac"), ada.store);
			const device = await Effect.runPromise(checked(ada.store, body));

			return register(ada.store, { person: ada.name, ...by }, device);
		},
		"a removal": ({ study }, by) => remove(by, { ask: madeId(), device: study.id }, "everything"),
		"a window": ({ phone }, by) => openWindow(by, phone.id),
		"a place in a window": ({ window }, by) => pair(by, window.id, undefined),
		"a Mac's": ({ study }, { expiresAt }) =>
			admitMac({ key: machineOf(study).id, nonce: "n", created: expiresAt - MINUTE }),
	} satisfies Record<string, StepOf>;

	it.each<[string, StepOf]>(Object.entries(STEPS))(
		"is judged by when that comes: %s",
		async (what, stepOf) => {
			const home = await atHome();
			const began = Date.now();
			const step = await stepOf(home, { signIn: "s1", expiresAt: began + MINUTE });

			const { came, before, after } = await inside(home.ada, async ({ take, rows }) => {
				let now = began;
				let answered = "";
				const first = rows();

				// A change is under way as the call comes, and the call's time is over before that change is.
				const underWay = change(
					Effect.promise(async () => {
						await scheduler.wait(20);
						now += MINUTE + 1;
					}),
				);

				const asked = Effect.match(step, {
					onFailure: ({ code }) => {
						answered = code;
					},
					onSuccess: () => {
						answered = "done";
					},
				});

				await take(
					Effect.all([underWay, asked], { concurrency: "unbounded" }).pipe(
						Effect.provideService(
							Clock.Clock,
							clockOf(() => now),
						),
					),
				);

				return { came: answered, before: first, after: rows() };
			});

			expect(came).toBe(what === "a Mac's" ? "signature.clock" : "auth.unauthorized");
			expect(after).toEqual(before);
		},
	);

	it.each<[string, StepOf]>(Object.entries(STEPS))(
		"changes nothing more once its time is over, whatever comes in between: %s",
		async (_what, stepOf) => {
			const home = await atHome();
			const began = Date.now();
			const step = await stepOf(home, { signIn: "s1", expiresAt: began + MINUTE });

			const { atEnd, after } = await inside(home.ada, async ({ take, rows }) => {
				let now = began;
				let whenOver: ReturnType<typeof rows> = {};

				// One change is under way as the call comes. Another waits behind it, and the call's time is over in that.
				const underWay = change(Effect.promise(async () => scheduler.wait(20)));

				const behind = change(
					Effect.promise(async () => {
						await scheduler.wait(20);
						now += MINUTE + 1;
						whenOver = rows();
					}),
				);

				await take(
					Effect.all([underWay, Effect.ignore(step), behind], { concurrency: "unbounded" }).pipe(
						Effect.provideService(
							Clock.Clock,
							clockOf(() => now),
						),
					),
				);

				return { atEnd: whenOver, after: rows() };
			});

			expect(atEnd).toHaveProperty("devices");
			expect(after).toEqual(atEnd);
		},
	);
});
