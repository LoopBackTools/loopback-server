import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Schema } from "effect";
import type { Statement } from "../../src/contract/index.ts";

interface Key {
	readonly phrase: string;
	readonly public: string;
	readonly id: string;
}

interface Made {
	readonly bytes: string;
	readonly signature: string;
}

interface Signed {
	readonly person: string;
	readonly approval: string;
	readonly machine?: string;
}

/** A message of the Mac's WebSocket. */
interface Example {
	readonly about: string;
	readonly message: Schema.JsonObject & { readonly type: string };
}

interface ToMacExample extends Example {
	/** Whether it is the first on its connection. */
	readonly first: boolean;
}

/** The parts of `vectors/connect-v1.json` the package's own code is held to. */
/** A Mac's signed answer to a removal. */
interface Removed extends Made {
	readonly order: string;
	readonly ask: string;
	readonly device?: string;
	readonly entry?: string;
	readonly out: ReadonlyArray<{ readonly id: string; readonly name: string }>;
	readonly seen: { readonly number: number; readonly print: string; readonly sig: string };
}

interface Vectors {
	readonly keys: {
		readonly mac: { readonly person: Key; readonly approval: Key; readonly machine: Key };
		readonly phone: { readonly person: Key; readonly approval: Key };
		readonly other: { readonly person: Key; readonly approval: Key; readonly machine: Key };
	};
	readonly fields: ReadonlyArray<{
		readonly values: readonly [string, ...Array<string | null>];
		readonly bytes: string;
	}>;
	readonly store: string;
	readonly pairing: {
		readonly holder: { readonly statement: Statement; readonly bytes: string };
		readonly joiner: { readonly statement: Statement; readonly bytes: string };
	};
	readonly register: {
		readonly statement: Statement;
		readonly bytes: string;
		readonly signatures: Signed;
	};
	/** The specification's own test vector for a signed call's kind of signature. */
	readonly theirs: { readonly public: string; readonly base: string; readonly signature: string };
	/** Of a device and of an entry, and two an app must turn down though the Mac signed them. */
	readonly removed: Readonly<Record<"device" | "entry" | "another" | "earlier", Removed>>;
	readonly list: {
		readonly seen: { readonly number: number; readonly print: string; readonly sig: string };
	};
	readonly pass: {
		readonly header: string;
		readonly key: string;
		readonly store: string;
		readonly machine: string;
		readonly bytes: string;
		readonly pass: string;
	};
	readonly messages: {
		readonly toMac: ReadonlyArray<ToMacExample>;
		readonly fromMac: ReadonlyArray<Example>;
		readonly badlyFormed: ReadonlyArray<ToMacExample>;
	};
	readonly request: {
		readonly method: string;
		readonly url: string;
		readonly body: string;
		readonly headers: Readonly<Record<string, string>>;
		readonly base: string;
	};
}

// oxlint-disable-next-line typescript/no-unsafe-assignment -- our own file, read as the shape written above: a value it lacks fails the test that reads it
export const vectors: Vectors = JSON.parse(
	readFileSync(join(import.meta.dirname, "../../vectors/connect-v1.json"), "utf8"),
);
