import { Effect, Predicate } from "effect";
import { legacyRejection } from "../log/legacy.ts";
import type { Fields, Service } from "../log/line.ts";
import { log } from "../log/logger.ts";
import {
	answerOf,
	CallFailed,
	CODE_TEXT,
	CORE_CODES,
	isCallFailed,
	newIncident,
	RPC_REVISION,
} from "../log/service.ts";
import type { CoreError, ServiceError, ServiceResult } from "../log/service.ts";
import { CORE_CALLS, RAW_CALLS } from "./types.ts";
import type { CoreCall, CoreCalls, HostCall, RawCall } from "./types.ts";
import type { CoreRpc } from "./wire.ts";

/**
 * The one code that calls a callee across a binding: an adapter over the binding, which every caller
 * reads through, as the callee's view (`adapter`, and the server's core's, `coreCalls`). For each
 * call it
 *
 * 1. names `rpc`, the revision of the answer it reads, where the wire carries it (`wire`): in the
 *    caller, or as a host's call's last argument, at the method's full arity (`HOST_ARITY`);
 * 2. passes the raw calls through (`RAW_CALLS`);
 * 3. reads the answer with `answerOf`: its data comes back as data, and a failure it answered raises
 *    `CallFailed`, in the caller's own invocation, where nothing can be cancelled as hung; an older
 *    callee's bare answer is its data, mapped to the current form where it changed (`bare`);
 * 4. reads an older callee's named rejection (as a 0.10.0 core's `StoreUnreachable` and `CallDied`)
 *    as the same `CallFailed` (`legacyRejection`), and rethrows a platform fault as it came,
 *    remembering its call (`failedCallOf`);
 * 5. for a core's binding, pages for its failure, as the first alerted Worker to read it: one error
 *    for `CallDied`, `NotConfigured` or `CallInvalid`, and a warning for `StoreUnreachable`, naming
 *    the call, the workspace where the caller may name it, the request where there is one, the code
 *    and the core's incident (`page`). A socket's upgrade answered 5xx is paged so too.
 *
 * It is a proxy of the binding, so a stub's own members, as `Symbol.dispose`, which `using` calls on
 * a stub its holder lets go of, run on the stub itself.
 */

/** Who calls a callee through its adapter, as its paging lines and failures name them. */
export interface CallingAs {
	/** The Worker writing the paging lines: its service, as its other lines name it. */
	readonly service: Service;
	/** The event of the paging lines, as `edge.core_failed` or `control.core_failed`. */
	readonly event: string;
	/** The workspace, for the lines and the failures, where the caller may name it. */
	readonly space?: string | undefined;
	/** The request whose id the caller's client was told, where there is one. */
	readonly requestId?: string | undefined;
	/** Writes no paging line: the caller is the callee's own Worker, which isn't alerted. */
	readonly quiet?: boolean | undefined;
}

/** A call's arity: how many arguments it takes, its optional ones counted. */
export type FullArity<Args extends ReadonlyArray<unknown>> = Required<Args>["length"];

/**
 * The full arity of each of the core's host calls, held to `CoreCalls` by the compiler: `rpc` is
 * named after them all, so it never lands where an older core reads something else.
 */
export const HOST_ARITY = {
	erase: 1,
	removePerson: 2,
	pause: 3,
	ready: 1,
	edgeBuild: 2,
	setPicture: 5,
	keepPicture: 5,
	readPicture: 3,
	removePicture: 2,
} as const satisfies { readonly [Call in HostCall]: FullArity<Parameters<CoreCalls[Call]>> };

/**
 * The call each platform fault came from, as an adapter saw it reject: its `loopback.call`, and its
 * `loopback.space.id` where the caller may name it. Kept beside the failure, never on it, so what the
 * caller hands on is the platform's own.
 */
const failedCalls = new WeakMap<object, Fields>();

/** The call a platform fault came from, when an adapter saw it reject. */
export const failedCallOf = (cause: unknown): Fields | undefined =>
	Predicate.isObject(cause) ? failedCalls.get(cause) : undefined;

/**
 * Each failure an adapter paged (`page`), so the line written where its request is answered writes no
 * second one of it: a failure no adapter paged, as one from a binding that doesn't page, a quiet
 * caller's, or one `fromResult` raised, is written there (`wasPaged`).
 */
const pagedFailures = new WeakSet<CallFailed>();

/** Whether `cause` is a failure an adapter paged as it read it. */
export const wasPaged = (cause: unknown): boolean =>
	isCallFailed(cause) && pagedFailures.has(cause);

/** The ids a line or a failure names of a call. */
const idsOf = (as: CallingAs, call: string): Fields => {
	const named: Fields =
		as.space === undefined
			? { "loopback.call": call }
			: { "loopback.call": call, "loopback.space.id": as.space };

	return as.requestId === undefined ? named : { ...named, "loopback.request.id": as.requestId };
};

/**
 * Pages for a failure a core answered, as `as` says, the first alerted Worker to read it: an error
 * for a defect, a setting or a bad call, which holds the failure's type and frames, so Workers Issues
 * raises it, and a warning for a store that didn't answer. Messages' `CoreBehind`, which ran nothing
 * and its caller tries again, is paged by nobody.
 */
export const page = (as: CallingAs, failed: CallFailed): void => {
	const { error } = failed;

	if (as.quiet === true || error.code === "CoreBehind") {
		return;
	}

	pagedFailures.add(failed);

	const write = log(as.service);

	const fields: Fields = {
		...idsOf(as, failed.call),
		"error.type": error.code,
		"loopback.incident.id": error.incident,
	};

	if (error.code === "StoreUnreachable") {
		write.warn(as.event, "A call to the core failed, as the core answered", fields);
	} else {
		write.error(as.event, "A call to the core failed, as the core answered", fields, failed);
	}
};

/** What a call came to, read: its data, or the failure the callee answered. */
export type Settled = ServiceResult<unknown, ServiceError>;

/**
 * A binding to a callee's entrypoint, as an adapter calls it: a stub that answers any call by its
 * name, as the callee's raw interface types it (`CoreRpc`, `MessagesCoreRpc`).
 */
export interface Binding {
	readonly [call: string]: (...args: never) => Promise<object | number | null | undefined | void>;
}

/** What a binding's calls are, and how its adapter reads them (`adapter`). */
export interface AdapterSpec<Call extends string, Raw extends Call, Code extends string> {
	/** Every call the binding serves, raw ones among them. */
	readonly calls: ReadonlyArray<Call>;
	/** The calls passed through as they came: a `Response`, or the version handshake. */
	readonly raw: ReadonlyArray<Raw>;
	/** The callee's closed list of codes at `rpc: 2`. */
	readonly codes: ReadonlyArray<Code>;
	/** `args` with `rpc` named where the wire carries it for `call`. */
	readonly wire: (call: Call, args: ReadonlyArray<unknown>) => ReadonlyArray<unknown>;
	/** The classes an older callee threw, by name, as the codes they answer now. */
	readonly legacyNames: Readonly<Partial<Record<string, Code>>>;
	/**
	 * An older callee's bare answer to `call` in the current form, for a call whose data changed:
	 * its data, or the failure it now answers. Its data as it came when not given.
	 */
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- an older callee's answer is whatever it answered bare, read by the call's own old shape
	readonly bare?: (call: Call, data: unknown) => Settled;
	/** Whether a failure the callee answered is paged (`page`): a core's binding. */
	readonly pages: boolean;
}

/**
 * `args` with `rpc` in the caller (the first argument), or for a call `hostArity` names, after every
 * other at its full arity: how the server's core and Messages' carry it.
 */
export const wiredBy =
	<Host extends string>(hostArity: Readonly<Record<Host, number>>) =>
	(call: string, args: ReadonlyArray<unknown>): ReadonlyArray<unknown> => {
		if (Object.hasOwn(hostArity, call)) {
			// SAFETY: hostArity holds the call, as it was just asked.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Object.hasOwn can't narrow the name to a key of the record
			const at = hostArity[call as Host];

			return [...args.slice(0, at), ...Array.from({ length: at - args.length }), RPC_REVISION];
		}

		const [caller, ...rest] = args;

		return Predicate.isObject(caller) ? [{ ...caller, rpc: RPC_REVISION }, ...rest] : args;
	};

/** The incident a core's 500 `server.defect` names in its text, as the core's own line names it. */
const incidentIn = (message: string): string | undefined => /Incident (\S+)\.$/.exec(message)?.[1];

/**
 * The code a socket's upgrade answered 5xx says failed: a 503 is a store, a 500 a setting or a
 * defect, a defect's incident the one the core's answer names, as its line does, or a fresh one
 * where it names none.
 */
const upgradeFailure = async (answer: Response): Promise<ServiceError | undefined> => {
	if (answer.status === 503) {
		return { code: "StoreUnreachable", message: CODE_TEXT.StoreUnreachable };
	}

	if (answer.status < 500) {
		return undefined;
	}

	const body: unknown = await answer
		.clone()
		.json()
		.catch(() => undefined);

	const message =
		Predicate.isObject(body) && "message" in body && Predicate.isString(body.message)
			? body.message
			: "";

	if (Predicate.isObject(body) && "code" in body && body.code === "server.not_configured") {
		return { code: "NotConfigured", message };
	}

	return {
		code: "CallDied",
		message: CODE_TEXT.CallDied,
		incident: incidentIn(message) ?? newIncident(),
	};
};

/**
 * The failure each socket's upgrade answered 5xx came to, as its adapter paged it, by the answer, so
 * a caller that raises it raises the one already paged (`upgradeFailureOf`).
 */
const upgradeFailures = new WeakMap<Response, CallFailed>();

/** The failure an adapter read, and paged, of a socket's upgrade answered 5xx; none for any other answer. */
export const upgradeFailureOf = (answer: Response): CallFailed | undefined =>
	upgradeFailures.get(answer);

/**
 * The error an older callee's named rejection, `cause`, answers now: its code's own fixed text, a
 * defect's with a fresh incident; a code with no fixed text, whose own check or setting says it, as
 * `NotConfigured`, the rejection's own message.
 */
const legacyError = (code: string, cause: unknown): ServiceError => {
	if (code === "CallDied") {
		return { code, message: CODE_TEXT.CallDied, incident: newIncident() };
	}

	if (Object.hasOwn(CODE_TEXT, code)) {
		// SAFETY: CODE_TEXT holds the code, as it was just asked.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Object.hasOwn can't narrow the code to a key of the record
		return { code, message: CODE_TEXT[code as keyof typeof CODE_TEXT] };
	}

	return { code, message: cause instanceof Error ? cause.message : "" };
};

/** An adapter's own members beside the view's: each call as an Effect, and its reader of a result read below it. */
export interface Adapted<Effects, Call extends string, Code extends string> {
	/** Each call but the raw ones as an Effect, paging as the promise form does. */
	readonly effect: Effects;
	/**
	 * A result a reader below the adapter read with `answerOf`, as a host's readiness wait does, as an
	 * Effect: its data, or `CallFailed`, paged as the adapter pages a call's.
	 */
	readonly fromResult: <A>(
		call: Call,
		result: ServiceResult<A, ServiceError & { readonly code: Code }>,
	) => Effect.Effect<A, CallFailed>;
}

/**
 * An adapter over a binding whose calls `spec` describes: the binding's view, each call answering its
 * value and raising what the callee answered it failed with as `CallFailed`, read and paged as `as`
 * says (`Adapted` beside it).
 */
export const adapter =
	<Call extends string, Raw extends Call, Code extends string>(
		spec: AdapterSpec<Call, Raw, Code>,
	) =>
	(stub: Binding, as: CallingAs): Binding => {
		const raws: ReadonlySet<string> = new Set<string>(spec.raw);
		const calls: ReadonlySet<string> = new Set<string>(spec.calls);

		/** Remembers the call a platform fault came from, for the line its caller writes of it. */
		// oxlint-disable-next-line anti-slop/no-unknown-parameters -- what a call rejects with is anything thrown, kept by identity alone
		const remember = (error: unknown, call: string) => {
			if (Predicate.isObject(error)) {
				failedCalls.set(error, idsOf({ ...as, requestId: undefined }, call));
			}
		};

		/** Makes `call` on the stub with `args`, as it answers any name, and answers what crossed back. */
		// oxlint-disable-next-line anti-slop/no-unknown-returns, quality/no-unknown-returns -- what crossed the binding is whatever the callee answered, which `answerOf` reads
		const callOn = async (call: string, args: ReadonlyArray<unknown>): Promise<unknown> => {
			// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a stub answers any name, as a binding names a call by text; no typed access names them all
			const method: unknown = Reflect.get(stub, call);

			if (!Predicate.isFunction(method)) {
				throw new TypeError(`The binding has no call ${call}.`);
			}

			// oxlint-disable-next-line anti-slop/no-reflect-apply, quality/no-reflect-apply -- calls the method on its own stub; a typed method.call would be read off an RPC stub as a remote method
			const answer: unknown = await Reflect.apply(method, stub, args);

			return answer;
		};

		/** A failure the callee answered, raised as `CallFailed` for `call`, and paged where it pages. */
		const raised = (call: string, error: ServiceError): CallFailed => {
			const failed = new CallFailed({ error, call, space: as.space });

			if (spec.pages) {
				page(as, failed);
			}

			return failed;
		};

		/** Makes `call` on the stub as the wire carries it, and reads what it came to. */
		const settle = async (call: Call, args: ReadonlyArray<unknown>): Promise<Settled> => {
			let answer: unknown;

			try {
				answer = await callOn(call, spec.wire(call, args));
			} catch (error) {
				const code = legacyRejection(error, spec.legacyNames);

				if (code === undefined) {
					remember(error, call);

					throw error;
				}

				return { rpc: RPC_REVISION, ok: false, error: legacyError(code, error) };
			}

			const read = answerOf(answer, spec.codes);

			switch (read.form) {
				case "bare":
					return spec.bare === undefined
						? { rpc: RPC_REVISION, ok: true, data: read.data }
						: spec.bare(call, read.data);
				case "tagged":
					return read.result;
				case "undecodable":
					return {
						rpc: RPC_REVISION,
						ok: false,
						error: { code: "CallDied", message: CODE_TEXT.CallDied, incident: newIncident() },
					};
			}
		};

		/**
		 * A raw call, passed through: a socket's upgrade answered 5xx is paged where the binding pages,
		 * and kept by its answer (`upgradeFailureOf`); an older callee's named rejection is raised as
		 * the failure it names, and paged, as a call's is.
		 */
		// oxlint-disable-next-line anti-slop/no-unknown-returns, quality/no-unknown-returns -- a raw call's answer is handed on as it came: a Response, or the version handshake's number
		const raw = async (call: Call, args: ReadonlyArray<unknown>): Promise<unknown> => {
			let answer: unknown;

			try {
				answer = await callOn(call, args);
			} catch (error) {
				const code = legacyRejection(error, spec.legacyNames);

				if (code === undefined) {
					remember(error, call);

					throw error;
				}

				throw raised(call, legacyError(code, error));
			}

			// oxlint-disable-next-line @nkzw/no-instanceof -- a raw call answers a Response or a number, and only a Response is a socket's upgrade
			if (spec.pages && answer instanceof Response) {
				const failure = await upgradeFailure(answer);

				if (failure !== undefined) {
					const failed = new CallFailed({ error: failure, call, space: as.space });

					page(as, failed);
					upgradeFailures.set(answer, failed);
				}
			}

			return answer;
		};

		const promised =
			(call: Call) =>
			// oxlint-disable-next-line anti-slop/no-unknown-returns, quality/no-unknown-returns -- a call's data is what the view types for it, which the proxy's type names
			async (...args: ReadonlyArray<unknown>): Promise<unknown> => {
				if (raws.has(call)) {
					return raw(call, args);
				}

				const settled = await settle(call, args);

				if (settled.ok) {
					return settled.data;
				}

				throw raised(call, settled.error);
			};

		const effected =
			(call: Call) =>
			(...args: ReadonlyArray<unknown>): Effect.Effect<unknown, CallFailed> =>
				Effect.flatMap(
					Effect.promise(async () => settle(call, args)),
					(settled): Effect.Effect<unknown, CallFailed> =>
						settled.ok ? Effect.succeed(settled.data) : Effect.fail(raised(call, settled.error)),
				);

		let effects: object | undefined;

		/** Each call but the raw ones as an Effect, made the first time they are asked for. */
		const effect = (): object => {
			effects ??= Object.fromEntries(
				spec.calls.filter((call) => !raws.has(call)).map((call) => [call, effected(call)]),
			);

			return effects;
		};

		const read = <A>(
			call: Call,
			result: ServiceResult<A, ServiceError>,
		): Effect.Effect<A, CallFailed> =>
			result.ok
				? Effect.succeed(result.data)
				: Effect.suspend(() => {
						const failed = new CallFailed({ error: result.error, call, space: as.space });

						if (spec.pages) {
							page(as, failed);
						}

						return Effect.fail(failed);
					});

		// The proxy answers each of the view's names with the call `promised` makes, which answers what
		// the view answers for it, and `effect` and `fromResult` with the adapter's own; every other
		// name, as a stub's own `Symbol.dispose`, runs on the stub. Its caller names the view.
		return new Proxy(stub, {
			get(target, name) {
				if (name === "effect") {
					return effect();
				}

				if (name === "fromResult") {
					return read;
				}

				if (Predicate.isString(name) && calls.has(name)) {
					// SAFETY: calls holds exactly the spec's calls.
					// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a ReadonlySet<string>'s has can't narrow the name to Call
					return promised(name as Call);
				}

				// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as an RPC stub answers any; no typed access names them all
				const value: unknown = Reflect.get(target, name);

				if (Predicate.isFunction(value)) {
					const own: unknown = value.bind(target);

					return own;
				}

				return value;
			},
		});
	};

/** Each of a core's calls but the raw ones, as an Effect: its data, or `CallFailed`; a platform fault dies. */
export type CoreEffects = {
	readonly [Call in Exclude<CoreCall, RawCall>]: (
		...args: Parameters<CoreCalls[Call]>
	) => Effect.Effect<Awaited<ReturnType<CoreCalls[Call]>>, CallFailed>;
};

/** A core as `coreCalls` reads it: `CoreCalls`, each call as an Effect too, and its reader for a result read below it. */
export interface CoreAdapter extends CoreCalls, Adapted<CoreEffects, CoreCall, CoreError["code"]> {}

/** How the server's core's binding is read (`coreCalls`). */
const CORE_SPEC: AdapterSpec<CoreCall, RawCall, CoreError["code"]> = {
	calls: CORE_CALLS,
	raw: RAW_CALLS,
	codes: CORE_CODES,
	wire: wiredBy(HOST_ARITY),
	legacyNames: { StoreUnreachable: "StoreUnreachable", CallDied: "CallDied" },
	pages: true,
};

const coreAdapter = adapter(CORE_SPEC);

/**
 * The core behind `stub`, read as `CoreCalls` (`CoreAdapter`): every call names `rpc`, reads its
 * answer, raises what the core answered it failed with as `CallFailed`, and pages for it as `as`
 * says. A stub's own members, as `Symbol.dispose` on a stub handed back over RPC, stay its own.
 */
export const coreCalls = <Stub extends CoreRpc>(
	stub: Stub,
	as: CallingAs,
): CoreAdapter & Omit<Stub, keyof CoreRpc> =>
	// SAFETY: the adapter answers each of `CoreCalls`' names with the call it makes, which answers what
	// `CoreCalls` answers for it (`adapter`), `effect` and `fromResult` with its own, and every other
	// name as the stub does.
	// oxlint-disable-next-line anti-slop/no-chained-type-assertions, quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- a proxy's type is its target's, which it reads as the view: no type relates the two
	coreAdapter(stub, as) as unknown as CoreAdapter & Omit<Stub, keyof CoreRpc>;
