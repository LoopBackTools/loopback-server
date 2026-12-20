import { SqliteClient } from "@effect/sql-sqlite-do";
import { runInDurableObject } from "cloudflare:test";
import { Effect, Layer } from "effect";
import type { SqlClient } from "effect/sql";
import { beforeEach, describe, expect, it } from "vitest";
import type { ProblemCode } from "../../src/contract/index.ts";
import type { Refusal } from "../../src/domain/refusals.ts";
import { otherMacs } from "../../src/store/devices.ts";
import { openLive } from "../../src/store/live.ts";
import { admitMac } from "../../src/store/macs.ts";
import { Sockets, socketsOf } from "../../src/store/sockets.ts";
import { change } from "../../src/store/storage.ts";
import { OurTunnels, startTunnel } from "../../src/store/tunnels.ts";
import { needsPerson, PersonsPhone } from "../../src/store/waiting.ts";
import { machineOf } from "../devices/device.ts";
import { phone, resetPhone } from "./phone.ts";
import { newPerson } from "./service.ts";
import { resetCloud, tunnels } from "./tunnels.ts";

type Services = SqlClient.SqlClient | Sockets | OurTunnels | PersonsPhone;

beforeEach(() => {
	resetCloud();
	resetPhone();
});

/** What a Mac's call may begin, once the Mac was let in. */
const BEGINS = {
	"a tunnel": (mac) => startTunnel(mac),
	"a connection": (mac) =>
		Effect.asVoid(openLive(mac, { key: "", nonce: "n", created: Date.now() }, Date.now())),
	"being told of the other Macs": (mac) => Effect.asVoid(change(otherMacs(mac))),
	"something that needs the person": (mac) => needsPerson(mac, "7".padStart(32, "0")),
} satisfies Record<string, (mac: string) => Effect.Effect<void, Refusal<ProblemCode>, Services>>;

/**
 * A store lets a Mac's call in, and then does what it asks, in two changes. No call can be held between
 * them from outside, so here the store's own steps are taken one by one, over its real storage.
 */
describe("a Mac removed after its call was let in, and before what it asked was done", () => {
	it.each(Object.entries(BEGINS))("begins nothing: %s", async (_what, begins) => {
		const ada = newPerson();
		const mac = await ada.add("mac", "Study Mac");

		const inStore = async <A, E>(step: Effect.Effect<A, E, Services>) =>
			runInDurableObject(ada.stub(), async (_store, state) =>
				Effect.runPromise(
					step.pipe(
						Effect.provide(
							Layer.mergeAll(
								SqliteClient.layer({ storage: state.storage }),
								Layer.succeed(Sockets, socketsOf(state)),
								Layer.succeed(OurTunnels, { port: tunnels, changing: new Map() }),
								Layer.succeed(PersonsPhone, { port: phone }),
							),
						),
						Effect.match({ onFailure: (refused) => ({ refused }), onSuccess: () => "done" }),
					),
				),
			);

		const admitted = await inStore(
			admitMac({ key: machineOf(mac).id, nonce: "n", created: Date.now() }),
		);

		await ada.remove({ device: mac.id });
		const begun = await inStore<void, Refusal<ProblemCode>>(begins(mac.id));

		expect(admitted).toBe("done");
		expect(begun).toMatchObject({ refused: { code: "mac.unknown" } });

		const left = await runInDurableObject(ada.stub(), (_store, state) => ({
			tunnels: state.storage.sql.exec("SELECT 1 FROM tunnels WHERE wanted <> 'gone'").toArray(),
			waiting: state.storage.sql.exec("SELECT 1 FROM waiting").toArray(),
			open: state.getWebSockets().length,
		}));

		expect(left).toEqual({ tunnels: [], waiting: [], open: 0 });
	});
});
