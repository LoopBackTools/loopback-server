import { Cause, Data, Effect, Option, Schema } from "effect";
import { EVENTS } from "./events.ts";
import { SafeMessage } from "./safe.ts";

/**
 * How every Loopback Worker answers an RPC call another Worker makes: a value, never a throw, named
 * by the revision of how it is carried, the `ServiceResult` treaty. The workerd runtime ends a JS
 * RPC session only once its caller lets go of it, and a returned value keeps the callee's
 * invocation open until then, where a thrown error leaves nothing: a caller that takes a thrown
 * error after the callee's thread has gone idle, as another Worker across a dispatch namespace or a
 * service binding does, has the callee's invocation cancelled as hung, a Workers Issue
 * on the callee for every refusal, hiding a real defect's message. So a callee answers its failures:
 *
 * - `resultAt` turns a call's Effect into its `ServiceResult`, logging what failed once, where it
 *   failed, and naming each defect's line by an incident its answer carries;
 * - `answerOf` reads an answer, the caller's one Schema reader, and `fromResult` raises a failed one
 *   as `CallFailed`, in the caller's own invocation, where nothing can be cancelled as hung;
 * - `notConfiguredOf` reads a `CallFailed` that says the callee can't run any call.
 *
 * Platform faults still reject, and every caller keeps its `catch` for them. It imports only Effect
 * and its own folder, as both architecture suites hold of `log/`, so every Worker may import it.
 */

/** The newest revision of how a Loopback RPC answer is carried: what this code writes. */
export const RPC_REVISION = 2;

/** A revision of how an RPC answer is carried, as an answer names it. */
export type RpcRevision = typeof RPC_REVISION;

/**
 * The oldest answer form this code's callers read: 2, the envelope. Through 0.11 it was 1, the bare
 * answer of a callee that named no revision. A host reads it to hold what it pins to what its callees
 * answer.
 */
export const RPC_FLOOR: number = 2;

/** The treaty's error: a code from a list fixed per revision, fixed text, and what the code adds. */
export interface ServiceError {
	readonly code: string;
	readonly message: string;
	/** The incident the line that logged a defect names, for `CallDied`. */
	readonly incident?: string;
	/** The highest number of a removal the callee holds, for `RemovalLate`. */
	readonly standing?: number;
}

/** What a call came to, named by the revision it was written at. Plain data, so it crosses structured clone. */
export type ServiceResult<A, E extends ServiceError> =
	| { readonly rpc: RpcRevision; readonly ok: true; readonly data: A }
	| { readonly rpc: RpcRevision; readonly ok: false; readonly error: E };

/** An error with one code and its fixed text. */
export interface Coded<Code extends string> extends ServiceError {
	readonly code: Code;
}

/** A store the call reached never answered. It may have run, so only a repeatable call is made again. */
export type StoreUnreachable = Coded<"StoreUnreachable">;

/** A defect: the line that logged it names `incident`. Never made again blind. */
export interface CallDied extends Coded<"CallDied"> {
	readonly incident: string;
}

/** The caller sent what no caller sends, which the callee's check refused: nothing ran. Never made again. */
export type CallInvalid = Coded<"CallInvalid">;

/** The callee can't run any call: its message says what the setting must be, never what it is. */
export type NotConfigured = Coded<"NotConfigured">;

/** Messages' core reads an older revision of its contract than the caller names: nothing ran. */
export type CoreBehind = Coded<"CoreBehind">;

/**
 * A person's removal that came late: another of them, of a number as high or higher, has begun since
 * its number was given, so it takes nothing more, and nothing of it still runs. `standing` is the
 * highest number the callee holds of anyone's removal, which one that is to begin goes above.
 */
export interface RemovalLate extends Coded<"RemovalLate"> {
	readonly standing: number;
}

/** A workspace's core is being made, or isn't serving yet: a host's control plane answers it. */
export type CoreBeingMade = Coded<"CoreBeingMade">;

/** An operator paused the workspace's provisioning run: a host's control plane answers it. */
export type CoreHeld = Coded<"CoreHeld">;

/** A hand-on of changes wasn't recorded: a host's events Worker answers it. */
export type NotRecorded = Coded<"NotRecorded">;

/**
 * The error of one code: `CallDied` carries its incident, `RemovalLate` the number that stands, and
 * every other code its fixed text alone.
 */
export type ErrorOf<Code extends string> = Code extends "CallDied"
	? CallDied
	: Code extends "RemovalLate"
		? RemovalLate
		: Coded<Code>;

/** What the server's `Core` entrypoint answers a failed call with, at `rpc: 2`. */
export type CoreError = StoreUnreachable | CallDied | CallInvalid | NotConfigured | RemovalLate;

/** The codes of `CoreError`, its closed list at `rpc: 2`. */
export const CORE_CODES = [
	"StoreUnreachable",
	"CallDied",
	"CallInvalid",
	"NotConfigured",
	"RemovalLate",
] as const;

/** What Messages' `MessagesCore` entrypoint answers a failed call with, at `rpc: 2`. */
export type MessagesError =
	| StoreUnreachable
	| CallDied
	| CallInvalid
	| NotConfigured
	| CoreBehind
	| RemovalLate;

/** The codes of `MessagesError`, its closed list at `rpc: 2`. */
export const MESSAGES_CODES = [
	"StoreUnreachable",
	"CallDied",
	"CallInvalid",
	"NotConfigured",
	"CoreBehind",
	"RemovalLate",
] as const;

/** The fixed text of each code a callee answers with but `CallInvalid` and `NotConfigured`, whose own check or setting says it. */
export const CODE_TEXT = {
	StoreUnreachable: "A store didn't answer. The callee logged why.",
	CallDied: "The call died. The callee logged why.",
	CoreBehind:
		"Messages' core reads an older revision of its contract than the call. Try again once it is updated.",
	RemovalLate: "Another removal of this person has begun since, so this one took nothing more.",
} as const;

/**
 * A call to another Worker that came to a failure, raised in the caller's own invocation, where
 * nothing can be cancelled as hung: what the callee answered (`error`), the call (`loopback.call`),
 * and the workspace it was for, when the caller may name it (`loopback.space.id`). Its code says
 * what failed, and for a defect, `incident` names the line that logged it. Marked `remote`, as a
 * failure that came back over RPC is, so a boundary that meets it logs nothing of it: the Worker it
 * came from logged it, and the adapter that read it paged it if it came from a core.
 */
export class CallFailed extends Data.TaggedError("CallFailed")<{
	readonly error: ServiceError;
	readonly call: string;
	readonly space?: string | undefined;
}> {
	static readonly [SafeMessage] = "A call to another Worker failed, as that Worker answered.";
	readonly remote = true;

	/** What failed. */
	get code(): string {
		return this.error.code;
	}

	/** The incident the line that logged a defect names. */
	get incident(): string | undefined {
		return this.error.incident;
	}
}

/** Whether a failure is a `CallFailed`, raised by an adapter or passed on from a hop before it. */
export const isCallFailed = (cause: unknown): cause is CallFailed =>
	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take a copy that came over RPC, which no adapter raised
	cause instanceof CallFailed;

/** A new incident: the id a defect's line names, and its answer carries. */
export const newIncident = (): string => crypto.randomUUID();

/**
 * The `NotConfigured` a failure holds, when it is a `CallFailed` of that code: a callee that can't run
 * any call, whose message says what its setting must be. An edge answers it 500
 * `server.not_configured`, beside a setting of its own.
 */
export const notConfiguredOf = (cause: unknown): CallFailed | undefined =>
	isCallFailed(cause) && cause.code === "NotConfigured" ? cause : undefined;

/** A tagged answer, against the codes a callee's revision 2 answers. */
const taggedOf = (codes: ReadonlyArray<string>) =>
	Schema.Union([
		Schema.Struct({
			rpc: Schema.Literal(RPC_REVISION),
			ok: Schema.Literal(true),
			data: Schema.Unknown,
		}),
		Schema.Struct({
			rpc: Schema.Literal(RPC_REVISION),
			ok: Schema.Literal(false),
			error: Schema.Struct({
				code: Schema.Literals(codes),
				message: Schema.String,
				incident: Schema.optionalKey(Schema.String),
				standing: Schema.optionalKey(Schema.Int),
			}),
		}),
	]);

/** A decoder of a tagged answer against one code list. */
const decoderOf = (codes: ReadonlyArray<string>) => Schema.decodeUnknownOption(taggedOf(codes));

/** The decoder of each code list's tagged answer, built once per list, as a caller passes its own constant. */
const decoders = new WeakMap<ReadonlyArray<string>, ReturnType<typeof decoderOf>>();

/** The decoder of a tagged answer against `codes`, built the first time the list is read. */
export const taggedDecoder = (codes: ReadonlyArray<string>) => {
	const known = decoders.get(codes);

	if (known !== undefined) {
		return known;
	}

	const decoder = decoderOf(codes);
	decoders.set(codes, decoder);

	return decoder;
};

/** What a callee answered, read: tagged, or undecodable. */
export type Read<E extends ServiceError> =
	| { readonly form: "tagged"; readonly result: ServiceResult<unknown, E> }
	| { readonly form: "undecodable" };

/**
 * Reads an answer, as every caller reads one: the envelope (`ServiceResult`), decoded against `codes`,
 * the callee's closed list at the revision. Anything else, an answer naming no `rpc` among them, is
 * `undecodable`, a defect the reader's Worker logs as its own.
 */
export const answerOf = <E extends ServiceError>(
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- an answer is whatever crossed the binding, read by the schema below
	value: unknown,
	codes: ReadonlyArray<E["code"]>,
): Read<E> => {
	const decoded = taggedDecoder(codes)(value);

	if (Option.isNone(decoded)) {
		return { form: "undecodable" };
	}

	// SAFETY: the schema holds the code to `codes`, which are `E`'s, and the rest to the treaty's shape.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Schema.Literals over a runtime list types its code as string, not as E's codes
	const result = decoded.value as ServiceResult<unknown, E>;

	return { form: "tagged", result };
};

/**
 * A call's result as an Effect, for a caller that runs its own: its data, or `CallFailed` naming the
 * call, and its workspace when the caller may name it.
 */
export const fromResult = <A, E extends ServiceError>(
	result: ServiceResult<A, E>,
	call: string,
	space?: string,
): Effect.Effect<A, CallFailed> =>
	result.ok
		? Effect.succeed(result.data)
		: Effect.fail(new CallFailed({ error: result.error, call, space }));

/** A line `resultAt` writes, by its event and fixed message: the Worker's own, or the boundary's. */
export interface AtLine {
	readonly event: string;
	readonly message: string;
}

/** How a callee's boundary answers its failures (`resultAt`). */
export interface At<Code extends string, E extends { readonly _tag: string }> {
	/** The entrypoint's closed list of codes at `rpc: 2`. */
	readonly codes: ReadonlyArray<Code>;
	/** Each typed failure, by its tag, as the code it is answered with, with that code's fixed text. */
	readonly failures: { readonly [Tag in E["_tag"]]: Code };
	/** The fixed text of each code a typed failure is answered with. */
	readonly texts: { readonly [Tag in E["_tag"]]: string };
	/** What a typed failure's code adds beside its text (`ErrorOf`), read off the failure; none if not given. */
	readonly adds?: (failure: E) => Pick<ServiceError, "standing">;
	/**
	 * Whether a defect is the callee's own check that a store never answered, a defect on purpose:
	 * answered `StoreUnreachable`, with a warning (`unreachableLine`).
	 */
	readonly unreachable?: (cause: Cause.Cause<unknown>) => boolean;
	/** The warning a store that never answered is written as; the boundary's when not given. */
	readonly unreachableLine?: AtLine;
	/** The error a defect is written as, naming its incident; the boundary's when not given. */
	readonly diedLine?: AtLine;
	/**
	 * The incident of a defect of the Worker's own fixed-text class, which a site logged before failing,
	 * answered `CallDied` with it and logged no more; none for any other defect.
	 */
	readonly logged?: (cause: unknown) => string | undefined;
}

/** The boundary's own warning, for a store that never answered. */
const UNREACHABLE_LINE: AtLine = {
	event: EVENTS.callFailed,
	message: "A call's store didn't answer, and it was answered so",
};

/** The boundary's own error, for a defect. */
const DIED_LINE: AtLine = {
	event: EVENTS.callFailed,
	message: "A call failed, and was answered with fixed text",
};

/** What one of a Cause's reasons failed with: its error, or its defect. */
const failureOf = (reason: Cause.Fail<unknown> | Cause.Die) =>
	Cause.isFailReason(reason) ? reason.error : reason.defect;

/** Whether `code` is one of `codes`. */
const isOneOf = <Code extends string>(codes: ReadonlyArray<Code>, code: string): code is Code =>
	codes.some((each) => each === code);

/** A failure's answer at revision 2, of an error `resultAt` holds to its codes. */
const failedWith = <Code extends string>(error: Coded<Code> | CallDied) => {
	// SAFETY: resultAt builds every error it answers of a code in its list, by a typed failure's code,
	// a passed-on code it found there, or StoreUnreachable where the list holds it, and builds CallDied
	// with its incident: ErrorOf distributes over those codes, which a value built of a union of them
	// can't name.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as the SAFETY note says
	const held = error as ErrorOf<Code>;

	return Effect.succeed({ rpc: RPC_REVISION, ok: false, error: held } as const);
};

/**
 * Turns a call's Effect into its `ServiceResult` at revision 2, as every Worker's boundary answers an
 * RPC call another Worker makes, `call` its name (`loopback.call`). What the Effect ended with is read
 * in this order:
 *
 * 1. a success is its data;
 * 2. a typed failure is its code, by its tag (`failures`), logged as the Worker logged it before,
 *    here no more;
 * 3. a `CallFailed`, typed or a defect, is its error if its code is in `codes`, and `CallDied`
 *    otherwise, keeping its incident: the Worker it came from logged it, and the adapter that read it
 *    paged it if it came from a core; one with no incident is given one, which one error names;
 * 4. a defect where `unreachable` holds, a store's check that never answered, is `StoreUnreachable`,
 *    one warning;
 * 5. a defect of the Worker's own fixed-text class, which a site logged (`logged`), is `CallDied` with
 *    that line's incident;
 * 6. anything else, a defect marked `remote` among them, as a platform fault of a call this Worker
 *    made, or interrupts only, is `CallDied` with a fresh incident, one error naming it.
 *
 * Its lines go through the fiber's logger: provide the Worker's `loggerLayer` where it runs.
 */
export const resultAt =
	<Code extends string, E extends { readonly _tag: string }>(call: string, at: At<Code, E>) =>
	<A, R>(
		effect: Effect.Effect<A, E, R>,
	): Effect.Effect<ServiceResult<A, ErrorOf<Code>>, never, R> =>
		effect.pipe(
			Effect.map((data) => ({ rpc: RPC_REVISION, ok: true, data }) as const),
			Effect.catchCause((cause) => {
				const first = cause.reasons.find(
					(reason): reason is Cause.Fail<E> | Cause.Die => !Cause.isInterruptReason(reason),
				);

				const failure = first === undefined ? undefined : failureOf(first);

				if (first !== undefined && Cause.isFailReason(first) && !isCallFailed(first.error)) {
					const tag: E["_tag"] = first.error._tag;

					if (Object.hasOwn(at.failures, tag)) {
						return failedWith<Code>({
							code: at.failures[tag],
							message: at.texts[tag],
							...at.adds?.(first.error),
						});
					}
				}

				if (isCallFailed(failure)) {
					const { error } = failure;
					const { code } = error;

					if (isOneOf(at.codes, code)) {
						return failedWith<Code>({ ...error, code });
					}

					if (error.incident !== undefined) {
						return failedWith<Code>({
							code: "CallDied",
							message: CODE_TEXT.CallDied,
							incident: error.incident,
						});
					}

					// A code this list hasn't, with no incident a line names: one error, naming the one it makes.
					const made = newIncident();
					const died = at.diedLine ?? DIED_LINE;

					return Effect.logError(died.message, cause).pipe(
						Effect.annotateLogs({
							event: died.event,
							"loopback.call": call,
							"error.type": code,
							"loopback.incident.id": made,
						}),
						Effect.andThen(
							failedWith<Code>({ code: "CallDied", message: CODE_TEXT.CallDied, incident: made }),
						),
					);
				}

				const unreachableCode = "StoreUnreachable";

				if (at.unreachable?.(cause) === true && isOneOf(at.codes, unreachableCode)) {
					const line = at.unreachableLine ?? UNREACHABLE_LINE;

					return Effect.logWarning(line.message, cause).pipe(
						Effect.annotateLogs({ event: line.event, "loopback.call": call }),
						Effect.andThen(
							failedWith<Code>({ code: unreachableCode, message: CODE_TEXT.StoreUnreachable }),
						),
					);
				}

				const logged = failure === undefined ? undefined : at.logged?.(failure);

				if (logged !== undefined) {
					return failedWith<Code>({
						code: "CallDied",
						message: CODE_TEXT.CallDied,
						incident: logged,
					});
				}

				const incident = newIncident();
				const line = at.diedLine ?? DIED_LINE;

				return Effect.logError(line.message, cause).pipe(
					Effect.annotateLogs({
						event: line.event,
						"loopback.call": call,
						"loopback.incident.id": incident,
					}),
					Effect.andThen(
						failedWith<Code>({ code: "CallDied", message: CODE_TEXT.CallDied, incident }),
					),
				);
			}),
		);
