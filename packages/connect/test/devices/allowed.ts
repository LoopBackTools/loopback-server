/**
 * The signed list of what may run, as far as a Mac's door holds it (the contract's section 7). Once it
 * has ended, Connect stops on that Mac.
 */
import { Option, Schema } from "effect";
import { b64u, fromB64u } from "./keys.ts";

/** A signed list as it is served: the exact bytes that were signed, their signature, and whose it is. */
export interface Served {
	readonly list: string;
	readonly signature: string;
	readonly key: string;
}

/** The longest answer that can hold a list. */
const MOST_BYTES = 65_536;

/** A served list as our own tool writes it, which is the only form it is read in. */
export const textOf = ({ list, signature, key }: Served): string =>
	`${JSON.stringify({ list, signature, key }, null, "\t")}\n`;

const Answered = Schema.fromJsonString(
	Schema.Struct({ list: Schema.String, signature: Schema.String, key: Schema.String }),
);

/** The served list in an answer, if that is exactly the text our tool writes. */
const servedIn = (text: string): Served | undefined => {
	if (new TextEncoder().encode(text).length > MOST_BYTES) {
		return undefined;
	}

	const served = Option.getOrUndefined(Schema.decodeUnknownOption(Answered)(text));

	return served !== undefined && textOf(served) === text ? served : undefined;
};

/** What a Mac reads from a signed list. */
export interface SignedList {
	readonly number: number;
	readonly ends: string;

	/** The lowest version of the app that Connect still runs in. */
	readonly lowest: string;
}

const Form = Schema.fromJsonString(
	Schema.Struct({
		v: Schema.Literal(1),
		number: Schema.Number.check(
			Schema.makeFilter((number) => Number.isSafeInteger(number) && number >= 0),
		),
		ends: Schema.String.check(
			Schema.makeFilter((ends) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(ends)),
		),
		app: Schema.Struct({
			lowest: Schema.String.check(Schema.makeFilter((version) => /^\d+\.\d+\.\d+$/.test(version))),
		}),
	}),
);

type Verifying = Parameters<typeof crypto.subtle.verify>[1];

interface Pair {
	readonly publicKey: Verifying;
	readonly privateKey: Parameters<typeof crypto.subtle.sign>[1];
}

/** The last signed list a Mac took, which lies where any program can write, and where a new one comes from. */
export class Shelf {
	/** The keys a list may be signed with, by their ids, as the app has them built in. */
	readonly keys: ReadonlyMap<string, Verifying>;
	kept: Served | undefined;

	/** Whether the list can be written here. */
	writable = true;

	/** The text the one fixed address answers with: nothing, when it can't be reached. */
	latest: () => Promise<string | undefined>;

	/** How often that was asked. */
	asked = 0;

	constructor(keys: ReadonlyMap<string, Verifying>, kept?: Served) {
		this.keys = keys;
		this.kept = kept;
		this.latest = async () => this.kept && textOf(this.kept);
	}

	keep(served: Served): boolean {
		if (this.writable) {
			this.kept = served;
		}

		return this.writable;
	}

	async ask(): Promise<Served | undefined> {
		this.asked += 1;
		const text = await this.latest();

		return text === undefined ? undefined : servedIn(text);
	}
}

/** What a signed list says, or nothing unless a key of ours signed exactly these bytes. */
export const readList = async (
	{ list, signature, key }: Served,
	keys: ReadonlyMap<string, Verifying>,
): Promise<SignedList | undefined> => {
	const by = keys.get(key);
	const bytes = fromB64u(list);

	if (
		by === undefined ||
		!(await crypto.subtle.verify({ name: "Ed25519" }, by, fromB64u(signature), bytes))
	) {
		return undefined;
	}

	const read = Schema.decodeUnknownOption(Form)(new TextDecoder().decode(bytes));

	return Option.getOrUndefined(
		Option.map(read, ({ number, ends, app }) => ({ number, ends, lowest: app.lowest })),
	);
};

/** Whether one version, as `0.12.2` is written, comes before another. */
export const isBefore = (version: string, other: string) =>
	version.localeCompare(other, "en", { numeric: true }) < 0;

/** Whoever signs the lists, and a shelf for a Mac that believes them, with one that ends in 90 days. */
export const newSigner = async () => {
	const made: unknown = await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
		"sign",
		"verify",
	]);

	// SAFETY: an Ed25519 key is always a pair, which the platform's types can't tell.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
	const pair = made as Pair;

	const sign = async (
		number: number,
		{ days = 90, lowest = "0.1.0", v = 1 }: { days?: number; lowest?: string; v?: number } = {},
	): Promise<Served> => {
		const ends = new Date(Date.now() + days * 86_400_000).toISOString();
		const list = new TextEncoder().encode(JSON.stringify({ v, number, ends, app: { lowest } }));
		const signature = await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, list);

		return { list: b64u(list), signature: b64u(new Uint8Array(signature)), key: "ours" };
	};

	return { sign, shelf: new Shelf(new Map([["ours", pair.publicKey]]), await sign(1)) };
};
