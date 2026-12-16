// What the test Worker's deployment does with the host's words on people, once its core took them.
import { Effect } from "effect";
import type { PauseWord } from "../../src/rpc/index.ts";

/** What a deployment does with the words of one `pause` call. */
type Hears = (said: ReadonlyArray<PauseWord>, revision: number) => Effect.Effect<void>;

/** What the deployment does with them, by workspace: each test says it for the one it made. */
const hearing = new Map<string, Hears>();

/** Has the deployment do `hears` with each of the words said on `space`'s people. */
export const hearPauses = (space: string, hears: Hears): void => {
	hearing.set(space, hears);
};

/** What the deployment does with words said on `space`'s people: nothing, unless a test says. */
export const pausesHeard = (
	space: string,
	said: ReadonlyArray<PauseWord>,
	revision: number,
): Effect.Effect<void> => hearing.get(space)?.(said, revision) ?? Effect.void;
