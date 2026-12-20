/** A person's devices, set up for a test against a service in its hands. */
import type { Seen } from "../../src/contract/index.ts";
import { newPerson, until } from "../service/service.ts";
import { newSigner } from "./allowed.ts";
import { Between, holdingBack } from "./between.ts";
import type { Call } from "./between.ts";
import { newDevice, statementOf } from "./device.ts";
import type { Device } from "./device.ts";
import { Time } from "./lines.ts";
import type { Service, Wire } from "./lines.ts";
import { FIRST_CALL, Mac } from "./mac.ts";
import type { MacSetup } from "./mac.ts";
import { readFromMac } from "./messages.ts";
import type { Removal } from "./messages.ts";
import { typeBoth } from "./pairing.ts";
import type { Approval, Target } from "./pairing.ts";
import { Phone } from "./phone.ts";
import { approveBytes, isSameAsked, transcriptOf } from "./signed.ts";
import type { Both } from "./signed.ts";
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
				waiting: orders.map(({ order }) => order),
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
			const order = this.orders.find((one) => isSameAsked(one, message));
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

/** A Mac whose daemon has run for a second, so that it may call its service. */
const running = (setup: MacSetup): Mac => {
	const mac = new Mac(setup);
	setup.time.pass(FIRST_CALL);

	return mac;
};

/** The same Mac, its daemon started anew, and that second over. */
export const restarted = (mac: Mac): Mac => {
	const again = mac.restarted();
	again.setup.time.pass(FIRST_CALL);

	return again;
};

/** Another copy of a Mac, as `copied` gives it, and that second over. */
export const copyOf = (mac: Mac): Mac => {
	const copy = mac.copied();
	copy.setup.time.pass(FIRST_CALL);

	return copy;
};

/** A new Mac at a service, whose daemon may call it, with a signed list that is good. */
export const macAt = async (service: Service, time: Time, name = "Study Mac") => {
	const { sign, shelf } = await newSigner();
	const mac = running({ device: await newDevice("mac", name), service, time, shelf });

	return { mac, sign, shelf };
};

/** A Mac that is registered and on, with a service in the tester's hands that has been honest so far. */
export const macAtHome = async (name = "Study Mac") => {
	const between = new Between();
	const time = new Time();
	// So that a test can say exactly when the Mac tries again.
	time.chance = () => 0;
	const keeper = new Keeper();
	const { mac, sign, shelf } = await macAt(between, time, name);
	const on = mac.turnOn();
	const wire = await keeper.serve(await between.call());
	await on;

	return { between, time, keeper, mac, wire, sign, shelf };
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

/** Moves the Mac's clocks on to its next try, once it waits to make one. */
export const nextTry = async (time: Time, millis = 1000) => {
	await until(async () => time.isDue(millis));
	time.pass(millis);
};

/** Ada, with a Mac of hers that is registered with the real service and has its door open. */
export const reallyHome = async () => {
	const ada = newPerson();
	const back = holdingBack(through(ada));
	const { service } = back;
	const time = new Time();
	const { mac, shelf } = await macAt(service, time);
	await mac.turnOn();
	await until(async () => mac.storage.read()?.expecting === undefined);

	return { ada, service, back, time, mac, shelf };
};

/** An approval of `joiner` for `target`, signed by `holder` as a holder signs one. */
export const approvalOf = async (
	holder: Phone | Mac,
	joiner: Phone | Mac,
	target: Pick<Target, "id">,
	number: string,
): Promise<Approval> => {
	const random = "AAAAAAAAAAAAAAAAAAAAAA";

	const sides: Both = {
		holder: { statement: statementOf(holder.device, "holder"), random },
		joiner: { statement: statementOf(joiner.device, "joiner"), random },
	};

	const over = await transcriptOf(sides);

	return {
		both: sides,
		proof: await joiner.self.prove("joiner", sides),
		agents: "no",
		number,
		signature: await holder.device.approval.sign(approveBytes(over, target.id, number, "no")),
	};
};
