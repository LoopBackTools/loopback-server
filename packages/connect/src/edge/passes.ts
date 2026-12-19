import { Predicate } from "effect";
import { PASS_KEY_LENGTH } from "../domain/pass.ts";
import type { PassKeys } from "../domain/pass.ts";

/** What Connect reads of a deployment's environment by itself. */
export interface ConnectBindings {
	/**
	 * The key every Mac's pass is made with: the base64 of 32 random bytes, a secret every deployment sets,
	 * such as `openssl rand -base64 32` makes. While it is being changed it is two, with a comma between:
	 * both are taken, and the first makes new passes. Without one it can use, Connect answers every call
	 * that it isn't configured.
	 */
	readonly CONNECT_KEY: string;
}

/** What `CONNECT_KEY` must be, as a Worker given none it can use is told: never what it was. */
export const KEY_UNSET =
	"CONNECT_KEY must be set, to the base64 of 32 random bytes, such as `openssl rand -base64 32` makes, as a secret. While it is being changed it is two of them with a comma between, and the first makes new passes.";

/** The bytes one key's base64 holds, padded as base64 is; none for text that isn't a key. */
const keyOf = (text: string) => {
	try {
		const bytes = Uint8Array.fromBase64(text, { lastChunkHandling: "strict" });

		return bytes.length === PASS_KEY_LENGTH ? bytes : undefined;
	} catch {
		return undefined;
	}
};

/** The secret as the platform hands it over, where a deployment may have set it to anything, or not at all. */
interface Given {
	readonly CONNECT_KEY?: unknown;
}

/** The deployment's keys for passes, or none where `CONNECT_KEY` is unset, or is anything else. */
export const passKeysOf = ({ CONNECT_KEY: value }: Given): PassKeys | undefined => {
	if (!Predicate.isString(value)) {
		return undefined;
	}

	const [making, other, ...more] = value.split(",").map(keyOf);

	// One that can't be read is a mistake, and never passed over: the Macs with its passes would be refused.
	if (making === undefined || more.length > 0) {
		return undefined;
	}

	if (!value.includes(",")) {
		return [making];
	}

	return other === undefined ? undefined : [making, other];
};
