import { SqliteClient } from "@effect/sql-sqlite-do";
import { runInDurableObject } from "cloudflare:test";
import { Effect, Layer } from "effect";
import { beforeEach, describe, expect, it } from "vitest";
import { CLOSE } from "../../src/contract/index.ts";
import { remove } from "../../src/store/removals.ts";
import { Sockets, socketsOf } from "../../src/store/sockets.ts";
import { OurTunnels } from "../../src/store/tunnels.ts";
import { PersonsPhone } from "../../src/store/waiting.ts";
import type { Device } from "../devices/device.ts";
import { phone, resetPhone } from "./phone.ts";
import { listen, macOn, newPerson } from "./service.ts";
import type { Person } from "./service.ts";
import { resetCloud, tunnels } from "./tunnels.ts";

type Mac = ReturnType<typeof macOn>;

beforeEach(() => {
	resetCloud();
	resetPhone();
});

const WAITS = "7".padStart(32, "0");

/** Each call a Mac may make, and whether it is of no use to a Mac that is gone, and refused for that. */
const CALLS = [
	[
		"says its address",
		false,
		async (mac: Mac) =>
			mac.call("PUT", "/address", { way: "your-address", address: "https://mac.example.com" }),
	],
	["asks for the other Macs", true, async (mac: Mac) => mac.call("GET", "/macs")],
	["asks for a tunnel", true, async (mac: Mac) => mac.call("POST", "/tunnel")],
	["asks how its tunnel is", false, async (mac: Mac) => mac.call("GET", "/tunnel")],
	["changes its tunnel's key", false, async (mac: Mac) => mac.call("POST", "/tunnel/replace")],
	["moves its tunnel", false, async (mac: Mac) => mac.call("POST", "/tunnel/move")],
	["gives up its tunnel", false, async (mac: Mac) => mac.call("DELETE", "/tunnel")],
	[
		"has something that waits",
		true,
		async (mac: Mac) => mac.call("POST", "/waiting", { id: WAITS }),
	],
	["says that it was settled", false, async (mac: Mac) => mac.call("DELETE", `/waiting/${WAITS}`)],
	["connects", true, async (mac: Mac) => mac.open()],
] as const;

/**
 * Has the store remove `device` itself, by its own removal, right after the `after`th change it makes from
 * now on. Nothing from outside can come at that moment, and the store leaves it to others in between.
 */
const removedAfter = async ({ stub }: Person, device: Device, after: number) =>
	runInDurableObject(stub(), (_store, state) => {
		const { storage } = state;
		const transaction = storage.transaction.bind(storage);
		const done = { changes: 0 };

		const removal = remove(
			{ signIn: "s1", expiresAt: Infinity },
			{ ask: "8".padStart(32, "0"), device: device.id },
			"everything",
		).pipe(
			Effect.provide(
				Layer.mergeAll(
					SqliteClient.layer({ storage }),
					Layer.succeed(Sockets, socketsOf(state)),
					Layer.succeed(OurTunnels, { port: tunnels, changing: new Map() }),
					Layer.succeed(PersonsPhone, { port: phone }),
				),
			),
		);

		storage.transaction = async (change) => {
			try {
				return await transaction(change);
			} finally {
				done.changes += 1;

				if (done.changes === after) {
					await Effect.runPromise(removal);
				}
			}
		};

		return done;
	});

/** What is left of a Mac in its person's store. */
const leftOf = async ({ stub }: Person, { id }: Device) =>
	runInDurableObject(stub(), (_store, { storage }) => {
		const rows = (sql: string) => storage.sql.exec(sql, id).toArray().length;

		return {
			itself: rows("SELECT 1 FROM macs WHERE device = ?"),
			tunnels: rows("SELECT 1 FROM tunnels WHERE mac = ? AND wanted <> 'gone'"),
			waiting: rows("SELECT 1 FROM waiting WHERE mac = ? AND stage <> 'settling'"),
		};
	});

/** What a connection was closed with, where its Mac was removed. One whose Mac wasn't is hung up on. */
const closedOf = async (answer: Response, isRemoved: boolean) => {
	const { closed, socket } = listen(answer);

	if (isRemoved) {
		return closed;
	}

	socket.close();

	return undefined;
};

/** Ada, and the Mac she removes, with a tunnel or without one. */
const scene = async (hasTunnel: boolean) => {
	const ada = newPerson();
	const device = await ada.add("mac", "Study Mac");
	const other = await ada.add("mac", "Work Mac");
	const mac = macOn(ada, device);

	if (hasTunnel) {
		expect((await mac.call("POST", "/tunnel")).status).toBe(202);

		await expect
			.poll(async () => (await mac.call("GET", "/tunnel")).json())
			.toMatchObject({ status: "ready" });
	}

	return { ada, device, other, mac };
};

const NOT_A_ROW = { itself: 0, tunnels: 0, waiting: 0 };

/** What came of one call by a Mac that was removed after the `after`th of the changes it made. */
const cameOf = async (hasTunnel: boolean, after: number, go: (mac: Mac) => Promise<Response>) => {
	const { ada, device, other, mac } = await scene(hasTunnel);
	const done = await removedAfter(ada, device, after);
	const answer = await go(mac);

	const closed =
		answer.webSocket === null ? undefined : await closedOf(answer, done.changes >= after);

	const said = answer.webSocket === null ? await answer.text() : "";

	return {
		/** Whether there were as many changes as that. */
		isRemoved: done.changes >= after,
		left: await leftOf(ada, device),
		said,
		hasKey: said.includes('"key"'),
		namesOther: said.includes(other.id),
		closed,
	};
};

/**
 * A store lets a Mac's call in, and then does what it asks, in a change or more after that. So each call is
 * made as a Mac makes it, with the removal after the first of the store's changes, after the second and so on.
 */
describe("a Mac that is removed while a call of its own is dealt with", () => {
	describe.each([
		["with a tunnel", true],
		["without a tunnel", false],
	] as const)("%s", (_which, hasTunnel) => {
		it.each(CALLS)("leaves nothing as it %s", async (_what, isRefused, go) => {
			const came = [];

			for (const after of [1, 2, 3, 4]) {
				// oxlint-disable-next-line no-await-in-loop -- one after another, each in a store of its own
				came.push(await cameOf(hasTunnel, after, go));
			}

			const [first, ...later] = came.filter(({ isRemoved }) => isRemoved);

			// It was let in, and nothing was done yet: it learns no key, and nothing of the other Macs.
			expect(first).toMatchObject({ left: NOT_A_ROW, hasKey: false, namesOther: false });
			expect(first?.said.includes("mac.unknown")).toBe(isRefused);
			expect(later.map(({ left }) => left)).toEqual(later.map(() => NOT_A_ROW));
			// One that had connected by then hears why that ended.
			expect(
				came.flatMap(({ closed }) => closed ?? []).every((code) => code === CLOSE.removed),
			).toBe(true);
		});
	});
});
