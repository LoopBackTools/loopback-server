import type { MacDoing, Presence } from "../contract/index.ts";
import { HEARD_WITHIN, UPDATING_FOR } from "../domain/limits.ts";

/** What says whether a Mac can be reached: what it last said it was doing, and when it was heard. */
export interface Heard {
	readonly doing: MacDoing | null;
	readonly saidAt: number | null;
	readonly heardAt: number | null;
}

/**
 * Whether a Mac can be reached at `now`. One that said it was updating is, connected or not, for 5
 * minutes. One that said it was going to sleep is asleep until it says otherwise.
 */
export const presenceOf = ({ doing, saidAt, heardAt }: Heard, now: number): Presence => {
	if (doing === "asleep") {
		return "asleep";
	}

	if (doing === "updating" && saidAt !== null && now - saidAt < UPDATING_FOR) {
		return "updating";
	}

	return doing === "awake" && heardAt !== null && now - heardAt <= HEARD_WITHIN
		? "online"
		: "offline";
};
