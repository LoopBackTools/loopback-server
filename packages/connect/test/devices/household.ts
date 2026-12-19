/** A person's devices, set up for a test against a service in its hands. */
import type { Seen } from "../../src/contract/index.ts";
import { newPerson, until } from "../service/service.ts";
import { Between } from "./between.ts";
import type { Call } from "./between.ts";
import { newDevice } from "./device.ts";
import type { Device } from "./device.ts";
import { Time } from "./lines.ts";
import type { Service, Wire } from "./lines.ts";
import { Mac } from "./mac.ts";
import { readFromMac } from "./messages.ts";
import type { Removal } from "./messages.ts";
import { typeBoth } from "./pairing.ts";
import type { Target } from "./pairing.ts";
import { Phone } from "./phone.ts";
import { through } from "./through.ts";

/** How often the service sends one order again on one connection. */
const SENT_AGAIN = 5;

/** A service that keeps a Mac's `seen` and its orders as the contract's section 4 says. */
export class Keeper {
	/** The last `seen` it kept. */
	held: Seen | undefined;

	/** The orders that wait for the Mac, oldest first. */
	orders: Array<Removal> = [];

	/** A newer pass for the Mac, which each first `seen` then brings. */
	pass: string | undefined;

	/** Takes a Mac's call, and tells it what is first on a connection. */
	async serve(call: Call): Promise<Wire> {
		const wire = call.take();
		const { orders } = this;
		const again = new Map<string, number>();

		wire.onSaid((text) => {
			this.#answer(wire, text, again);
		});
		await wire.give({
			said: JSON.stringify({
				type: "seen",
				seen: this.held,
				waiting: orders.length,
				pass: this.pass,
			}),
		});

		for (const order of orders) {
			void wire.give({ said: JSON.stringify(order) });
		}

		await wire.quiet();

		return wire;
	}

	/** Answers one message. `again` is how often each order was sent again on this connection. */
	#answer(wire: Wire, text: string, again: Map<string, number>): void {
		const { held } = this;
		const message = readFromMac(text);
		const named = message.held === held?.print;

		if (named && message.seen.number > (held?.number ?? -1)) {
			this.held = message.seen;
		}

		void wire.give({ said: JSON.stringify({ type: "seen", seen: held }) });

		if (message.type === "removed") {
			const order = this.orders.find((one) => one.order === message.order);
			const times = again.get(message.order) ?? 0;

			if (named && this.held?.print === message.seen.print) {
				this.orders = this.orders.filter((one) => one !== order);
			} else if (order !== undefined && times < SENT_AGAIN) {
				again.set(message.order, times + 1);
				void wire.give({ said: JSON.stringify(order) });
			}
		}
	}
}

/** A Mac that is registered and on, with a service in the tester's hands that has been honest so far. */
export const macAtHome = async (name = "Study Mac") => {
	const between = new Between();
	const time = new Time();
	const keeper = new Keeper();
	const mac = new Mac({ device: await newDevice("mac", name), service: between, time });
	const on = mac.turnOn();
	const wire = await keeper.serve(await between.call());
	await on;

	return { between, time, keeper, mac, wire };
};

export const newPhone = async (service: Service, time: Time, name = "Phone") =>
	new Phone(await newDevice("phone", name), service, time);

interface Holder {
	readonly hold: Mac["hold"];
}

interface Joiner {
	readonly join: Mac["join"];
}

/** Pairs two devices the honest way, with digits typed both ways. */
export const pair = async (
	holder: Holder | Pick<Phone, "hold">,
	joiner: Joiner,
	targets: ReadonlyArray<Target>,
) => {
	const holding = await holder.hold(targets);

	return typeBoth(holding, await joiner.join(holding.window));
};

/** A Mac with a phone on its list. */
export const macWithPhone = async () => {
	const home = await macAtHome();
	const phone = await newPhone(home.between, home.time);
	await pair(home.mac, phone, [home.mac]);
	await home.wire.quiet();

	return { ...home, phone };
};

/** An entry of a device's, on a Mac's list. */
export const entryOf = (mac: Mac, { id }: Pick<Device, "id">) => {
	const entry = mac.listed.find((one) => one.id === id);

	if (entry === undefined) {
		throw new Error("It isn't on the list.");
	}

	return entry;
};

/** The target a phone has of a Mac whose door it got through. */
export const targetOf = async (phone: Phone, mac: Mac): Promise<Target> => {
	const reached = await phone.reach(mac);

	if ("why" in reached) {
		throw new Error(`It can't reach that Mac: ${reached.why}`);
	}

	return reached.target;
};

/** What something comes to, or a failure that says it never came: a test that just waits shows nothing. */
export const soon = async <Came>(coming: Promise<Came>): Promise<Came> =>
	Promise.race([
		coming,
		new Promise<never>((_resolve, reject) => {
			setTimeout(() => {
				reject(new Error("It never came."));
			}, 5000);
		}),
	]);

/** Ada, with a Mac of hers that is registered with the real service and has its door open. */
export const reallyHome = async () => {
	const ada = newPerson();
	const service = through(ada);
	const time = new Time();
	const mac = new Mac({ device: await newDevice("mac", "Study Mac"), service, time });

	await mac.turnOn();
	await until(async () => mac.storage.read()?.expecting === undefined);

	return { ada, service, time, mac };
};
