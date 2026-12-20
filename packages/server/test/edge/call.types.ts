// What a route or a tool can act through, held by the compiler: `pnpm typecheck` checks this file, and
// a directive below that nothing needs fails it as unused (TS2578). A call's core, its people, its
// feedback sink and its inbox's addresses each look whether the caller is still let in (`Looking`), and
// a deployment hands them out in a call alone, so a new route that went around the look, or a call made
// of the ports themselves, doesn't compile.
import { APP_INBOX, NO_PEOPLE } from "../../src/edge/index.ts";
import type { EdgeCall, FeedbackSink } from "../../src/edge/index.ts";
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

void [unlookedCore, unlookedPeople, unlookedFeedback, unlookedInbox, raw, link];
