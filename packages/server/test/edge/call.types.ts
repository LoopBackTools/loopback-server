// What a route or a tool can act through, held by the compiler: `pnpm typecheck` checks this file, and
// a directive below that nothing needs fails it as unused (TS2578). A call's core, its people, its
// feedback sink and its inbox's addresses each look whether the caller is still let in (`Looking`), and
// a deployment hands them out in a call alone, so a new route that went around the look, or a call made
// of the ports themselves, doesn't compile. A mount's core looks too, and its caller's call is all a
// mount is handed: one more thing in it, or beside it, is named here, or this doesn't compile.
import { APP_INBOX, NO_PEOPLE } from "../../src/edge/index.ts";
import type { EdgeCall, FeedbackSink, Mount, MountCall } from "../../src/edge/index.ts";
import type { Deployment } from "../../src/edge/deployment.ts";
import type { CoreCalls } from "../../src/rpc/types.ts";

declare const call: EdgeCall;
declare const core: CoreCalls;
declare const sink: FeedbackSink;

// @ts-expect-error A call's core looks.
const unlookedCore: EdgeCall = { ...call, core: async () => core };

// @ts-expect-error So do its people.
const unlookedPeople: EdgeCall = { ...call, people: NO_PEOPLE };

// @ts-expect-error So does its feedback sink.
const unlookedFeedback: EdgeCall = { ...call, feedback: sink };

// @ts-expect-error So do its inbox's addresses.
const unlookedInbox: EdgeCall = { ...call, inbox: APP_INBOX };

/** The ports a call acts through, none of which a deployment has outside one. */
type Acting = "cores" | "people" | "feedback" | "meter";

// @ts-expect-error A deployment has none of them.
const raw: keyof Deployment = "cores" satisfies Acting;

// @ts-expect-error The inbox a deployment does have says where it is, and links to nothing in it.
const link: keyof Deployment["inbox"] = "url";

declare const mounted: MountCall<CoreCalls>;
declare const handed: Parameters<Mount<Env, CoreCalls>["serve"]>;

// @ts-expect-error So does a mount's core.
const unlookedMount: MountCall<CoreCalls> = { ...mounted, core: async () => core };

// @ts-expect-error And so do its people.
const unlookedMountPeople: MountCall<CoreCalls> = { ...mounted, people: NO_PEOPLE };

// @ts-expect-error Each way through one is a method of it, which looks: a thing it held wouldn't.
declare const holding: MountCall<{ readonly files: R2Bucket }>;

/** A mount is handed one thing, */
const alone: 1 = handed.length;

/** and all there is in it: who is calling, what their request may do, and their core, which looks. */
const everything = {
	admitted: true,
	budgets: true,
	core: true,
	people: true,
	requestId: true,
	waitUntil: true,
} satisfies { readonly [Member in keyof (typeof handed)[0]]: true };

void [unlookedCore, unlookedPeople, unlookedFeedback, unlookedInbox, raw, link];

void [unlookedMount, unlookedMountPeople, holding, alone, everything];
