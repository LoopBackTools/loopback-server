/**
 * What an app tells the person of a removal: of each Mac that it knew, whom it shut out, or that it isn't
 * confirmed. Nothing here believes the service. It hands the Macs their orders, so it could ask one for
 * another device and show that true answer, show an old one, or leave a Mac out.
 */
import type { Order, RemovalAnswer, ShutOut } from "../../src/contract/index.ts";
import { madeId } from "./between.ts";
import { machineOf } from "./device.ts";
import type { Device } from "./device.ts";
import { removedBytes, verified } from "./signed.ts";
import type { Removing } from "./signed.ts";

export type Told = ReadonlyArray<ShutOut> | "not confirmed";

/** One press of a person's, with a number of its own, and the Macs the app knew as it was pressed. */
export class Press {
	readonly ask = madeId();
	readonly #macs: ReadonlyArray<Device>;
	readonly #target: Pick<Removing, "device" | "entry">;

	/** Whom each Mac shut out, by its id and for this press alone: the service may use an order twice. */
	readonly #checked = new Map<string, ReadonlyArray<ShutOut>>();

	constructor(macs: ReadonlyArray<Device>, target: Pick<Removing, "device" | "entry">) {
		this.#macs = [...macs];
		this.#target = target;
	}

	/**
	 * Asks for the answer of each Mac that hasn't given a good one, and checks it against what was asked
	 * here: over anything else, the Mac's signature isn't good.
	 */
	async told(
		orders: ReadonlyArray<Order>,
		answerTo: (order: string) => Promise<RemovalAnswer | undefined>,
	): Promise<ReadonlyArray<Told>> {
		return Promise.all(
			this.#macs.map(async (mac) => {
				const order = orders.find((each) => each.mac === mac.id)?.id;

				if (!this.#checked.has(mac.id) && order !== undefined) {
					const { out = [], proof } = (await answerTo(order)) ?? {};
					const asked = { order, ask: this.ask, ...this.#target };

					if (
						proof !== undefined &&
						(await verified(
							machineOf(mac).public,
							proof.signature,
							removedBytes(asked, out, proof.seen),
						))
					) {
						this.#checked.set(mac.id, out);
					}
				}

				return this.#checked.get(mac.id) ?? "not confirmed";
			}),
		);
	}
}
