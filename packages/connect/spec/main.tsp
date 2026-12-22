import "@typespec/http";
import "@typespec/openapi";
import "@typespec/versioning";

using Http;
using Versioning;
using OpenAPI;

// Loopback Connect's contract. Everything its HTTP API takes and answers, and every message on its two
// WebSockets, is declared here, and only here. It imports nothing of Loopback's own contract or of
// Messages'.

/**
 * Loopback Connect: how a person's devices find their Macs, pair with them, and are removed.
 *
 * The service can take access away, and never give it. Who may reach a Mac is a list inside that Mac,
 * and no message here can add to it: an approval is signed by a device already on the list, over the
 * new device's keys, and the Mac checks it itself. What passes between two devices while they pair is
 * passed on unread.
 *
 * Two kinds of caller. A person calls with a Connect token from their sign-in, and a Mac signs each of
 * its calls with its machine key, as an HTTP Message Signature (RFC 9421) labelled `connect` over
 * `@method`, `@target-uri` and, with a body, `content-digest`, with `created`, `nonce`, `keyid` (the
 * public key itself), `alg="ml-dsa-87"` and `tag="loopback-connect-1"`. Beside it goes the Mac's
 * pass, in `Loopback-Connect-Pass-Token`. It is checked first, and without a good one the call goes no further.
 *
 * A refusal is a `Problem`, with its code in `Loopback-Connect-Refusal` too. Every response names the
 * latest revision of this contract the server knows in `Loopback-Connect-Revision`. A revision only
 * ever adds, and every released one stays served, since an installed app can't reload as a page can. A
 * reader passes over a field or a message it doesn't know.
 *
 * The WebSockets close with 4001 when the Mac is updating, so connect again; 4002 when the other side
 * left the pairing window, and 4003 when its time is up, so start again with a new window; 4004 when a
 * newer connection from the same Mac took over, with the `nonce` of the call that opened it as the
 * reason, so don't connect again by yourself unless it was your own; 4005 when a
 * message couldn't be read, so connect again, waiting longer each time; 4006 when this Mac was
 * removed, so don't connect again until the person adds it back; and 4009 when this Mac said more than
 * 120 messages in a minute, so connect again, waiting longer each time. Its answers to removals it was
 * sent, and its `ping`s, aren't counted. They close with 1011 (RFC 6455) when something went wrong on the
 * server, or when a Mac left something it was sent unanswered for a minute, so connect again.
 */
@versioned(Revisions)
@service(#{ title: "Loopback Connect" })
@server("/connect/v1", "Loopback Connect API")
namespace LoopbackConnect;

/**
 * The contract's revisions, oldest first. A change is a new revision, marked with `@added`, and only
 * ever adds. The latest may be open, being built (`OPEN_REVISION` in scripts/open-revision.ts), and
 * changes until it is released. A released one is frozen in `revisions/`.
 */
enum Revisions {
	/** The first revision. */
	r1,
}

// --- bytes ----------------------------------------------------------------------------------------

/** An ML-DSA-87 public key (FIPS 204): its 2,592 bytes, as base64url without padding. */
@pattern("^[A-Za-z0-9_-]{3456}$")
scalar PublicKey extends string;

/**
 * An ML-DSA-87 signature (FIPS 204), pure and with an empty context: its 4,627 bytes, as base64url without
 * padding.
 */
@pattern("^[A-Za-z0-9_-]{6169}[AQgw]$")
scalar Signature extends string;

/** A SHA-256, as base64url without padding: a print of a list, a commitment. */
@pattern("^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$")
scalar Hash extends string;

/**
 * A Mac's pass, as base64url without padding: an HMAC-SHA-256 over `loopback-connect/pass/1`, the store's
 * address and the Mac's machine key, by a key only the service has. It isn't a secret, as it does nothing
 * without the machine key it was made for.
 */
@pattern("^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$")
scalar Pass extends string;

/**
 * A device's id: the RFC 7638 thumbprint of a Mac's machine key, or of a phone's person's key. It is the
 * SHA-256 of `{"alg":"ML-DSA-87","kty":"AKP","pub":"<the key>"}`, so it covers the key's kind too.
 */
@pattern("^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$")
scalar DeviceId extends string;

/** The address of a person's store. It opens nothing. */
const storePattern = "^[0-9a-f]{64}$";

/** An id this service made: a pairing window, an order. */
const idPattern = "^[0-9a-f]{32}$";

/** An id a Mac made, of something waiting for the person. */
const waitingPattern = "^[0-9a-f]{32,64}$";

@pattern(idPattern)
scalar MadeId extends string;

// --- devices --------------------------------------------------------------------------------------

/**
 * What a device is. A reader shows a device of a kind it doesn't know by its name, offers to remove it,
 * and does nothing else with it.
 */
enum Kind {
	mac,
	phone,
}

/**
 * The kinds of key a device may have, all of its keys being of one. This is what the service takes. Where
 * it says what a device has, `alg` is plain text, as that may be a kind a later revision took.
 */
enum Alg {
	mlDsa87: "ML-DSA-87",
}

/** A device's public keys. A Mac has all three and a phone has no machine key. */
model Keys {
	/** What kind they are. Read it first: keys of another kind have another length. */
	alg: Alg;

	/** Says it is the person's own app calling. A phone's id is this key's. */
	person: PublicKey;

	/** Approves a new device, with a face, a finger or a password. */
	approval: PublicKey;

	/** Says it is this Mac. A Mac's id is this key's. */
	machine?: PublicKey;
}

/** One signature from each of a device's keys, over the same bytes. */
model Signatures {
	person: Signature;
	approval: Signature;
	machine?: Signature;
}

/** Which side of a pairing a statement speaks for, or neither, when a device is registered. */
enum Side {
	/** It opened the window. */
	holder,

	/** It is being added. */
	joiner,

	/** It is being registered with the service. */
	device,
}

/** What a device says it is. Signed as one field, itself a list of fields (vectors/connect-v1.json). */
model Statement {
	side: Side;
	id: DeviceId;
	kind: Kind;

	/** Its name, 1 to 64 Unicode code points. Whoever makes it writes it in NFC, and every reader takes it as it came. */
	name: string;

	keys: Keys;
}

/** How a Mac is reached. A reader takes one it doesn't know as unknown. */
enum Way {
	/** Through Loopback's own tunnel. */
	ours: "ours",

	/** Through a tunnel in the person's own Cloudflare account. */
	yourAccount: "your-account",

	/** At an address the person set up themselves. */
	yourAddress: "your-address",
}

/** Whether a Mac can be reached now. A reader takes one it doesn't know as unknown. */
enum Presence {
	online,

	/** It said it was going to sleep. */
	asleep,

	/** It is installing an update, for at most 5 minutes. */
	updating,

	/** Not heard from in the last 75 seconds. */
	offline,
}

/** What the service knows of a Mac, as the Mac last said. */
model MacState {
	presence: Presence;

	/** When it was last heard from, if it ever was. */
	lastSeen?: utcDateTime;

	/** The version of its daemon. */
	version?: string;

	way?: Way;

	/** Where its door is. The web isn't told. */
	address?: string;

	/** What it shows with every call, for its own app to hand it. The web isn't told. */
	pass?: Pass;
}

/** A registered device. */
model Device {
	id: DeviceId;
	kind: Kind;
	name: string;

	/**
	 * What kind its keys are, the keys themselves being nobody's to take from here: pairing gives a Mac's
	 * true id. A reader names a device whose kind it doesn't know, offers to remove it, and does nothing else
	 * with it.
	 */
	alg: string;

	registeredAt: utcDateTime;

	/** True while a removal of it waits for a Mac. */
	leaving: boolean;

	/**
	 * Which of the person's sign-ins registered it last, so that ending one can offer to remove what it
	 * added. It opens nothing.
	 */
	signIn?: string;

	/** On a Mac. */
	mac?: MacState;
}

/** Another Mac of the same person's, as a Mac is told of it: where it is, and whether it can be reached. */
model OtherMac {
	/** Worked out from its keys, so it is how a Mac is known, and nothing it says of itself is. */
	id: DeviceId;

	/** One with another time than it had was removed since, and registered again: it counts as gone. */
	registeredAt: utcDateTime;

	presence: Presence;

	/** When it was last heard from, if it ever was. */
	lastSeen?: utcDateTime;

	/** Where it is reached, if it is. */
	address?: string;
}

/** A person's Macs, but for the one that asks. Nothing here names one, or says anything of a phone. */
model OtherMacs {
	macs: OtherMac[];
}

/** A pairing window that is open. */
model Window {
	id: MadeId;

	/** The device that opened it. */
	holder: DeviceId;

	closesAt: utcDateTime;

	/** Whether somebody has joined, so nobody else can. */
	joined: boolean;
}

/** Which version of its list a Mac last named, signed by its machine key. */
model Seen {
	@minValue(0) number: safeint;
	print: Hash;
	sig: Signature;
}

/** A device shut out by a removal. */
model ShutOut {
	id: DeviceId;

	/** 1 to 64 characters, as its statement had it. */
	name: string;
}

/** What says that a Mac's answer is its own, for a device that knows the Mac by its id. */
model RemovalProof {
	/** What kind of key the Mac signed with. */
	alg: string;

	/** Its whole machine key. It is that Mac's only if the Mac's id is worked out from it. */
	machine: string;

	seen: Seen;

	/** That key over `loopback-connect/removed/1`, the order, the `ask`, what was to go, `out`, `seen`. */
	signature: string;
}

/** What a Mac answered a removal with, exactly as it signed it. */
model RemovalAnswer {
	/** The order it answered, and the Mac. */
	id: MadeId;

	mac: DeviceId;

	/** The number that whoever asked for the removal drew for it. */
	ask: MadeId;

	/** What it says it was asked to remove. */
	device: DeviceId;

	at: utcDateTime;

	/** Every device it shut out: the one removed, and those it had approved, and those they had. */
	out: ShutOut[];

	/**
	 * What to check it with, before anything in it is shown. The order in it has to be the one that was
	 * asked about, the `ask` the one the app drew, and the device the one it named: a service
	 * that lies could have had the Mac remove another, or show an answer from before. The web is given none, as it knows no Mac's key.
	 */
	proof?: RemovalProof;
}

/** That a Mac answered a removal, when, and how many devices it shut out. */
model RemovalFinished {
	at: utcDateTime;

	/** 0 where the Mac had no such device. */
	@minValue(0) out: int32;
}

/** A removal on its way to one Mac, or answered by it. */
model Removal {
	id: MadeId;
	mac: DeviceId;

	/** The device to take out, whatever entry it holds there. */
	device: DeviceId;

	askedAt: utcDateTime;

	/** Absent until the Mac has answered. `GET /removals/{order}` has the answer itself. */
	finished?: RemovalFinished;
}

/** A person's devices, and all that is under way between them. */
model Devices {
	/** The address of the person's store. A device signs it when it registers. It opens nothing. */
	@pattern(storePattern) store: string;

	devices: Device[];
	windows: Window[];
	removals: Removal[];
}

/** A device to register: its statement, and each of its keys over it. */
model Registration {
	statement: Statement;

	/** Over `loopback-connect/register/1`, the store's address, the statement. */
	signatures: Signatures;
}

/** A device registered. Registering it again exactly as it was answers the same. */
model Registered {
	@pattern(storePattern) store: string;
	id: DeviceId;

	/** On a Mac: what it shows with every call. With none it makes no call. */
	pass?: Pass;
}

/**
 * What to remove. With `mac`, the device stays registered and only that Mac is asked. Without it, the
 * device leaves the account and every Mac is asked.
 */
model RemovalRequest {
	/**
	 * Drawn anew by whoever calls, for each removal a person asks for. Each Mac signs it with its answer, so
	 * no earlier answer can pass for that. The same one again answers as it did before and does nothing, for
	 * 10 minutes and for as long as an order of it is left.
	 */
	ask: MadeId;

	/**
	 * Never an entry on a Mac's list: that is one approval, and a device that was approved again has a new
	 * one. So an order for the old one would find nobody, though the device is listed.
	 */
	device: DeviceId;

	mac?: DeviceId;
}

/** An order for one Mac. */
model Order {
	id: MadeId;
	mac: DeviceId;
}

/** What was begun by a removal. With no orders there is no Mac to tell, and that is all it says. */
model Removals {
	orders: Order[];

	/**
	 * Whether the person had the device when this `ask` first came. One on its way out already, as a Mac has
	 * still to answer, is theirs no more.
	 */
	wasRegistered: boolean;
}

/** Opens a pairing window for a device the person already has. */
model WindowRequest {
	holder: DeviceId;
}

/** A pairing window, and the seat only its holder is given. */
model WindowOpened {
	id: MadeId;

	/** Works once, in `Loopback-Connect-Seat-Token`: whoever sends it is the holder. */
	@pattern("^[0-9a-f]{64}$") seat: string;

	closesAt: utcDateTime;
}

// --- a Mac's own calls ----------------------------------------------------------------------------

/** How a Mac is reached when it isn't through our tunnel. */
enum OwnWay {
	yourAccount: "your-account",
	yourAddress: "your-address",
}

/** Where a Mac's door is: an `https://` address, with nothing after the host but a port. */
@maxLength(255)
@pattern("^https://[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::(?!443$)(?:[1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5]))?$")
scalar Address extends string;

model AddressRequest {
	way: OwnWay;
	address: Address;
}

/** How our tunnel for a Mac is coming along. A reader takes one it doesn't know as `making`. */
enum TunnelStatus {
	making,
	ready,

	/** Our tunnels are full. */
	full,

	/** It couldn't be made, and is still being tried now and then. */
	failed,
}

/** The Mac's tunnel through us. */
model Tunnel {
	status: TunnelStatus;

	/** When ready: where it is. */
	address?: string;

	/** When ready: what `cloudflared` runs it with. */
	key?: string;

	/**
	 * While a new address is being made to move to, or couldn't be: how that is coming along. The
	 * address and key above are then still the old ones.
	 */
	move?: TunnelStatus;
}

/** Something on the Mac that needs the person, by an id only the Mac understands. */
model WaitingRequest {
	@pattern(waitingPattern) id: string;
}

// --- a Mac's socket -------------------------------------------------------------------------------

/** What a Mac is doing. The service takes one it doesn't know for `awake`, and stays connected. */
enum MacDoing {
	awake,
	asleep,
	updating,
}

/**
 * The last `seen` we hold for this Mac, or none. Always the first message on the socket, before which
 * the Mac does nothing, and the answer to each `state` and `removed`: what we held before it.
 */
model SeenMessage {
	type: "seen";
	seen?: Seen;

	/**
	 * In the first message on a socket, and no other: the `order` of each removal that waits for this Mac,
	 * oldest first, and empty where none does. They follow at once, in that order, and the Mac's door stays
	 * closed until it has carried out each that is named. A first one without it is badly formed. In a later
	 * one it is passed over.
	 */
	waiting?: MadeId[];

	/** In the first message alone, where the Mac called with a pass of an older key: its new one. */
	pass?: Pass;
}

/**
 * Take a device out of the list, whatever entry it holds as this arrives, and all it approved. Sent until
 * a `removed` finishes it. Without a `device` it is badly formed, and the Mac closes the connection.
 */
model RemovalMessage {
	type: "removal";
	order: MadeId;

	/** The number that whoever asked for the removal drew for it. */
	ask: MadeId;

	device: DeviceId;
}

/** The Mac's tunnel changed: ask for it again. */
model TunnelMessage {
	type: "tunnel";
}

/** What the service sends a Mac. A Mac passes over a type it doesn't know. */
union ToMac {
	seen: SeenMessage,
	removal: RemovalMessage,
	tunnel: TunnelMessage,
}

/** What a Mac says of itself: on connecting, once it has read our `seen`, and whenever any of it changes. */
model StateMessage {
	type: "state";
	doing: MacDoing;
	@minLength(1) @maxLength(64) version: string;

	/** The address its door is reached at now. */
	address?: Address;

	seen: Seen;

	/** The print of the `seen` we last gave or kept, or absent when we gave an empty one. */
	held?: Hash;
}

/** A removal carried out. */
model RemovedMessage {
	type: "removed";
	order: MadeId;

	/** The order's own. */
	ask: MadeId;

	/** The order's own: one with another is refused. */
	device: DeviceId;

	@maxItems(64) out: ShutOut[];
	seen: Seen;

	/** As in `state`. */
	held?: Hash;

	/**
	 * The machine key over `loopback-connect/removed/1`, the order, the `ask`, the device, each id and name
	 * in `out`, `seen`.
	 */
	signature: Signature;
}

/** What a Mac sends the service. A text `ping` is answered `pong`, and isn't one of these. */
union FromMac {
	state: StateMessage,
	removed: RemovedMessage,
}

// --- pairing --------------------------------------------------------------------------------------

/** First from each side: SHA-256 over `loopback-connect/commit/1`, its statement, its random bytes. */
model Commit {
	type: "commit";
	commit: Hash;
}

/** What a side committed to, sent only once it holds the other's `commit`. */
model Reveal {
	type: "reveal";
	statement: Statement;

	/** 16 random bytes, as base64url without padding. */
	@pattern("^[A-Za-z0-9_-]{21}[AQgw]$") random: string;
}

/** The joiner's keys over `loopback-connect/proof/1`, the side, the transcript. */
model Proof {
	type: "proof";
	signatures: Signatures;

	/** Whether the joiner scanned the holder's code. It only tells the holder what to show. */
	scanned: boolean;
}

/** A Mac that added the joiner, by its true id, which is all it takes to know its key by. */
model ApprovedMac {
	id: DeviceId;

	/** What kind its keys are. */
	alg: string;

	name: string;
}

/** The holder's answer: its own proof, and the Macs the joiner may now reach. */
model Approved {
	type: "approved";
	signatures: Signatures;
	@maxItems(16) macs: ApprovedMac[];

	/** The holder's approval key over `loopback-connect/macs/1`, the transcript, each Mac in turn. */
	signature: Signature;
}

/** The joiner kept it. */
model Kept {
	type: "kept";
}

/** Either side said no. */
model Refused {
	type: "refused";

	/**
	 * Why, where the other side can do something about it: `keys.unknown`, where its statement has keys of a
	 * kind this side doesn't know, and `device.not_registered`, where the joiner isn't registered in the
	 * window's account, or is leaving it. It isn't signed, so it only says what to show.
	 */
	because?: string;
}

/**
 * What two devices send each other through a window, at most 64 KB each and 4 from each side. The
 * service passes them on as they came and doesn't read them.
 */
union PairingMessage {
	commit: Commit,
	reveal: Reveal,
	proof: Proof,
	approved: Approved,
	kept: Kept,
	refused: Refused,
}

// --- errors ---------------------------------------------------------------------------------------

/** Every reason Connect refuses a request with. A reader takes one it doesn't know as a refusal. */
enum ProblemCode {
	/** A request the contract doesn't take. */
	requestInvalid: "request.invalid",

	/** A request whose body hadn't all arrived after 30 seconds. It wasn't acted on, and may be made again. */
	requestTimeout: "request.timeout",

	/** A path no route serves, or a store, window or device that isn't there. */
	notFound: "not_found",

	/** No sign-in, or one the deployment doesn't take. */
	authUnauthorized: "auth.unauthorized",

	/** A sign-in on the web, which lists devices and removes registered ones, and nothing else. */
	authNotAllowed: "auth.not_allowed",

	/**
	 * A Mac's call with no pass, or one that isn't for this Mac in this store. Nothing else of the call was
	 * looked at. The Mac's app reads the right one from `GET /devices`.
	 */
	passInvalid: "pass.invalid",

	/** A signature that is missing, badly formed or wrong. */
	signatureInvalid: "signature.invalid",

	/** Keys of a kind this server doesn't know, in a statement or in a Mac's call. A newer one may. */
	keysUnknown: "keys.unknown",

	/**
	 * A good signature, from a Mac that isn't one of the person's: it was removed, or never registered
	 * here. The Mac closes its door until a later call is taken.
	 */
	macUnknown: "mac.unknown",

	/** A signature made over 60 seconds from our time, which `now` gives. */
	signatureClock: "signature.clock",

	/** A signature already used. */
	signatureUsed: "signature.used",

	/** The id is registered with another name or other keys, or a key is another device's. */
	deviceExists: "device.exists",

	/** 10 Macs, or 10 other devices, are registered. */
	devicesFull: "devices.full",

	/** Too many that were removed still wait for a Mac to confirm it. Turning on that Mac helps, or removing it. */
	devicesLeaving: "devices.leaving",

	/** No such device of the person's. */
	deviceNotFound: "device.not_found",

	/** No such removal was answered, or its answer is no longer kept. */
	removalNotFound: "removal.not_found",

	/** Too many removals are waiting for Macs already. */
	removalsFull: "removals.full",

	/** That `ask` was of another removal. */
	removalAskUsed: "removal.ask_used",

	/** The window has closed, or has both its sides. */
	windowClosed: "window.closed",

	/** 10 windows are open. */
	windowsFull: "windows.full",

	/** A request to a WebSocket that isn't an upgrade. */
	liveUpgradeRequired: "live.upgrade_required",

	/** Another of the person's Macs is on our tunnels, and one may be. */
	tunnelOneMac: "tunnel.one_mac",

	/** This Mac has no tunnel of ours. */
	tunnelNotFound: "tunnel.not_found",

	/** This deployment has no tunnels of its own. The other two ways work. */
	tunnelUnavailable: "tunnel.unavailable",

	/**
	 * We turned our tunnels off for this account, and the ones it had are gone. It is no refusal of the
	 * Mac: everything else goes on, and the other two ways work.
	 */
	tunnelStopped: "tunnel.stopped",

	/** Too many of these. `retryAfterSeconds` says when to ask again. */
	rateLimited: "rate.limited",

	/** The account has been deleted. */
	accountDeleted: "account.deleted",

	/** It couldn't be done just now, and is safe to ask again after `retryAfterSeconds`. */
	retryLater: "retry_later",

	/** A setting the deployment lacks. */
	serverNotConfigured: "server.not_configured",

	/** It failed in Connect itself. */
	serverDefect: "server.defect",
}

/** Why a request was refused. */
model Problem {
	/** One of `ProblemCode`, or a later revision's. */
	code: string;

	/** What happened, in words. It names no person, device or address. */
	message: string;

	/** With `rate.limited` or `retry_later`. */
	@minValue(1) retryAfterSeconds?: int32;

	/** With `signature.clock`: our time, so the Mac can correct for its own. */
	now?: utcDateTime;
}

/**
 * What every refusal says in its headers too, for a client that is never given the body of a WebSocket
 * it was refused, as Apple's isn't.
 */
alias Refuses = {
	/** The body's `code`. */
	@header("Loopback-Connect-Refusal") refusal: string;
};

@error
model BadRequest {
	@statusCode statusCode: 400;
	...Refuses;
	@body body: Problem;
}

@error
model Unauthorized {
	@statusCode statusCode: 401;
	...Refuses;

	/** With `signature.clock`: the body's `now`. */
	@header("Loopback-Connect-Now") now?: string;
	@body body: Problem;
}

@error
model Forbidden {
	@statusCode statusCode: 403;
	...Refuses;
	@body body: Problem;
}

@error
model NotFound {
	@statusCode statusCode: 404;
	...Refuses;
	@body body: Problem;
}

@error
model RequestTimeout {
	@statusCode statusCode: 408;
	...Refuses;
	@body body: Problem;
}

@error
model Conflict {
	@statusCode statusCode: 409;
	...Refuses;
	@body body: Problem;
}

@error
model Gone {
	@statusCode statusCode: 410;
	...Refuses;
	@body body: Problem;
}

@error
model UpgradeRequired {
	@statusCode statusCode: 426;
	...Refuses;
	@body body: Problem;
}

@error
model TooManyRequests {
	@statusCode statusCode: 429;
	...Refuses;
	@header("Retry-After") retryAfter: int32;
	@body body: Problem;
}

@error
model Unavailable {
	@statusCode statusCode: 503;
	...Refuses;
	@header("Retry-After") retryAfter: int32;
	@body body: Problem;
}

/**
 * The deployment lacks something this call needs, as what it takes to check a signature. It is an answer
 * like any other of ours, and says nothing of the caller.
 */
@error
model NotConfigured {
	@statusCode statusCode: 500;
	...Refuses;
	@body body: Problem;
}

model SwitchingProtocols {
	@statusCode statusCode: 101;
}

model Done {
	@statusCode statusCode: 204;
}

model Taken {
	@statusCode statusCode: 202;
}

// --- operations -----------------------------------------------------------------------------------

/** By the person, with their Connect token. One from the web lists and removes, and nothing else. */
@useAuth(BearerAuth)
@tag("Person")
interface Person {
	/** The person's devices, open windows and removals. The web may ask too. */
	@route("/devices")
	@get
	devices(): Devices | Unauthorized | Forbidden | Gone | TooManyRequests | Unavailable;

	/**
	 * Registers a device. Only ever adds: an id already registered with anything different is refused,
	 * and the same device again gets the same answer. One sign-in registers 20 Macs a day at most.
	 */
	@route("/devices")
	@post
	register(
		@body registration: Registration,
	): Registered | BadRequest | Unauthorized | RequestTimeout | Forbidden | Conflict | Gone | TooManyRequests | NotConfigured | Unavailable;

	/**
	 * Removes a device, from every Mac or from one. Removing a Mac from every Mac forgets it here at once.
	 * The web may remove a registered device from every Mac, and nothing else.
	 */
	@route("/removals")
	@post
	remove(
		@body removal: RemovalRequest,
	): Removals | BadRequest | Unauthorized | RequestTimeout | Forbidden | NotFound | Conflict | Gone | TooManyRequests | Unavailable;

	/**
	 * What a Mac answered a finished removal with, names included. One that still waits has no answer, and
	 * neither has one that is unknown or no longer kept. The web may ask too.
	 */
	@route("/removals/{order}")
	@get
	removal(
		@path @pattern(idPattern) order: string,
	): RemovalAnswer | BadRequest | Unauthorized | Forbidden | NotFound | Gone | TooManyRequests | Unavailable;

	/** Opens a pairing window, for 5 minutes and one try. */
	@route("/windows")
	@post
	openWindow(
		@body window: WindowRequest,
	): WindowOpened | BadRequest | Unauthorized | RequestTimeout | Forbidden | NotFound | Conflict | Gone | TooManyRequests | Unavailable;

	/**
	 * A pairing window's WebSocket. With the seat you are its holder, and without it the first to come is
	 * the joiner and nobody else can be. Each message is passed to the other side as it came.
	 */
	@route("/windows/{window}/live")
	@get
	pair(
		@path @pattern(idPattern) window: string,
		@header("Loopback-Connect-Seat-Token") seat?: string,
	): SwitchingProtocols | BadRequest | Unauthorized | Forbidden | NotFound | Conflict | Gone | UpgradeRequired | TooManyRequests | Unavailable;
}

/** What a Mac shows beside its signature (`Pass`). */
model PassAuth is ApiKeyAuth<ApiKeyLocation.header, "Loopback-Connect-Pass-Token">;

/** By a Mac, with its pass, signed with its machine key. */
@route("/stores/{store}")
@useAuth([ApiKeyAuth<ApiKeyLocation.header, "Signature">, PassAuth])
@tag("Mac")
interface Mac {
	/** The Mac's one WebSocket. It sends `FromMac` and is sent `ToMac`, the last `seen` always first. */
	@route("/live")
	@get
	live(
		@path @pattern(storePattern) store: string,
	): SwitchingProtocols | BadRequest | Unauthorized | NotFound | Gone | UpgradeRequired | TooManyRequests | NotConfigured | Unavailable;

	/** Where the person's other Macs are, for agents' calls between them. */
	@route("/macs")
	@get
	macs(
		@path @pattern(storePattern) store: string,
	): OtherMacs | BadRequest | Unauthorized | NotFound | Gone | TooManyRequests | NotConfigured | Unavailable;

	/** Sets an address of the person's own. A tunnel of ours for this Mac is then removed. */
	@route("/address")
	@put
	setAddress(
		@path @pattern(storePattern) store: string,
		@body address: AddressRequest,
	): Done | BadRequest | Unauthorized | RequestTimeout | NotFound | Gone | TooManyRequests | NotConfigured | Unavailable;

	/** Starts making a tunnel of ours for this Mac. */
	@route("/tunnel")
	@post
	makeTunnel(
		@path @pattern(storePattern) store: string,
	): Taken | BadRequest | Unauthorized | Forbidden | NotFound | Conflict | Gone | TooManyRequests | NotConfigured | Unavailable;

	/** How the tunnel is coming along, and its address and key when it is ready. */
	@route("/tunnel")
	@get
	tunnel(
		@path @pattern(storePattern) store: string,
	): Tunnel | BadRequest | Unauthorized | Forbidden | NotFound | Conflict | Gone | TooManyRequests | NotConfigured | Unavailable;

	/**
	 * Replaces the tunnel's key. From then on no new connection reaches whoever held the old one. One that is
	 * open may go on: only the devices at its ends close it. The answer is always `ready` with the new key.
	 * Where there is no ready tunnel nothing was changed, and it is refused with `retry_later`.
	 */
	@route("/tunnel/replace")
	@post
	replaceTunnelKey(
		@path @pattern(storePattern) store: string,
	): Tunnel | BadRequest | Unauthorized | Forbidden | NotFound | Conflict | Gone | TooManyRequests | NotConfigured | Unavailable;

	/**
	 * Moves the Mac to a new address, after it removed a device. The new tunnel is made first, and the
	 * old one goes once the Mac's `state` names the new address.
	 */
	@route("/tunnel/move")
	@post
	moveTunnel(
		@path @pattern(storePattern) store: string,
	): Taken | BadRequest | Unauthorized | Forbidden | NotFound | Conflict | Gone | TooManyRequests | NotConfigured | Unavailable;

	/** Removes the tunnel. */
	@route("/tunnel")
	@delete
	removeTunnel(
		@path @pattern(storePattern) store: string,
	): Done | BadRequest | Unauthorized | NotFound | Gone | TooManyRequests | NotConfigured | Unavailable;

	/** Something on this Mac needs the person. Their phone is told which Mac by its id, and nothing more. */
	@route("/waiting")
	@post
	waiting(
		@path @pattern(storePattern) store: string,
		@body waiting: WaitingRequest,
	): Taken | BadRequest | Unauthorized | RequestTimeout | NotFound | Gone | TooManyRequests | NotConfigured | Unavailable;

	/** It no longer does. */
	@route("/waiting/{waiting}")
	@delete
	settled(
		@path @pattern(storePattern) store: string,
		@path @pattern(waitingPattern) waiting: string,
	): Done | BadRequest | Unauthorized | NotFound | Gone | TooManyRequests | NotConfigured | Unavailable;
}
