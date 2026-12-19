// A stand-in for the way to a person's phone: what it was told, in order, and the ways it can fail.
import { Effect } from "effect";
import { PhoneUnavailable } from "../../src/store/index.ts";
import type { Phone } from "../../src/store/index.ts";

type Told =
	| ({ readonly what: "waiting" } & Parameters<Phone["waiting"]>[0])
	| ({ readonly what: "settled" } & Parameters<Phone["settled"]>[0]);

export const PHONE = {
	/** Whether this deployment can reach a phone at all. */
	deployed: true,
	down: false,
	/** A call that dies in place of answering. */
	broken: false,
	/** What each call waits for before it is answered, so a test can act while one is under way. */
	until: Promise.resolve(),
	/** Every call that was made, whatever came of it. */
	calls: new Array<Told>(),
};

export const resetPhone = () => {
	PHONE.deployed = true;
	PHONE.down = false;
	PHONE.broken = false;
	PHONE.until = Promise.resolve();
	PHONE.calls = [];
};

const heard = (told: Told) =>
	Effect.gen(function* () {
		PHONE.calls.push(told);
		yield* Effect.promise(async () => PHONE.until);

		if (PHONE.broken) {
			return yield* Effect.die(new Error("The stand-in broke."));
		}

		return PHONE.down ? yield* new PhoneUnavailable() : undefined;
	});

export const phone: Phone = {
	waiting: (of) => heard({ what: "waiting", ...of }),
	settled: (of) => heard({ what: "settled", ...of }),
};
