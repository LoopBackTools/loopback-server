/**
 * A phone, written from the contract alone: it is added by a device the person has, keeps the Macs
 * that were named to it by their true ids, and can then add others to those Macs itself.
 */
import { registrationOf, signEach } from "./device.ts";
import type { Device } from "./device.ts";
import type { Service, Time } from "./lines.ts";
import type { Barred, Mac, Visit } from "./mac.ts";
import { joinWindow, Macs, openWindow } from "./pairing.ts";
import type { Holding, Joining, Self, Target } from "./pairing.ts";
import {
	grantBytes,
	idOf,
	proofBytes,
	readSquareCode,
	seenBytes,
	transcriptOf,
	verified,
} from "./signed.ts";
import type { Agents, Entry, Grant } from "./signed.ts";
import { ALG } from "./keys.ts";

/** A connection to a Mac's door, and the Mac as a holder can approve on it. */
export interface Reached {
	readonly visit: Visit;
	readonly target: Target;
}

/**
 * Goes to a Mac's door, with the last `seen` it gave. Only a Mac that shows the machine key this
 * device kept is the one it meant.
 */
export const reach = async (
	device: Device,
	macs: Macs,
	mac: Mac,
): Promise<Reached | Pick<Barred, "why" | "since">> => {
	const kept = macs.get(mac.id);

	// What it shows is its whole key, and what is kept is the id of the true one.
	if (kept === undefined || (await idOf(mac.machine)) !== kept.id) {
		return { why: "not a Mac it knows" };
	}

	const visit = await mac.knock(device.person.public, macs.seenOf(mac.id));

	if ("why" in visit) {
		const { why, since, seen: theirs } = visit;
		const last = macs.seenOf(mac.id);

		// The one it has is never replaced by this one.
		const isOld =
			theirs !== undefined &&
			last !== undefined &&
			(await verified(mac.machine, theirs.sig, seenBytes(theirs.number, theirs.print))) &&
			(theirs.number < last.number ||
				(theirs.number === last.number && theirs.print !== last.print));

		return {
			why: isOld ? "it uses an old list" : why,
			...(since !== undefined && { since }),
		};
	}

	const { number, print, sig } = visit.seen;

	if (await verified(mac.machine, sig, seenBytes(number, print))) {
		macs.setSeen(mac.id, visit.seen);
	}

	return {
		visit,
		target: {
			...kept,
			number: async () => {
				let given: string | undefined;

				await visit.ask(async () => {
					given = mac.freshNumber();

					return "given";
				});

				return given;
			},
			approve: async (approval) => visit.ask(async () => mac.approve(approval)),
		},
	};
};

/** Signs a grant with a device's approval key, over a number of the Mac's. The whole key goes with it. */
export const signGrant = async (
	device: Device,
	mac: string,
	number: string,
	entry: Entry,
	approver: string,
): Promise<Grant> => ({
	alg: ALG,
	approval: device.approval.public,
	signature: await device.approval.sign(grantBytes(mac, number, entry, approver)),
});

export class Phone {
	readonly device: Device;
	readonly macs = new Macs();
	readonly #service: Service;
	readonly #time: Time;
	readonly #windows: Array<number> = [];

	constructor(device: Device, service: Service, time: Time) {
		this.device = device;
		this.#service = service;
		this.#time = time;
	}

	get self(): Self {
		return {
			device: this.device,
			known: () => this.macs.known(),
			prove: async (side, both) =>
				signEach(this.device, proofBytes(side, await transcriptOf(both))),
			keep: (macs, store) => {
				this.macs.keep(macs, store);
			},
		};
	}

	/** Joins a window the person picked, to type digits both ways. */
	async join(window: string): Promise<Joining> {
		return joinWindow(this.self, this.#service, window);
	}

	/** Reads a square code with the camera, and joins the window it names. Nothing, if it isn't one. */
	async scan(text: string): Promise<Joining | undefined> {
		const scan = readSquareCode(text);

		return scan && joinWindow(this.self, this.#service, scan.window, scan);
	}

	async hold(targets: ReadonlyArray<Target>, agents: Agents = "no"): Promise<Holding> {
		return openWindow(this.self, this.#service, this.#time, this.#windows, targets, agents);
	}

	async reach(mac: Mac): Promise<Reached | Pick<Barred, "why" | "since">> {
		const reached = await reach(this.device, this.macs, mac);

		if ("why" in reached) {
			return reached;
		}

		// Nothing but this phone ends its connection to a Mac that was stolen: that Mac's door obeys nobody.
		const { visit } = reached;
		const since = this.macs.sinceOf(mac.id);
		const isKept = () => since !== undefined && this.macs.sinceOf(mac.id) === since;

		return {
			...reached,
			visit: {
				...visit,
				isOpen: () => isKept() && visit.isOpen(),
				ask: async (answer) => (isKept() ? visit.ask(answer) : "that Mac is gone"),
				send: async () => isKept() && visit.send(),
			},
		};
	}

	/**
	 * The person signed in again on this phone. It registers anew, under the name it had, only if it is
	 * still among their devices and isn't leaving them: one that was removed never puts itself back.
	 * Whether it registered.
	 */
	async signedInAgain(): Promise<boolean> {
		const devices = await this.#service.devices();

		const listed = devices?.find(
			({ id, kind, leaving }) => id === this.device.id && kind === "phone" && !leaving,
		);

		if (listed === undefined) {
			return false;
		}

		const { name } = listed;
		const registration = await registrationOf({ ...this.device, name }, this.#service.store);

		return "done" in (await this.#service.register(registration));
	}

	/** Asks a service for its person's devices. Only a good answer says that a Mac is gone. */
	async refresh(service = this.#service): Promise<void> {
		const devices = await service.devices();

		if (devices !== undefined) {
			this.macs.forgetGone(service.store, devices);
		}
	}
}
