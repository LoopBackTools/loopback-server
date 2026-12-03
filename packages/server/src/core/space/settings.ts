import type { PersonSettings, SettingsChange } from "@loopbacktools/contract";
import { Effect } from "effect";
import { AskStore } from "./store.ts";

/** The person's own settings (`PersonSettings`): each on unless they turned it off. */
export const settings = Effect.fn("Space.settings")(function* () {
	return yield* (yield* AskStore).settings;
});

/** Sets each of the person's settings `change` names, and answers them as they now are. */
export const changeSettings = Effect.fn("Space.changeSettings")(function* (change: SettingsChange) {
	const store = yield* AskStore;
	yield* store.changeSettings(change);

	return yield* store.settings;
});

/** Whether the person has Codex's permission prompts sent to Loopback: on unless they turned it off. */
export const codexApprovals = Effect.map(
	settings(),
	(person: PersonSettings) => person.codexApprovals,
);
