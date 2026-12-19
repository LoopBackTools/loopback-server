import { Data, Effect } from "effect";
import type { Seen, ShutOut, Side, Statement } from "../contract/index.ts";
import { fields, fromBase64url } from "./bytes.ts";
import { publicKey } from "./keys.ts";
import type { PublicKey } from "./keys.ts";
import { NAME_MAX } from "./limits.ts";

/** What a device says it is, and the bytes each of Connect's signatures the service checks is over. */

/** A statement that breaks a rule: its side, its id, its keys or its name. `message` says which. */
export class StatementInvalid extends Data.TaggedError("StatementInvalid")<{
	readonly message: string;
}> {}

/** A device's keys, each read. */
export interface DeviceKeys {
	readonly person: PublicKey;
	readonly approval: PublicKey;
	readonly machine: PublicKey | undefined;
}

/** A statement that holds. */
export interface Stated {
	readonly id: string;
	readonly kind: Statement["kind"];
	/** In NFC. */
	readonly name: string;
	readonly keys: DeviceKeys;
	/** The statement as one field of what is signed. */
	readonly bytes: Uint8Array<ArrayBuffer>;
}

const refuse = (message: string) => new StatementInvalid({ message });

/** A control character, or one that breaks a line. */
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;

/** A name in NFC, or why it can't be one. */
const nameOf = (name: string): Effect.Effect<string, StatementInvalid> => {
	const written = name.normalize("NFC");
	const length = Array.from(written).length;

	return length < 1 || length > NAME_MAX || !written.isWellFormed() || CONTROL.test(written)
		? Effect.fail(refuse(`A name is 1 to ${NAME_MAX} characters, with no control characters.`))
		: Effect.succeed(written);
};

/** Whether a name is longer than any statement's may be, counted as a statement's is: in NFC. */
export const isNameLong = (name: string): boolean =>
	Array.from(name.normalize("NFC")).length > NAME_MAX;

const keyOf = (text: string) =>
	publicKey(text).pipe(Effect.mapError(() => refuse("A key isn't a P-256 public key.")));

/**
 * Reads a statement that must speak for `side`, holding it to every rule that needs nothing but itself:
 * a Mac has three keys and a phone two, all different, and the id is the right key's own.
 */
export const readStatement = (
	statement: Statement,
	side: Side,
): Effect.Effect<Stated, StatementInvalid> =>
	Effect.gen(function* () {
		if (statement.side !== side) {
			return yield* refuse("The statement speaks for another side.");
		}

		const { kind, keys } = statement;

		if ((kind === "mac") !== (keys.machine !== undefined)) {
			return yield* refuse("A Mac has three keys, and a phone has two.");
		}

		const person = yield* keyOf(keys.person);
		const approval = yield* keyOf(keys.approval);
		const machine = keys.machine === undefined ? undefined : yield* keyOf(keys.machine);
		const every = [person, approval, machine].flatMap((key) => (key === undefined ? [] : [key.id]));

		if (new Set(every).size !== every.length) {
			return yield* refuse("A device's keys are all different.");
		}

		if (statement.id !== (machine ?? person).id) {
			return yield* refuse("The id isn't the key's own.");
		}

		const name = yield* nameOf(statement.name);

		return {
			id: statement.id,
			kind,
			name,
			keys: { person, approval, machine },
			bytes: fields(
				"loopback-connect/statement/1",
				side,
				statement.id,
				kind,
				name,
				machine?.bytes,
				person.bytes,
				approval.bytes,
			),
		};
	});

/** What each key of a device signs to register it in the store at `store`. */
export const registering = (store: string, device: Stated): Uint8Array<ArrayBuffer> =>
	fields("loopback-connect/register/1", store, device.bytes);

/** What a Mac signs to say which version of its list it has. */
export const seenBytes = (seen: Pick<Seen, "number" | "print">): Uint8Array<ArrayBuffer> =>
	fields("loopback-connect/seen/1", String(seen.number), fromBase64url(seen.print));

/** What a Mac signs to say it carried out a removal, and whom it shut out. */
export const removedBytes = (
	order: string,
	out: ReadonlyArray<ShutOut>,
	seen: Seen,
): Uint8Array<ArrayBuffer> =>
	fields(
		"loopback-connect/removed/1",
		order,
		...out.flatMap(({ id, name }) => [id, name]),
		String(seen.number),
		fromBase64url(seen.print),
		fromBase64url(seen.sig),
	);
