/** How long a Mac waits before it calls a service again, as the contract's section 4 says. */
import type { Time } from "./lines.ts";

const FIRST = 1000;

/** The longest wait. */
const MOST = 60_000;

/** The longest where the Mac itself may be at fault, which is after these codes. */
const MOST_IF_OURS = 300_000;

const OURS = new Set([4005, 4009]);

/** A connection that held for this long has the waits start from the beginning. */
export const HELD = 60_000;

/** Each wait is up to this much of it shorter, so that all Macs don't come back at the same moment. */
const VARIED = 0.1;

/** How a try ended. */
export interface Ended {
	/** The code its connection was closed with, if it got as far as one. */
	readonly code?: number | undefined;

	/** Whether the Mac left it itself, as it couldn't open the door any more. */
	readonly isLeft?: boolean;

	/** Whether the next is made at once, as after a refusal that says what to do otherwise. */
	readonly isAtOnce?: boolean;
}

/** The waits between the tries at one service, each twice the last. */
export class Waits {
	readonly #time: Time;
	#last = 0;

	/** Whether a connection that the Mac leaves may be followed by the next at once, as the first may. */
	#isFirstLeft = true;

	constructor(time: Time) {
		this.#time = time;
	}

	/** The next wait, after a try that ended so. */
	next({ code, isLeft = false }: Ended = {}): number {
		const isOurs = code !== undefined && OURS.has(code);

		if (isLeft && this.#isFirstLeft && !isOurs) {
			this.#isFirstLeft = false;

			return 0;
		}

		this.#last = this.#last === 0 ? FIRST : Math.min(this.#last * 2, isOurs ? MOST_IF_OURS : MOST);

		return this.#last * (1 - VARIED * this.#time.chance());
	}

	/** They start from the beginning: after a sleep, with a network again, or once a connection held. */
	again(): void {
		this.#last = 0;
		this.#isFirstLeft = true;
	}
}
