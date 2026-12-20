/**
 * Which of the person's other Macs this Mac's agents may call, from what the service last said of them.
 * Only the app can make a Mac forget another's keys, and it may not be opened for days. Until then a
 * Mac that was stolen and removed could still be given work, so no call goes to one that is gone. Nor
 * does one go by an old answer for ever, or whoever keeps the service from this Mac would keep it there.
 */
import type { Time } from "./lines.ts";

const GOOD_FOR = 300_000;

const ASKED_EVERY = 60_000;

/** How long the last good answer stands where no other comes, asleep or not, from when it was asked for. */
const STANDS_FOR = 24 * 3_600_000;

/** An agent's open connection to another Mac. */
export interface AgentCall {
	readonly isOpen: () => boolean;
	readonly close: () => void;
}

export class AgentCalls {
	readonly #time: Time;
	readonly #ask: () => Promise<ReadonlyArray<string> | undefined>;

	/** The last good answer, and when it was asked for. */
	#told: { readonly macs: ReadonlySet<string>; readonly at: number } | undefined;
	#askedAt: number | undefined;
	#asking: Promise<void> | undefined;
	#isWatching = false;
	readonly #open = new Map<symbol, string>();

	/** Made anew whenever all that was told is dropped, so that an answer on its way then isn't kept. */
	#round = Symbol("round");

	/** `ask` gives the ids of the other Macs, or nothing when there was no good answer. */
	constructor(time: Time, ask: () => Promise<ReadonlyArray<string> | undefined>) {
		this.#time = time;
		this.#ask = ask;
	}

	/** Opens a connection to a Mac, or says why none is opened. */
	async call(mac: string): Promise<AgentCall | { readonly why: string }> {
		if (this.#told === undefined || this.#time.always() - this.#told.at > GOOD_FOR) {
			await this.#refresh();
		}

		this.#forgetIfOld();

		if (this.#told === undefined) {
			return { why: "the service hasn't said which Macs there are" };
		}

		if (!this.#told.macs.has(mac)) {
			return { why: "that Mac is gone" };
		}

		const call = Symbol("call");
		this.#open.set(call, mac);
		void this.#watch();

		return {
			isOpen: () => {
				this.#forgetIfOld();

				return this.#open.has(call);
			},
			close: () => {
				this.#open.delete(call);
			},
		};
	}

	/** Ends every call, as when Connect stops on this Mac. */
	end(): void {
		this.#open.clear();
	}

	/** Drops what was said so far, and every call with it. */
	forget(): void {
		this.#round = Symbol("round");
		this.#told = undefined;
		this.#askedAt = undefined;
		this.#asking = undefined;
		this.#open.clear();
	}

	#forgetIfOld(): void {
		if (this.#told !== undefined && this.#time.always() - this.#told.at >= STANDS_FOR) {
			this.forget();
		}
	}

	/** Asks, at most once a minute. Where that gives no good answer, the last good one stands. */
	async #refresh(): Promise<void> {
		const now = this.#time.always();

		if (this.#askedAt === undefined || now - this.#askedAt >= ASKED_EVERY) {
			this.#askedAt = now;
			this.#asking = this.#hear(now, this.#round);
		}

		await this.#asking;
	}

	async #hear(at: number, round: symbol): Promise<void> {
		const macs = await this.#ask();

		if (macs === undefined || this.#round !== round) {
			return;
		}

		this.#told = { macs: new Set(macs), at };

		for (const [call, mac] of this.#open) {
			if (!this.#told.macs.has(mac)) {
				this.#open.delete(call);
			}
		}
	}

	/** Asks every 5 minutes, for as long as any call is open. */
	async #watch(): Promise<void> {
		if (this.#isWatching) {
			return;
		}

		this.#isWatching = true;

		while (this.#open.size > 0) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await this.#time.wait(GOOD_FOR);

			if (this.#open.size > 0) {
				// oxlint-disable-next-line no-await-in-loop -- as above
				await this.#refresh();
			}
		}

		this.#isWatching = false;
	}
}
