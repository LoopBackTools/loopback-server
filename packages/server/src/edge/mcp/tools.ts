import type { ServerContext, StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { agentRefusal } from "@loopbacktools/contract";
import type { Refused } from "@loopbacktools/contract";
import { Predicate } from "effect";
import { RETRY_AFTER_SECONDS } from "../problems.ts";
import { incident, logUnhandled, notConfigured, retryLater, turnedAway } from "../run.ts";
import type { Departure } from "../wait.ts";

/**
 * The layer the edge gives every tool its MCP server serves, the inbox's and each mount's part's:
 * each schema converted to JSON Schema once per isolate, arguments a schema refuses refused as an
 * agent reads a refusal (`agentRefusal`), in the SDK's words, progress told to a client that asked
 * for it, the SDK's end of a call heard as its caller gone, and a call that failed answered as an
 * agent reads it, logged once under the request's id. The inbox's own tools have a layer of their own
 * over it (`LoopbackMcpServer`), which no mount's tool is served.
 */

/** How a schema is turned into JSON Schema, and what it is asked with. */
type Converter = StandardSchemaWithJSON["~standard"]["jsonSchema"];

type ConversionOptions = Parameters<Converter["input"]>[0];

/** A schema's JSON Schema, as a converter gives it. */
export type Converted = ReturnType<Converter["input"]>;

/** A JSON Schema, and everything in it, frozen: what one reader is handed, the next is too. */
const frozen = <T>(value: T): T => {
	if (Predicate.isObjectOrArray(value) && !Object.isFrozen(value)) {
		Object.freeze(value);

		for (const inner of Object.values(value)) {
			frozen(inner);
		}
	}

	return value;
};

/** Whether the server would convert `schema` through its own `~standard.jsonSchema`. */
const convertible = <S>(schema: S): schema is S & StandardSchemaWithJSON => {
	if (!Predicate.isObjectKeyword(schema)) {
		return false;
	}

	if (!("~standard" in schema)) {
		return false;
	}

	const standard = schema["~standard"];

	return (
		Predicate.isObjectOrArray(standard) &&
		"validate" in standard &&
		Predicate.isFunction(standard.validate) &&
		"jsonSchema" in standard &&
		Predicate.isObjectOrArray(standard.jsonSchema)
	);
};

/** A schema's validation, what it answers, and one thing wrong with what it was given. */
export type Validate = StandardSchemaWithJSON["~standard"]["validate"];

export type Validated = Awaited<ReturnType<Validate>>;

type Issue = NonNullable<Validated["issues"]>[number];

/** One thing wrong with a call's arguments, as the SDK words it: where, then what. */
const worded = ({ path, message }: Issue): string =>
	path === undefined || path.length === 0
		? message
		: `${path.map((step) => String(Predicate.isObject(step) && "key" in step ? step.key : step)).join(".")}: ${message}`;

/** A refusal thrown as the refusal an agent reads, which the SDK answers as the tool's error. */
const thrown = (refused: Refused): never => {
	throw new Error(agentRefusal(refused));
};

/**
 * What a tool's arguments are checked by: its schema's own validation, but that what it refuses is
 * refused with `refuse`, by default thrown as the refusal an agent reads (`agentRefusal`), in the
 * SDK's words. The SDK answers a thrown error's message, as it is, as the tool's error, where issues
 * handed back to it would become text of its own, with no code in it.
 */
export const refusingInvalid =
	(tool: string, validate: Validate, refuse: (refused: Refused) => Validated = thrown): Validate =>
	async (value, options) => {
		const checked = await validate(value, options);

		return checked.issues === undefined || checked.issues.length === 0
			? checked
			: refuse({
					code: "request.invalid",
					message: `Input validation error: Invalid arguments for tool ${tool}: ${checked.issues.map(worded).join(", ")}`,
				});
	};

/** How a layer checks a tool's arguments, and what it lists of its input. */
export interface LayerOf {
	/** What checks a call of `tool`'s arguments, from its schema's own validation. */
	readonly validate: (tool: string, validate: Validate) => Validate;
	/** What `tool` lists of its input, from its schema's JSON Schema. */
	readonly listed: (tool: string, json: Converted) => Converted;
}

/** A layer of the tools the edge serves, as `toolLayer` makes one. */
export interface ToolLayer {
	/**
	 * A Standard Schema that is `schema`, the arguments or the output of `tool`, in every way but two.
	 * Its JSON Schema, for each direction and target, is worked out the first time it is asked for and
	 * kept, frozen, and arguments it doesn't take are refused as the layer refuses them. Its vendor and
	 * version are the schema's own. Options other than the target, which the SDK never passes, go
	 * straight to the schema, since what they change can't be told apart here.
	 *
	 * Anything else the server is handed, such as a raw shape of fields or a schema that can't give its
	 * own JSON Schema, is left as it is, for the server to wrap, convert or refuse as it always has.
	 */
	readonly standInFor: <S extends StandardSchemaWithJSON | undefined>(tool: string, schema: S) => S;
}

/**
 * A layer that checks a tool's arguments and lists its input as `layer` says, each schema's stand-in
 * kept by the schema and the tool it stands in for: a server built for a request is handed the same
 * schema objects as the one before it, so a stand-in made for the first serves every server after
 * it in the isolate, and goes when its schema does.
 */
export const toolLayer = (layer: LayerOf): ToolLayer => {
	const standIns = new WeakMap<StandardSchemaWithJSON, Map<string, StandardSchemaWithJSON>>();

	return {
		standInFor: <S extends StandardSchemaWithJSON | undefined>(tool: string, schema: S): S => {
			if (!convertible(schema)) {
				return schema;
			}

			const kept = standIns.get(schema) ?? new Map<string, StandardSchemaWithJSON>();
			standIns.set(schema, kept);
			const known = kept.get(tool);

			if (known !== undefined) {
				// SAFETY: the stand-in for an `S` is made only here, from that `S`, and the server reads
				// nothing of a tool's schema but `~standard`, which the stand-in carries in full.
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the stand-in is not an S, only its ~standard; handing the server the schema itself would work out its JSON Schema again on every list, which the stand-in is there to stop
				return known as S;
			}

			const converted = new Map<string, Converted>();

			const listed = (io: keyof Converter, options: ConversionOptions): Converted => {
				const json = schema["~standard"].jsonSchema[io](options);

				return io === "input" ? layer.listed(tool, json) : json;
			};

			const convert =
				(io: keyof Converter) =>
				(options: ConversionOptions): Converted => {
					if (options.libraryOptions !== undefined) {
						return listed(io, options);
					}

					const key = `${io} ${options.target}`;
					let json = converted.get(key);

					if (json === undefined) {
						json = frozen(listed(io, options));
						converted.set(key, json);
					}

					return json;
				};

			const standIn: StandardSchemaWithJSON = {
				"~standard": {
					version: schema["~standard"].version,
					vendor: schema["~standard"].vendor,
					validate: layer.validate(tool, (value, options) =>
						schema["~standard"].validate(value, options),
					),
					jsonSchema: { input: convert("input"), output: convert("output") },
				},
			};

			kept.set(tool, standIn);

			// SAFETY: the server reads nothing of a tool's schema but `~standard`, which the stand-in
			// carries in full.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the stand-in is not an S, only its ~standard; handing the server the schema itself would work out its JSON Schema again on every list, which the stand-in is there to stop
			return standIn as S;
		},
	};
};

/**
 * The layer every tool the edge serves is given: arguments its schema refuses thrown as the refusal
 * an agent reads, and its input listed as its schema gives it.
 */
export const EVERY_TOOL: ToolLayer = toolLayer({
	validate: (tool, validate) => refusingInvalid(tool, validate),
	listed: (_tool, json) => json,
});

/**
 * How a tool call tells its client it is alive while it waits: a progress notification every lap,
 * saying `message`, to a client that asked for them, which keeps its idle timer from giving up on a
 * long wait.
 */
export const progressTo =
	(context: ServerContext, message: string) =>
	async (step: number): Promise<void> => {
		const progressToken = context.mcpReq._meta?.progressToken;

		if (progressToken === undefined) {
			return;
		}

		await context.mcpReq.notify({
			method: "notifications/progress",
			params: { progressToken, progress: step, message },
		});
	};

/**
 * A call that failed tells the agent what to do when a setting is the cause, or when a core is being
 * made or updated and calling again is safe, and that its credential ran out, when it did as the call
 * went on (`turnedAway`); otherwise only the incident to quote, logged under the
 * request's id (`logUnhandled`), as a warning naming only the request when it came back over RPC,
 * which the Worker it reached logged: never Loopback's internals. Each is a refusal an agent reads
 * (`agentRefusal`), with the code its route answers (`answerUnhandled`).
 */
export const failedFor =
	(requestId: string) =>
	(cause: unknown): never => {
		logUnhandled(cause, requestId);
		const refused = turnedAway(cause);

		if (refused !== undefined) {
			return thrown({ code: "auth.unauthorized", message: refused.reason });
		}

		const later = retryLater(cause);

		if (later !== undefined) {
			return thrown({
				code: "core.retry_later",
				message: later.message,
				retryAfterSeconds: RETRY_AFTER_SECONDS,
			});
		}

		const missing = notConfigured(cause);

		return thrown(
			missing === undefined
				? { code: "server.defect", message: incident(requestId) }
				: { code: "server.not_configured", message: missing.message },
		);
	};

/**
 * The SDK's end of a tool call, as a departure: it aborts the call's signal when it closes the call,
 * as it does once the response stream is cancelled, which is how a runtime stops streaming to a
 * client that has gone without touching the request's signal. A cancellation sent on another request
 * never reaches a server built for one request, so while the call waits, nothing else aborts it.
 */
export const sdkEnded = (context: ServerContext): Departure => ({
	signal: context.mcpReq.signal,
	means: "sdk",
});
