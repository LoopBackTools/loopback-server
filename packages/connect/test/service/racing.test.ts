import { Effect } from "effect";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FromMac } from "../../src/contract/index.ts";
import { checked, register } from "../../src/store/devices.ts";
import { erase } from "../../src/store/erasure.ts";
import { hear, leftLive, openLive } from "../../src/store/live.ts";
import { admitMac } from "../../src/store/macs.ts";
import { remove } from "../../src/store/removals.ts";
import { macTag } from "../../src/store/sockets.ts";
import {
	moveTunnel,
	removeTunnel,
	replaceTunnelKey,
	runTunnels,
	setAddress,
	startTunnel,
	tunnelOf,
} from "../../src/store/tunnels.ts";
import { needsPerson, runWaiting, settled } from "../../src/store/waiting.ts";
import { leftWindow, openWindow, pair, passOn } from "../../src/store/windows.ts";
import { machineOf, newDevice, registrationOf } from "../devices/device.ts";
import { madeId } from "../devices/between.ts";
import { PHONE, resetPhone } from "./phone.ts";
import { macOn, newPerson, stranger } from "./service.ts";
import { inside } from "./steps.ts";
import type { Step } from "./steps.ts";
import { CLOUD, resetCloud } from "./tunnels.ts";

beforeEach(() => {
	resetCloud();
	resetPhone();
});

const WAITING = "a".repeat(32);

/**
 * The far ends of the sockets made here, kept for as long as this file runs: an end that nothing holds is
 * collected as garbage sooner or later, which closes the other one too.
 */
const farEnds: Array<WebSocket> = [];

/** A socket that only keeps what it was told. */
const deafSocket = (): WebSocket => {
	const { 0: socket, 1: far } = new WebSocketPair();
	farEnds.push(far);
	socket.accept();

	return socket;
};

/** A person with something under way in every part of their store. */
const underWay = async () => {
	const ada = newPerson();
	const study = await ada.add("mac", "Study Mac");
	const iPhone = await ada.add("phone", "iPhone");
	const mac = macOn(ada, study);
	await mac.call("POST", "/tunnel");
	await expect
		.poll(async () => (await mac.call("GET", "/tunnel")).json())
		.toMatchObject({ status: "ready" });
	await mac.call("POST", "/waiting", { id: WAITING });
	const window = await ada.openWindow(iPhone);
	const device = stranger();
	const ask = madeId();
	const { orders } = await ada.remove({ ask, mac: study.id, device });
	const asked = { order: orders[0]?.id ?? "", ask, device };

	return { ada, study, iPhone, mac, window, asked };
};

type Scene = Awaited<ReturnType<typeof underWay>>;

/** How often anything outside the store was asked. */
const asked = () => CLOUD.calls.length + PHONE.calls.length;

/** Every step that a call, a socket or the store's own alarm may have reached as the account goes. */
const STEPS = {
	"a new phone": async ({ ada }) => {
		const body = await registrationOf(await newDevice("phone", "New"), ada.store);

		return Effect.flatMap(checked(ada.store, body), (device) =>
			register(ada.store, { person: ada.name, signIn: "another", expiresAt: Infinity }, device),
		);
	},
	"the same Mac again": async ({ ada, study }) =>
		Effect.flatMap(checked(ada.store, await registrationOf(study, ada.store)), (device) =>
			register(
				ada.store,
				{ person: ada.name, signIn: `${ada.name}-app`, expiresAt: Infinity },
				device,
			),
		),
	"a Mac let in": ({ study }) =>
		admitMac({ key: machineOf(study).id, nonce: "n", created: Date.now() }),
	"a tunnel": ({ study }) => startTunnel(study.id),
	"a tunnel moved": ({ study }) => moveTunnel(study.id),
	"a tunnel's new key": ({ study }) => replaceTunnelKey(study.id),
	"a tunnel read": ({ study }) => tunnelOf(study.id),
	"a tunnel removed": ({ study }) => removeTunnel(study.id),
	"an address": ({ study }) =>
		setAddress(study.id, { way: "your-address", address: "https://mine.example" }),
	"a connection": ({ study }) =>
		openLive(study.id, { key: "", nonce: "n", created: Date.now() }, Date.now()),
	"a connection that ended": ({ study }) => leftLive(macTag(study.id), Date.now()),
	"something waiting": ({ study }) => needsPerson(study.id, "b".repeat(32)),
	"something settled": ({ study }) => settled(study.id, WAITING),
	"a window": ({ iPhone }) => openWindow({ signIn: "another", expiresAt: Infinity }, iPhone.id),
	"a place in a window": ({ window }) =>
		pair({ signIn: "another", expiresAt: Infinity }, window.id, undefined),
	// The socket is made as the step runs, inside the store: one made out here is another context's, which
	// the store can't close.
	"a word in a window": ({ window }) =>
		Effect.suspend(() => passOn(deafSocket(), `window:${window.id}:joiner`, "hello")),
	"a window left": ({ window }) => leftWindow(`window:${window.id}:holder`),
	"a removal": ({ study }) =>
		remove(
			{ signIn: "another", expiresAt: Infinity },
			{ ask: madeId(), device: study.id },
			"everything",
		),
} satisfies Record<string, (scene: Scene) => Promise<Step> | Step>;

/** The one that changes nothing in this scene whether or not the account goes. */
const CHANGE_NOTHING = ["the same Mac again"];

describe("what was under way as an account was erased", () => {
	it.each(Object.entries(STEPS))("writes nothing back: %s", async (_what, stepOf) => {
		const scene = await underWay();
		const step = await stepOf(scene);

		const [erased, after] = await inside(scene.ada, async ({ take, rows }) => {
			await take(erase(300_000));
			const left = rows();
			await take(step);

			return [left, rows()] as const;
		});

		// The person, to be told apart from one never seen, and the tunnels still to take down.
		expect(Object.keys(erased).toSorted()).toEqual(["person", "tunnels"]);
		expect(after).toEqual(erased);
	});

	it("would have written: the same steps do, in a store that is still there", async () => {
		const unchanged: Array<string> = [];

		for (const [what, stepOf] of Object.entries(STEPS)) {
			// oxlint-disable-next-line no-await-in-loop -- one store after another
			const scene = await underWay();
			// oxlint-disable-next-line no-await-in-loop -- as above
			const step = await stepOf(scene);

			// oxlint-disable-next-line no-await-in-loop -- as above
			const changed = await inside(scene.ada, async ({ take, rows }) => {
				const before = JSON.stringify(rows());
				await take(step);

				return JSON.stringify(rows()) !== before;
			});

			if (!changed) {
				unchanged.push(what);
			}
		}

		expect(unchanged.toSorted()).toEqual(CHANGE_NOTHING.toSorted());
	});

	it.each([
		["state", true],
		["removed", true],
		["state", false],
		["removed", false],
	] as const)(
		"takes a Mac's `%s` whose signature was being checked: erased meanwhile, %s",
		async (type, erasing) => {
			const { ada, study, iPhone, mac, asked: order } = await underWay();
			const seen = await mac.seen(50);
			const out = [{ id: iPhone.id, name: iPhone.name }];

			const message: FromMac =
				type === "state"
					? { type, doing: "awake", version: "1", seen }
					: { type, ...order, out, seen, signature: await mac.removed(order, out, seen) };

			const [before, after] = await inside(ada, async ({ take, rows }) => {
				let was = rows();
				const verify = crypto.subtle.verify.bind(crypto.subtle);

				const checking = vi
					.spyOn(SubtleCrypto.prototype, "verify")
					.mockImplementationOnce(async (...given: Parameters<typeof verify>) => {
						const good = await verify(...given);

						if (erasing) {
							await take(erase(300_000));
							was = rows();
						}

						return good;
					});

				await take(hear(deafSocket(), macTag(study.id), JSON.stringify(message)));
				expect(checking).toHaveBeenCalled();
				checking.mockRestore();

				return [was, rows()] as const;
			});

			expect(JSON.stringify(after) === JSON.stringify(before)).toBe(erasing);
		},
	);

	it.each(["a tunnel being made", "a key being changed", "the phones being told"])(
		"keeps nothing of what was asked outside: %s",
		async (what) => {
			const { ada, study } = await underWay();
			const answer = Promise.withResolvers<void>();

			const [before, after] = await inside(ada, async ({ take, rows }) => {
				const soon = Date.now() + 1000;
				let running: Promise<void>;

				if (what === "a tunnel being made") {
					await take(moveTunnel(study.id));
				} else if (what === "the phones being told") {
					await take(needsPerson(study.id, "c".repeat(32)));
				}

				const first = asked();
				CLOUD.until = answer.promise;
				PHONE.until = answer.promise;

				if (what === "a tunnel being made") {
					running = take(runTunnels(soon));
				} else if (what === "a key being changed") {
					running = take(replaceTunnelKey(study.id));
				} else {
					running = take(runWaiting(soon));
				}

				await vi.waitFor(() => {
					expect(asked()).toBeGreaterThan(first);
				}, 4000);
				await take(erase(300_000));
				const left = rows();
				answer.resolve();
				await running;

				return [left, rows()] as const;
			});

			expect(after).toEqual(before);
		},
	);
});
