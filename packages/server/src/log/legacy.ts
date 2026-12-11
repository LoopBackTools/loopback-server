import { SafeMessage } from "./safe.ts";

/**
 * The legacy halves of the RPC answer (`service.ts`), kept for one release: how a callee answers a
 * caller that names no `rpc`, as every 0.10.0 caller does, and how a caller reads an older callee's
 * bare answer, or the rejection it threw. Every one of them is here, so the release after
 * `BARE_ANSWERS_LAST` deletes this file and nothing legacy is left: `packLine` refuses to pack a
 * later version while it exists (scripts/server-line.ts). It imports nothing of `service.ts`, which
 * reads an untagged answer through it, so the two make no cycle: the shapes it reads and writes are
 * written out here.
 */

/**
 * The last release whose callees answer a caller that names no `rpc` bare, and whose callers read a
 * bare answer: the release after it deletes this file.
 */
export const BARE_ANSWERS_LAST = "0.11.0";

/**
 * What a call to a core threw, before its failures were answered, when a store it reached never
 * answered, and what a callee throws a caller that names no `rpc` for one still (`legacyAnswer`):
 * fixed text, which the core logged. Across RPC it arrives as an `Error` of this name, marked
 * `remote`, and an older caller tells it by its name alone. The release after `BARE_ANSWERS_LAST`
 * deletes it.
 */
export class LegacyStoreUnreachable extends Error {
	static readonly [SafeMessage] = "A store didn't answer. The core logged why.";
	override readonly name = "StoreUnreachable";
	constructor() {
		super(LegacyStoreUnreachable[SafeMessage]);
	}
}

/** What a callee hands a caller that names no `rpc` in place of an answer of the current form. */
export type LegacyForm = Error | { readonly bare: unknown };

/**
 * How a callee answered a caller that names no `rpc` before its failures were answered, by the code
 * of each failure it can answer now: the error it threw, or the bare value it answered with.
 */
export type Legacy<E extends { readonly code: string }> = {
	readonly [Code in E["code"]]: (error: Extract<E, { readonly code: Code }>) => LegacyForm;
};

/** A call's result, as `resultAt` answers it, written out so this file imports nothing of it. */
type Result<A, E> =
	| { readonly rpc: number; readonly ok: true; readonly data: A }
	| { readonly rpc: number; readonly ok: false; readonly error: E };

/** Whether a caller's `rpc` names revision 2 or later: anything else is revision 1, the bare form. */
const namesTwo = (rpc: number | undefined): boolean =>
	rpc !== undefined && Number.isFinite(rpc) && rpc >= 2;

/**
 * The answer at the highest revision the callee has at or below the caller's (`rpc`): to a caller
 * naming 2 or later, the result as it is, at 2; to any other, revision 1, as the callee answered
 * before: its data bare, or the failure as `legacy` says it was answered, thrown or bare. Applied
 * after `resultAt`, once, at the callee's boundary.
 *
 * The SAFETY of its one cast: a caller that names no `rpc` was compiled against the types of the
 * release before, which describe the bare value it reads.
 */
export const legacyAnswer =
	<E extends { readonly code: string }>(rpc: number | undefined, legacy: Legacy<E>) =>
	<R extends Result<unknown, E>>(result: R): R => {
		if (namesTwo(rpc)) {
			return result;
		}

		const form: LegacyForm = result.ok
			? { bare: result.data }
			: // SAFETY: the entry for the error's own code takes that code's error, which `Legacy` holds
				// total over the codes.
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- an entry is chosen by the error's code, which TypeScript can't relate to the entry's parameter
				(legacy[result.error.code as E["code"]] as (error: E) => LegacyForm)(result.error);

		if (form instanceof Error) {
			throw form;
		}

		// SAFETY: a caller naming no `rpc` reads the bare value, as the release before answered it,
		// which its own types describe.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the one cast of the legacy form: the value crosses to a caller compiled against the bare types
		return form.bare as R;
	};

/** What an older callee answered: its value bare, read as a caller reads one before `rpc`. */
export interface Bare {
	readonly form: "bare";
	readonly data: unknown;
}

/**
 * The untagged arm of `answerOf` (`service.ts`): an answer with no own `rpc` is an older callee's,
 * answered bare, and read as such for this one release. After it, an untagged answer is a defect.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- an older callee's answer is whatever it answered bare, which the caller decodes by the method's own schema
export const untagged = (data: unknown): Bare => ({ form: "bare", data });

/**
 * The code an older callee's rejection names, read by its name: `names` maps each class the callee
 * threw to the code it answers now, as a 0.10.0 core's `StoreUnreachable` and `CallDied`. Only a
 * rejection that came back over RPC, marked `remote`, is read; anything else, and a name `names`
 * doesn't hold, is `undefined`: a platform fault, rethrown as it came.
 */
export const legacyRejection = <Code extends string>(
	cause: unknown,
	names: Readonly<Partial<Record<string, Code>>>,
): Code | undefined => {
	if (!(cause instanceof Error) || !("remote" in cause) || cause.remote !== true) {
		return undefined;
	}

	return Object.hasOwn(names, cause.name) ? names[cause.name] : undefined;
};
