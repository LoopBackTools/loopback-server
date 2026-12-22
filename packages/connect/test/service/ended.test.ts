// A sign-in that was ended: what still comes by it is refused, and nothing else of the person's changes.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import type { Refusal } from "../../src/domain/refusals.ts";
import { checked, register } from "../../src/store/devices.ts";
import { endSignIn } from "../../src/store/index.ts";
import { remove } from "../../src/store/removals.ts";
import { endSignIn as endIt } from "../../src/store/sign-ins.ts";
import { change } from "../../src/store/storage.ts";
import { openWindow, pair } from "../../src/store/windows.ts";
import { madeId } from "../devices/between.ts";
import { newDevice, registrationOf } from "../devices/device.ts";
import type { Device } from "../devices/device.ts";
import { moveOn, timeOf } from "./clock.ts";
import { left, listen, macOn, newPerson, NOTHING, refusal, rowsOf } from "./service.ts";
import type { Person } from "./service.ts";
import { inside } from "./steps.ts";
import type { Services } from "./steps.ts";

const MINUTE = 60_000;

/** The sign-in that is ended here, and another of the same person's. */
const LOST = "s1";
const BY_LOST = { signIn: LOST, expiresAt: Infinity };
const KEPT = "s2";

const UNAUTHORIZED = "401 auth.unauthorized";

/** What a call came to: its status, with the code it was refused with if it was. */
const answerOf = async (response: Response) =>
	response.status < 400 ? String(response.status) : refusal(response);

/** Ada, with a Mac that each of two sign-ins registered, and a phone that a third did. */
const household = async () => {
	const ada = newPerson();
	const [study, work] = [await newDevice("mac", "Study Mac"), await newDevice("mac", "Work Mac")];
	expect((await ada.register(study, LOST)).status).toBe(200);
	expect((await ada.register(work, KEPT)).status).toBe(200);

	return { ada, study, work, phone: await ada.add("phone", "iPhone") };
};

const opened = async (ada: Person, holder: Device, signIn: string) => {
	const response = await ada.ask("POST", "/windows", { holder: holder.id }, signIn);
	expect(response.status).toBe(200);
	const { id, seat }: { readonly id: string; readonly seat: string } = await response.json();

	return { id, seat };
};

/** Every call a person makes, by one of their sign-ins. The last two take a place in that window. */
const everyCall = async (
	ada: Person,
	signIn: string,
	{ device, window }: { device: Device; window: { id: string; seat: string } },
) => {
	const answers = {
		register: await ada.register(await newDevice("mac", "Another Mac"), signIn),
		again: await ada.register(device, signIn),
		devices: await ada.ask("GET", "/devices", undefined, signIn),
		remove: await ada.ask("POST", "/removals", { ask: madeId(), device: "A".repeat(43) }, signIn),
		removal: await ada.ask("GET", `/removals/${"0".repeat(32)}`, undefined, signIn),
		window: await ada.ask("POST", "/windows", { holder: device.id }, signIn),
		hold: await ada.join(window.id, window.seat, signIn),
		join: await ada.join(window.id, undefined, signIn),
	};

	return Object.fromEntries(
		await Promise.all(
			Object.entries(answers).map(
				async ([what, answer]) => [what, await answerOf(answer)] as const,
			),
		),
	);
};

const ALL_REFUSED = {
	register: UNAUTHORIZED,
	again: UNAUTHORIZED,
	devices: UNAUTHORIZED,
	remove: UNAUTHORIZED,
	removal: UNAUTHORIZED,
	window: UNAUTHORIZED,
	hold: UNAUTHORIZED,
	join: UNAUTHORIZED,
};

/** Whether a sign-in is taken, by what changes nothing. */
const asks = async (ada: Person, signIn: string) =>
	answerOf(await ada.ask("GET", "/devices", undefined, signIn));

/** What ending it came to, by the failure's name if it failed. */
const endedAt = async (stores: Parameters<typeof endSignIn>[0], person: string) =>
	Effect.runPromise(
		Effect.match(endSignIn(stores, person, { signIn: LOST, goodForSeconds: 300 }, {}), {
			onFailure: ({ _tag }) => _tag,
			onSuccess: () => "done",
		}),
	);

const away = async () => {
	throw new Error("It is asked too much.");
};

describe("a sign-in that was ended", () => {
	it("is refused everything, is told no more than that, and changes nothing", async () => {
		const { ada, study, phone } = await household();
		const window = await opened(ada, phone, KEPT);
		await ada.endSignIn(LOST);
		const before = await rowsOf(ada);

		expect(await everyCall(ada, LOST, { device: study, window })).toEqual(ALL_REFUSED);
		expect(await rowsOf(ada)).toEqual(before);
		expect(await (await ada.ask("GET", "/devices", undefined, LOST)).json()).toEqual({
			code: "auth.unauthorized",
			message: "Sign in first.",
		});
	});

	it("is refused for ten minutes, by a store that started again too, and then forgotten", async () => {
		const { ada } = await household();
		await ada.endSignIn(LOST);

		for (const minutes of [0, 5, 4.9]) {
			moveOn(ada.store, minutes * MINUTE);
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await ada.alarm();
			// oxlint-disable-next-line no-await-in-loop -- as above
			await evictDurableObject(ada.stub());
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await asks(ada, LOST), `after ${minutes} more minutes`).toBe(UNAUTHORIZED);
		}

		moveOn(ada.store, 0.1 * MINUTE);
		await ada.alarm();

		expect(await rowsOf(ada)).not.toHaveProperty("ended_sign_ins");
		expect(await asks(ada, LOST)).toBe("200");
	});

	it("is refused for as long as a token of it may still be let in, and five minutes more", async () => {
		const { ada } = await household();
		await ada.endSignIn(LOST, 3600);
		moveOn(ada.store, 59 * MINUTE);
		await ada.alarm();
		expect(await asks(ada, LOST)).toBe(UNAUTHORIZED);
		moveOn(ada.store, 6 * MINUTE);
		await ada.alarm();

		expect(await asks(ada, LOST)).toBe("200");
	});

	it("is refused for ten minutes too where no token of it is let in any more", async () => {
		const { ada } = await household();
		await ada.endSignIn(LOST, 0);
		moveOn(ada.store, 10 * MINUTE - 1000);
		await ada.alarm();

		expect(await asks(ada, LOST)).toBe(UNAUTHORIZED);
	});

	it.each([Infinity, Number.MAX_SAFE_INTEGER, Number.NaN, -1])(
		"isn't written down as ended, nor an account as deleted, for %d seconds",
		async (goodForSeconds) => {
			const { ada } = await household();
			const before = await rowsOf(ada);

			await expect(ada.endSignIn(LOST, goodForSeconds)).rejects.toThrow("have your gate refuse");
			await expect(ada.erase(goodForSeconds)).rejects.toThrow("have your gate refuse");
			expect(await rowsOf(ada)).toEqual(before);
		},
	);

	it("is refused where the store's clock was set back, and it started again", async () => {
		const { ada } = await household();
		await ada.endSignIn(LOST);
		moveOn(ada.store, -60 * MINUTE);
		await evictDurableObject(ada.stub());
		await ada.alarm();

		expect(await asks(ada, LOST)).toBe(UNAUTHORIZED);
	});

	it("leaves all else as it was: devices, Macs' calls, other sign-ins and the web", async () => {
		const { ada, study, work, phone } = await household();
		const mac = macOn(ada, study);
		const line = await mac.connect();
		const { ended_sign_ins: none, ...before } = await rowsOf(ada);
		await ada.endSignIn(LOST);
		const { ended_sign_ins: one, ...after } = await rowsOf(ada);

		expect([none, one]).toEqual([undefined, [{ sign_in: LOST, until: expect.any(Number) }]]);
		expect(after).toEqual(before);

		const { devices } = await ada.devices();
		expect(devices.map(({ id, signIn }) => [id, signIn])).toEqual([
			[study.id, LOST],
			[work.id, KEPT],
			[phone.id, `${ada.name}-app`],
		]);
		expect((await mac.call("GET", "/macs")).status).toBe(200);
		expect(line.socket.readyState).toBe(WebSocket.OPEN);
		expect(
			await everyCall(ada, KEPT, { device: work, window: await opened(ada, phone, KEPT) }),
		).toEqual({
			register: "200",
			again: "200",
			devices: "200",
			remove: "200",
			removal: "404 removal.not_found",
			window: "200",
			hold: "101",
			join: "101",
		});
		expect((await ada.ask("GET", "/devices", undefined, true)).status).toBe(200);
		expect(
			(await ada.ask("POST", "/removals", { ask: madeId(), device: study.id }, true)).status,
		).toBe(200);
	});

	it("is one person's: another's by the same name goes on", async () => {
		const [{ ada }, { ada: bo }] = [await household(), await household()];
		const before = await rowsOf(bo);
		await ada.endSignIn(LOST);

		expect(await rowsOf(bo)).toEqual(before);
		expect(await asks(bo, LOST)).toBe("200");
	});

	it("that ended twice is refused until ten minutes after the later", async () => {
		const { ada } = await household();
		await ada.endSignIn(LOST);
		moveOn(ada.store, 5 * MINUTE);
		await ada.endSignIn(LOST);
		moveOn(ada.store, 9 * MINUTE);
		await ada.alarm();
		expect(await asks(ada, LOST)).toBe(UNAUTHORIZED);
		moveOn(ada.store, MINUTE);
		await ada.alarm();

		expect(await asks(ada, LOST)).toBe("200");
	});

	it.each([
		["shorter", "longer", 0, 3600],
		["longer", "shorter", 3600, 0],
	])(
		"that ended twice, for a %s time and then a %s one, is refused until the later end",
		async (_first, _then, once, again) => {
			const { ada } = await household();
			await ada.endSignIn(LOST, once);
			await ada.endSignIn(LOST, again);
			moveOn(ada.store, 59 * MINUTE);
			await ada.alarm();
			expect(await asks(ada, LOST)).toBe(UNAUTHORIZED);
			moveOn(ada.store, 6 * MINUTE);
			await ada.alarm();

			expect(await asks(ada, LOST)).toBe("200");
		},
	);

	it("that ended twice, with the clock set back between, is refused as long as the first time said", async () => {
		const { ada } = await household();
		await ada.endSignIn(LOST);
		moveOn(ada.store, -5 * MINUTE);
		await ada.endSignIn(LOST);
		moveOn(ada.store, 14 * MINUTE);
		await ada.alarm();

		expect(await asks(ada, LOST)).toBe(UNAUTHORIZED);
	});

	it("is forgotten each in its own time, where several ended", async () => {
		const { ada } = await household();
		await ada.endSignIn(LOST);
		moveOn(ada.store, 5 * MINUTE);
		await ada.endSignIn(KEPT);
		moveOn(ada.store, 5 * MINUTE);
		await ada.alarm();

		expect([await asks(ada, LOST), await asks(ada, KEPT)]).toEqual(["200", UNAUTHORIZED]);
	});

	it("says so where the store can't be reached, and only then", async () => {
		const { name } = newPerson();

		expect(
			await endedAt(
				{
					idFromName: (of) => exports.ConnectStore.idFromName(of),
					get: () => ({ endSignIn: away }),
				},
				name,
			),
		).toBe("StoreUnreachable");
		expect(await endedAt(exports.ConnectStore, name)).toBe("done");
	});
});

/** The code one end of a window was closed with, or that nobody hung up on it within `ms`. */
const hungUp = async ({ closed }: ReturnType<typeof listen>, ms: number) =>
	Promise.race([
		closed,
		(async () => {
			await scheduler.wait(ms);

			return "still open";
		})(),
	]);

describe("a pairing window, as a sign-in ends", () => {
	/** The sign-ins that open a window, and that take each place in it, and whether it closes. */
	const PARTS = [
		["opened", [LOST, KEPT, KEPT], true],
		["holds", [KEPT, LOST, KEPT], true],
		["joined", [KEPT, KEPT, LOST], true],
		["has no part in", [KEPT, KEPT, KEPT], false],
	] as const;

	it.each(PARTS)("that the sign-in %s", async (_what, [opens, holds, joins], closes) => {
		const { ada, phone } = await household();
		const window = await opened(ada, phone, opens);
		const holder = listen(await ada.join(window.id, window.seat, holds));
		const joiner = listen(await ada.join(window.id, undefined, joins));
		await ada.endSignIn(LOST);

		const as = closes ? 4002 : "still open";
		// One that is to be hung up on has time for it on a slow machine. The other is only watched a moment.
		const within = closes ? 5000 : 300;

		expect(await Promise.all([hungUp(holder, within), hungUp(joiner, within)])).toEqual([as, as]);

		expect((await ada.devices()).windows.map(({ id }) => id)).toEqual(closes ? [] : [window.id]);
		expect(await answerOf(await ada.join(window.id, undefined, KEPT))).toBe(
			closes ? "404 not_found" : "409 window.closed",
		);
	});

	it("goes on passing what is said, where that sign-in has no part in it", async () => {
		const { ada, phone } = await household();
		const window = await opened(ada, phone, KEPT);
		const holder = listen(await ada.join(window.id, window.seat, KEPT));
		const joiner = listen(await ada.join(window.id, undefined, KEPT));
		await ada.endSignIn(LOST);
		holder.socket.send("hello");

		expect(await joiner.next()).toBe("hello");
	});

	it("closes too where nobody has come to it yet", async () => {
		const { ada, phone } = await household();
		const window = await opened(ada, phone, LOST);
		await ada.endSignIn(LOST);

		expect(await answerOf(await ada.join(window.id, window.seat, KEPT))).toBe("404 not_found");
	});
});

/**
 * Registers a Mac, by another sign-in, in a store that is there only for one that ended, as its ten
 * minutes are up: so many turns after the alarm goes on from what it reads last, before it empties the
 * store, or before that where `turns` is under 0.
 */
const registeredAsItEnds = async (turns: number) => {
	const ada = newPerson();
	await ada.endSignIn(LOST);
	moveOn(ada.store, 10 * MINUTE);
	const body = await registrationOf(await newDevice("mac", "Study Mac"), ada.store);

	const answer = await runInDurableObject(ada.stub(), async (store, { storage }) => {
		const isRead = Promise.withResolvers<void>();
		const isChecked = Promise.withResolvers<void>();
		const goOn = Promise.withResolvers<void>();
		const empty = Promise.withResolvers<void>();
		const verify = crypto.subtle.verify.bind(crypto.subtle);
		const getAlarm = storage.getAlarm.bind(storage);
		let signatures = 3;

		// The last of its signatures is found good only when the time has come.
		const checking = vi
			.spyOn(SubtleCrypto.prototype, "verify")
			.mockImplementation(async (...given: Parameters<typeof verify>) => {
				const good = await verify(...given);
				signatures -= 1;

				if (signatures === 0) {
					isChecked.resolve();
					await goOn.promise;
				}

				return good;
			});

		const reading = vi.spyOn(storage, "getAlarm").mockImplementationOnce(async () => {
			const at = await getAlarm();
			isRead.resolve();
			await empty.promise;

			return at;
		});

		const registering = store.register(
			{ person: ada.name, signIn: KEPT, expiresAt: Infinity },
			body,
			{},
		);

		await isChecked.promise;
		const ending = store.alarm();
		await isRead.promise;

		const [first, then] = turns < 0 ? [goOn, empty] : [empty, goOn];
		first.resolve();

		for (let turn = 0; turn < Math.abs(turns); turn += 1) {
			// oxlint-disable-next-line no-await-in-loop -- so many turns later
			await Promise.resolve();
		}

		then.resolve();
		const [registered, ended] = await Promise.allSettled([registering, ending]);
		checking.mockRestore();
		reading.mockRestore();

		return { registered, ended };
	});

	return { ...answer, listed: (await ada.devices()).devices.length };
};

describe("a sign-in that ended, of a person who never used Connect", () => {
	it("can't begin a store, and nothing at all is left after ten minutes", async () => {
		const ada = newPerson();
		await ada.endSignIn(LOST);

		for (const minutes of [0, 5, 4.9]) {
			moveOn(ada.store, minutes * MINUTE);
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await ada.alarm();
			// oxlint-disable-next-line no-await-in-loop -- as above
			await evictDurableObject(ada.stub());
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await answerOf(await ada.register(await newDevice("mac", "Mac"), LOST))).toBe(
				UNAUTHORIZED,
			);
		}

		expect(await asks(ada, KEPT)).toBe("200");
		expect(Object.keys(await rowsOf(ada))).toEqual(["ended_sign_ins"]);
		moveOn(ada.store, 0.1 * MINUTE);
		await ada.alarm();

		expect(await left(ada)).toEqual(NOTHING);
		await evictDurableObject(ada.stub());
		expect(await left(ada)).toEqual(NOTHING);
	});

	it("is refused its ten minutes where another ended before it, with no alarm for a time gone by", async () => {
		const ada = newPerson();
		await ada.endSignIn(KEPT);
		moveOn(ada.store, 6 * MINUTE);
		await ada.endSignIn(LOST);
		moveOn(ada.store, 6 * MINUTE);
		await ada.alarm();

		expect(await asks(ada, LOST)).toBe(UNAUTHORIZED);
		expect((await left(ada)).alarm).toBeGreaterThan(timeOf(ada.store));
		moveOn(ada.store, 4 * MINUTE);
		await ada.alarm();
		expect(await left(ada)).toEqual(NOTHING);
	});

	it("leaves what another of their sign-ins registered meanwhile, and only the refusal goes", async () => {
		const ada = newPerson();
		await ada.endSignIn(LOST);
		const mac = await newDevice("mac", "Study Mac");
		expect((await ada.register(mac, KEPT)).status).toBe(200);
		const { ended_sign_ins: ended, ...before } = await rowsOf(ada);
		expect(ended).toHaveLength(1);
		moveOn(ada.store, 10 * MINUTE);
		await ada.alarm();

		expect(await rowsOf(ada)).toEqual(before);
		expect((await left(ada)).alarm).toBeNull();
	});

	it("never takes with it what is registered just as its ten minutes are up", async () => {
		const lost: Array<string> = [];

		for (let turns = -40; turns <= 40; turns += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one store after another
			const { registered, ended, listed } = await registeredAsItEnds(turns);

			const isKept =
				registered.status === "fulfilled" && "value" in registered.value && listed === 1;

			if (!isKept || ended.status !== "fulfilled") {
				lost.push(
					`${turns} turns later: ${JSON.stringify(registered)}, ${ended.status}, ${listed}`,
				);
			}
		}

		expect(lost).toEqual([]);
	});
});

describe("a sign-in that ended, and an account that was deleted", () => {
	const PEOPLE = [
		["who used Connect", async () => (await household()).ada],
		["who never did", async () => newPerson()],
	] as const;

	it.each(PEOPLE)(
		"keeps the account refused, where the sign-in ended first: one %s",
		async (_who, of) => {
			const ada = await of();
			await ada.endSignIn(LOST);
			moveOn(ada.store, 5 * MINUTE);
			await ada.erase();
			moveOn(ada.store, 5 * MINUTE);
			await ada.alarm();
			expect([await asks(ada, LOST), await asks(ada, KEPT)]).toEqual([
				"410 account.deleted",
				"410 account.deleted",
			]);
			moveOn(ada.store, 5 * MINUTE);
			await ada.alarm();

			expect(await left(ada)).toEqual(NOTHING);
		},
	);

	it.each(PEOPLE)("keeps the sign-in out, where it ended later: one %s", async (_who, of) => {
		const ada = await of();
		await ada.erase();
		moveOn(ada.store, 5 * MINUTE);
		await ada.endSignIn(LOST);
		expect(await asks(ada, KEPT)).toBe("410 account.deleted");
		// As where it is asked again, by whoever wasn't told that it was done.
		await ada.erase();
		moveOn(ada.store, 6 * MINUTE);
		await ada.alarm();

		const answer = await answerOf(await ada.register(await newDevice("mac", "Study Mac"), LOST));
		expect(["401 auth.unauthorized", "410 account.deleted"]).toContain(answer);
		moveOn(ada.store, 4 * MINUTE);
		await ada.alarm();
		expect(await left(ada)).toEqual(NOTHING);
	});
});

describe("what a sign-in asks in the very moment it ends", () => {
	interface Scene {
		readonly ada: Person;
		readonly work: Device;
		readonly phone: Device;
		readonly window: string;
	}

	const STEPS = {
		"a device registered": async ({ ada }) => {
			const body = await registrationOf(await newDevice("mac", "Their Mac"), ada.store);
			const device = await Effect.runPromise(checked(ada.store, body));

			return register(ada.store, { person: ada.name, ...BY_LOST }, device);
		},
		"a device registered again": async ({ ada, phone }) => {
			const body = await registrationOf(phone, ada.store);
			const device = await Effect.runPromise(checked(ada.store, body));

			return register(ada.store, { person: ada.name, ...BY_LOST }, device);
		},
		"a removal": async ({ work }) =>
			remove(BY_LOST, { ask: madeId(), device: work.id }, "everything"),
		"a window opened": async ({ phone }) => openWindow(BY_LOST, phone.id),
		"a window joined": async ({ window }) => pair(BY_LOST, window, undefined),
	} satisfies Record<string, (scene: Scene) => Promise<Effect.Effect<unknown, Refusal, Services>>>;

	it.each<[string, (scene: Scene) => Promise<Effect.Effect<unknown, Refusal, Services>>]>(
		Object.entries(STEPS),
	)("comes before the end, or not at all: %s", async (_what, stepOf) => {
		const { ada, work, phone } = await household();
		const step = await stepOf({ ada, work, phone, window: (await opened(ada, phone, KEPT)).id });

		const { answered, atEnd, after } = await inside(ada, async ({ take, rows }) => {
			let came = "";
			let ended: ReturnType<typeof rows> = {};

			// A change is under way as the sign-in asks, and still is as it ends. So what it asked is the
			// next to be let in, and the end comes after that.
			const before = change(Effect.promise(async () => scheduler.wait(40)));

			const asked = Effect.match(step, {
				onFailure: ({ code }) => {
					came = code;
				},
				onSuccess: () => {
					came = "done";
				},
			});

			const ending = Effect.gen(function* () {
				yield* Effect.promise(async () => scheduler.wait(20));
				yield* endIt(LOST, 5 * MINUTE);
				ended = rows();
			});

			await take(Effect.all([before, asked, ending], { concurrency: "unbounded" }));

			return { answered: came, atEnd: ended, after: rows() };
		});

		expect(answered).toBe("done");
		expect(atEnd["ended_sign_ins"]).toHaveLength(1);
		expect(after).toEqual(atEnd);
	});
});
