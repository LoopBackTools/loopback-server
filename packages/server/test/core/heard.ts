// What the test Worker's deployment does with the host's words once its core took them, and with a
// person's removal beside the core's own.
import { Effect } from "effect";
import type { PauseWord, Removal } from "../../src/rpc/index.ts";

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

/** What a deployment does as a person is removed. */
type Removes = (person: string, removal: Removal | undefined) => Effect.Effect<void>;

/** What the deployment does then, by workspace: each test says it for the one it made. */
const removing = new Map<string, Removes>();

/** Has the deployment do `removes` as a person is removed from `space`. */
export const hearRemovals = (space: string, removes: Removes): void => {
	removing.set(space, removes);
};

/** What the deployment does as `person` is removed from `space`: nothing, unless a test says. */
export const removalHeard = (
	space: string,
	person: string,
	removal: Removal | undefined,
): Effect.Effect<void> => removing.get(space)?.(person, removal) ?? Effect.void;
