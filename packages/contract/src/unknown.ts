import { Schema, SchemaGetter } from "effect";

/**
 * What a reader makes of a message it can't read: one of a kind, outcome or type it doesn't know, as
 * it meets one from a newer revision of the contract. It keeps what it can still show and what the
 * message said it was, so that one message is drawn as "can't be shown" instead of failing
 * everything around it. The generated schemas end each union a release can grow with one of these
 * (`scripts/schemas.ts`). See docs/versioned-messages.md.
 */

/** Who an unknown ask was raised by, read as leniently as the rest of it. */
interface UnknownActor {
	readonly id: string;
	readonly name?: string;
}

/** What the person reading an unknown ask may do with it, as `Permissions` says. */
interface UnknownPermissions {
	readonly see: boolean;
	readonly askBack: boolean;
	readonly decide: boolean;
	readonly dismiss: boolean;
	readonly share: boolean;
}

/** An ask of a kind this reader doesn't know, or that it can't otherwise read. */
export interface UnknownAsk<Status extends string = string> {
	readonly kind: "unknown";
	/** The kind it said it was. */
	readonly was: string;
	readonly id: string;
	/** Its status, or `closed` when that is unknown too, so it never asks for attention it can't get. */
	readonly status: Status;
	readonly waiting: boolean;
	/** Until when it shows an agent waiting, when it says, so an inbox stops showing one then. */
	readonly waitingUntil?: string;
	readonly project?: string;
	readonly client?: string;
	readonly raisedBy?: UnknownActor;
	/** Whose store holds it, so an ask of a kind this reader doesn't know still routes. */
	readonly owner: string;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly closedAt?: string;
	/** Until when the person reading it snoozed it, so an inbox hides it as it hides any other. */
	readonly snoozedUntil?: string;
	/** When the person reading it archived it, so an inbox leaves it out as it does any other. */
	readonly archivedAt?: string;
	/**
	 * What the person reading it may do with it, when it says, so an ask that can't be shown is
	 * dismissed only by someone who may.
	 */
	readonly permissions?: UnknownPermissions;
}

const Actor = Schema.Struct({ id: Schema.String, name: Schema.optionalKey(Schema.String) });

const Permissions = Schema.Struct({
	see: Schema.Boolean,
	askBack: Schema.Boolean,
	decide: Schema.Boolean,
	dismiss: Schema.Boolean,
	share: Schema.Boolean,
});

/**
 * What an unknown ask is read for: what every ask has had in every revision, which a list of asks
 * shows and sorts by, the reader's own marks on it, which say whether a list shows it at all, and
 * what they may do with it. Only the identity, the owner, status and times are required, so an ask
 * from a newer revision that has dropped anything else still reads as one.
 */
const AskFields = Schema.Struct({
	kind: Schema.String,
	id: Schema.String,
	status: Schema.String,
	waiting: Schema.optionalKey(Schema.Boolean),
	waitingUntil: Schema.optionalKey(Schema.String),
	project: Schema.optionalKey(Schema.String),
	client: Schema.optionalKey(Schema.String),
	raisedBy: Schema.optionalKey(Actor),
	owner: Schema.String,
	createdAt: Schema.String,
	updatedAt: Schema.String,
	closedAt: Schema.optionalKey(Schema.String),
	snoozedUntil: Schema.optionalKey(Schema.String),
	archivedAt: Schema.optionalKey(Schema.String),
	permissions: Schema.optionalKey(Permissions),
});

/**
 * The union member for an ask this reader can't read, given the statuses it knows and the one it
 * shows an ask as whose own status isn't among them.
 */
export const unknownAsk = <Status extends string>(
	statuses: Schema.Codec<Status>,
	closed: NoInfer<Status>,
) => {
	const known = Schema.is(statuses);

	return AskFields.pipe(
		Schema.decodeTo(
			Schema.Struct({
				kind: Schema.Literal("unknown"),
				was: Schema.String,
				id: Schema.String,
				status: statuses,
				waiting: Schema.Boolean,
				waitingUntil: Schema.optionalKey(Schema.String),
				project: Schema.optionalKey(Schema.String),
				client: Schema.optionalKey(Schema.String),
				raisedBy: Schema.optionalKey(Actor),
				owner: Schema.String,
				createdAt: Schema.String,
				updatedAt: Schema.String,
				closedAt: Schema.optionalKey(Schema.String),
				snoozedUntil: Schema.optionalKey(Schema.String),
				archivedAt: Schema.optionalKey(Schema.String),
				permissions: Schema.optionalKey(Permissions),
			}),
			{
				decode: SchemaGetter.transform(({ kind, status, waiting, ...rest }) => ({
					...rest,
					kind: "unknown" as const,
					was: kind,
					status: known(status) ? status : closed,
					waiting: waiting ?? false,
				})),
				encode: SchemaGetter.transform(({ was, ...rest }) => ({ ...rest, kind: was })),
			},
		),
	);
};

/** A message whose `type` this reader doesn't know: the type `unknown`, and what it was. */
const unknownType = Schema.Struct({ type: Schema.String }).pipe(
	Schema.decodeTo(Schema.Struct({ type: Schema.Literal("unknown"), was: Schema.String }), {
		decode: SchemaGetter.transform(({ type }) => ({ type: "unknown" as const, was: type })),
		encode: SchemaGetter.transform(({ was }) => ({ type: was })),
	}),
);

/** A block of content of a type this reader doesn't know. */
export interface UnknownBlock {
	readonly type: "unknown";
	readonly was: string;
}

export const unknownBlock = unknownType;

/** A frame on the event socket of a type this reader doesn't know. Readers skip it. */
export interface UnknownEvent {
	readonly type: "unknown";
	readonly was: string;
}

export const unknownEvent = unknownType;

/**
 * A change to an ask of a type this reader doesn't know: the type `unknown`, what it was, and what
 * every change carries (`ChangeCommon`), so it is still known by its id, its ask and when it
 * happened, and one handed over again is still known as the same. Who made it is read as leniently
 * as an unknown ask's `raisedBy`.
 */
export interface UnknownChange {
	readonly type: "unknown";
	/** The type it said it was. */
	readonly was: string;
	readonly id: string;
	readonly seq: number;
	readonly at: string;
	readonly workspace: string;
	readonly person: string;
	readonly askId: string;
	readonly actor?: UnknownActor;
}

/** What every change has carried in every revision since changes began, and an actor if it reads. */
const ChangeFields = {
	id: Schema.String,
	seq: Schema.Number,
	at: Schema.String,
	workspace: Schema.String,
	person: Schema.String,
	askId: Schema.String,
	actor: Schema.optionalKey(Actor),
};

export const unknownChange = Schema.Struct({ type: Schema.String, ...ChangeFields }).pipe(
	Schema.decodeTo(
		Schema.Struct({ type: Schema.Literal("unknown"), was: Schema.String, ...ChangeFields }),
		{
			decode: SchemaGetter.transform(({ type, ...rest }) => ({
				...rest,
				type: "unknown" as const,
				was: type,
			})),
			encode: SchemaGetter.transform(({ was, ...rest }) => ({ ...rest, type: was })),
		},
	),
);

/** A reply with an outcome this reader doesn't know. */
export interface UnknownReply {
	readonly outcome: "unknown";
	readonly was: string;
}

export const unknownReply = Schema.Struct({ outcome: Schema.String }).pipe(
	Schema.decodeTo(Schema.Struct({ outcome: Schema.Literal("unknown"), was: Schema.String }), {
		decode: SchemaGetter.transform(({ outcome }) => ({
			outcome: "unknown" as const,
			was: outcome,
		})),
		encode: SchemaGetter.transform(({ was }) => ({ outcome: was })),
	}),
);
