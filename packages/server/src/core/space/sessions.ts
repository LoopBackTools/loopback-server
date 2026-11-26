import { Clock, Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { stored } from "./storage.ts";

/**
 * How long a session's project is kept after it was last given: 30 days, longer than any session
 * runs. One older is dropped as the next project is given, by any session, so no alarm is needed.
 */
export const SESSION_PROJECT_KEPT_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The project each session's hook asks are named by, as the Loopback plugin's mod gives it
 * (`session_project`), kept by the agent's actor and the session, so one agent's never names
 * another's asks. Storage failing is a defect.
 */
export class SessionProjects extends Context.Service<
	SessionProjects,
	{
		/** The project last given for the session of the actor `actor`, if one is kept. */
		readonly of: (actor: string, session: string) => Effect.Effect<string | undefined>;
		/**
		 * Keeps `project` as the session's, in place of any given before, and drops every project, of
		 * any session, given more than `SESSION_PROJECT_KEPT_MS` before now.
		 */
		readonly name: (actor: string, session: string, project: string) => Effect.Effect<void>;
	}
>()("loopback/SessionProjects") {
	static readonly layer = Layer.effect(
		SessionProjects,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			return SessionProjects.of({
				of: (actor, session) =>
					sql<{ readonly project: string }>`
						SELECT project FROM session_projects WHERE actor = ${actor} AND session = ${session}
					`.pipe(
						Effect.map(([row]) => row?.project),
						stored,
					),
				name: (actor, session, project) =>
					Effect.gen(function* () {
						const at = yield* Clock.currentTimeMillis;

						yield* sql`
							INSERT INTO session_projects (actor, session, project, at)
							VALUES (${actor}, ${session}, ${project}, ${at})
							ON CONFLICT (actor, session) DO UPDATE SET project = excluded.project, at = excluded.at
						`;
						yield* sql`DELETE FROM session_projects WHERE at < ${at - SESSION_PROJECT_KEPT_MS}`;
					}).pipe(stored),
			});
		}),
	);
}
