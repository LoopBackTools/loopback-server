/**
 * When a service that says nothing may open a Mac's door, by the contract's two rules (section 4): it
 * accepted this Mac in the last 24 hours, and has given no answer at all for 10 seconds.
 */
import type { Time } from "./lines.ts";

/** How long a call, or the calls since the first that got nothing, go without an answer before the door opens. */
export const SILENT_FOR = 10_000;

/** How long an acceptance lasts, asleep or not. */
export const ACCEPTED_FOR = 24 * 3_600_000;

/** All of it is memory: a daemon that has just started was never accepted. */
export class Silence {
	readonly #time: Time;

	/** When the service last accepted this Mac, by the clock that runs during sleep. */
	#acceptedAt: number | undefined;

	/** When the first call of this silence was made, if none since was answered. */
	#began: number | undefined;

	constructor(time: Time) {
		this.#time = time;
	}

	/** A first `seen` was accepted, or a `ping` answered on the connection it came on. */
	accepted(): void {
		this.#acceptedAt = this.#time.always();
	}

	/**
	 * Connect was turned off or moved, a removal waits, or the list is behind. Whatever else keeps the door
	 * shut is held until the next acceptance, so it needs no word here.
	 */
	isAcceptedNoMore(): void {
		this.#acceptedAt = undefined;
	}

	/** How long the last acceptance still lasts: nothing, if there is none. */
	get lasts(): number {
		return this.#acceptedAt === undefined
			? 0
			: Math.max(0, this.#acceptedAt + ACCEPTED_FOR - this.#time.always());
	}

	/** A call for a connection is made. */
	called(): void {
		this.#began ??= this.#time.awake();
	}

	/** Anything was answered, or nothing from before now counts, as after a sleep. */
	ends(): void {
		this.#began = undefined;
	}

	/** How long until this silence has been long enough: not a number of any use before a call is made. */
	get left(): number {
		return this.#began === undefined
			? Number.POSITIVE_INFINITY
			: Math.max(0, this.#began + SILENT_FOR - this.#time.awake());
	}

	get isLong(): boolean {
		return this.left === 0;
	}
}
