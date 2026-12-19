import { Data, Effect, Option, Predicate, Schema } from "effect";
import type { RemovedMessage, Seen, ShutOut, Side, Statement } from "../contract/index.ts";
import { fields, fromBase64url } from "./bytes.ts";
import { ALG, publicKey } from "./keys.ts";
import type { CannotCheck, PublicKey } from "./keys.ts";
import { NAME_MAX } from "./limits.ts";

/** What a device says it is, and the bytes each of Connect's signatures the service checks is over. */

/** A statement that breaks a rule: its side, its id, its keys or its name. `message` says which. */
export class StatementInvalid extends Data.TaggedError("StatementInvalid")<{
	readonly message: string;
}> {}

/** What a statement says its keys are, whatever else is in it. */
const Kinded = Schema.fromJsonString(
	Schema.Struct({
		statement: Schema.Struct({ keys: Schema.Struct({ alg: Schema.String }) }),
	}),
);

const kinded = Schema.decodeUnknownOption(Kinded);

/**
 * Whether what was sent holds a statement whose keys are of a kind we don't know. It fits nothing else of
 * the contract then, as its keys have another length, so this is asked of what was refused already.
 */
export const hasUnknownKeys = (sent: Uint8Array): boolean =>
	Option.match(kinded(new TextDecoder().decode(sent)), {
		onNone: () => false,
		onSome: ({ statement }) => statement.keys.alg !== ALG,
	});

/** A device's keys, each read. */
export interface DeviceKeys {
	readonly alg: Statement["keys"]["alg"];
	readonly person: PublicKey;
	readonly approval: PublicKey;
	readonly machine: PublicKey | undefined;
}

/** A statement that holds. */
export interface Stated {
	readonly id: string;
	readonly kind: Statement["kind"];
	/** As it came. */
	readonly name: string;
	readonly keys: DeviceKeys;
	/** The statement as one field of what is signed. */
	readonly bytes: Uint8Array<ArrayBuffer>;
}

const refuse = (message: string) => new StatementInvalid({ message });

/** A control character, or one that breaks a line. */
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;

/** Whether a device could have this name. Whatever a Mac says of others is held to it too. */
export const isName = (name: string): boolean =>
	name !== "" && Array.from(name).length <= NAME_MAX && name.isWellFormed() && !CONTROL.test(name);

/** A name as it came, or why it can't be one. */
const nameOf = (name: string): Effect.Effect<string, StatementInvalid> =>
	isName(name)
		? Effect.succeed(name)
		: Effect.fail(refuse(`A name is 1 to ${NAME_MAX} characters, with no control characters.`));

const keyOf = (text: string) =>
	publicKey(text).pipe(
		Effect.catchTag("KeyInvalid", () =>
			Effect.fail(refuse("A key isn't an ML-DSA-87 public key.")),
		),
	);

/**
 * Reads a statement that must speak for `side`, holding it to every rule that needs nothing but itself:
 * a Mac has three keys and a phone two, all different, and the id is the right key's own. Their kind is the
 * one we know, as any other was refused on its way here.
 */
export const readStatement = (
	statement: Statement,
	side: Side,
): Effect.Effect<Stated, StatementInvalid | CannotCheck> =>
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
			keys: { alg: keys.alg, person, approval, machine },
			bytes: fields(
				"loopback-connect/statement/1",
				side,
				statement.id,
				kind,
				name,
				keys.alg,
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

/** What a removal is of: a device, or one entry on a Mac's list. */
export type Target = { readonly device: string } | { readonly entry: string };

/** What a message or a row names as a removal's target, or nothing where it isn't exactly one. */
export const targetOf = ({
	device,
	entry,
}: {
	readonly device?: string | null | undefined;
	readonly entry?: string | null | undefined;
}): Target | undefined => {
	if (Predicate.isString(device)) {
		return Predicate.isString(entry) ? undefined : { device };
	}

	return Predicate.isString(entry) ? { entry } : undefined;
};

/**
 * What a Mac signs to say it carried out a removal: the order, the number drawn by whoever asked, what was
 * to go, and whom it shut out. The service makes the order and hands it over. So without what was to go,
 * one that lies could have the Mac remove something else, and show that true answer. Without the number, it
 * could show one from when the same thing was removed before.
 */
export const removedBytes = (
	{ order, ask }: Pick<RemovedMessage, "order" | "ask">,
	target: Target,
	out: ReadonlyArray<ShutOut>,
	seen: Seen,
): Uint8Array<ArrayBuffer> =>
	fields(
		"loopback-connect/removed/1",
		order,
		ask,
		...("device" in target ? ["device", target.device] : ["entry", target.entry]),
		...out.flatMap(({ id, name }) => [id, name]),
		String(seen.number),
		fromBase64url(seen.print),
		fromBase64url(seen.sig),
	);
