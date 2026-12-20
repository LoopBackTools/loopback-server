/** The store's own steps, taken one by one over its real storage, where no call can be held between them. */
import { SqliteClient } from "@effect/sql-sqlite-do";
import { runInDurableObject } from "cloudflare:test";
import { Effect, Layer } from "effect";
import type { SqlClient } from "effect/sql";
import { UnderWay } from "../../src/store/outside.ts";
import { Sockets, socketsOf } from "../../src/store/sockets.ts";
import { OurTunnels } from "../../src/store/tunnels.ts";
import { PersonsPhone } from "../../src/store/waiting.ts";
import { phone } from "./phone.ts";
import type { Person } from "./service.ts";
import { tunnels } from "./tunnels.ts";

export type Services = SqlClient.SqlClient | Sockets | OurTunnels | PersonsPhone | UnderWay;

/** One step of the store's. */
export type Step = Effect.Effect<unknown, unknown, Services>;

/** What a test does inside a store: takes a step, whatever it answers, and reads every row there is. */
export interface Inside {
	/** Takes the step to its end, refused or not, and all that it started. One that dies fails the test. */
	readonly take: (step: Step) => Promise<void>;

	/** The rows of each table that has any. */
	readonly rows: () => Record<string, ReadonlyArray<object>>;
}

/** Runs `act` inside a person's store. */
export const inside = async <A>(
	{ stub }: Pick<Person, "stub">,
	act: (store: Inside) => Promise<A>,
): Promise<A> =>
	runInDurableObject(stub(), async (_store, state) => {
		const services = Layer.mergeAll(
			SqliteClient.layer({ storage: state.storage }),
			Layer.succeed(Sockets, socketsOf(state)),
			Layer.succeed(OurTunnels, { port: tunnels, changing: new Map() }),
			Layer.succeed(PersonsPhone, { port: phone }),
		);

		const names = new Set<string>();

		return act({
			take: async (step) => {
				const started = new Array<Promise<void>>();

				const underWay = Layer.succeed(UnderWay, {
					names,
					start: (work) => {
						started.push(Effect.runPromise(work));
					},
				});

				await Effect.runPromise(
					step.pipe(Effect.provide(Layer.merge(services, underWay)), Effect.ignore),
				);
				await Promise.all(started);
			},
			rows: () =>
				Object.fromEntries(
					state.storage.sql
						.exec<{ name: string }>(
							String.raw`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\_%' ESCAPE '\' AND name <> 'effect_sql_migrations'`,
						)
						.toArray()
						.map(
							({ name }) =>
								[name, state.storage.sql.exec(`SELECT * FROM "${name}"`).toArray()] as const,
						)
						.filter(([, rows]) => rows.length > 0),
				),
		});
	});
