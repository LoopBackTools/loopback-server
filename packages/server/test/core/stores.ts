// The core's two kinds of store as the tests reach them: a person's, holding the asks their agents
// raise, and the workspace's, holding the asks from before them. Each call carries the envelope the
// core Worker would send.
import type { Me } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { Effect } from "effect";
import { PAGE_SIZE } from "../../src/core/domain/pages.ts";
import {
	type AskClient,
	type CallEnvelope,
	personClient,
	personName,
	spaceClient,
	type StoreName,
} from "../../src/core/space/rpc.ts";

/** A reader in no group, for a call that reads nothing of anyone's. */
const ANYONE: Me = { id: "anyone", groups: [] };

const envelope = (reader: Me, store: StoreName): CallEnvelope => ({
	revision: REVISION,
	reader,
	store,
});

/** The store of `person`'s asks in the workspace `space`. */
export const personStub = (space: string, person: string) =>
	exports.Person.getByName(personName(space, person));

/** The workspace's own store, holding the asks from before people had stores of their own. */
export const workspaceStub = (space: string) => exports.Space.getByName(space);

/** A person's store, called as the core Worker calls it: by default, as that person. */
export const personClientFor = (
	space: string,
	person: string,
	reader: Me = { id: person, groups: [] },
) => personClient(() => personStub(space, person), envelope(reader, { space, person }));

/** The workspace's store, called as the core Worker calls it. */
export const spaceClientFor = (space: string, reader: Me = ANYONE) =>
	spaceClient(() => workspaceStub(space), envelope(reader, { space }));

/**
 * A store's newest open asks and its most recently closed, a page of each, as an inbox's first
 * frame lists them.
 */
export const listedIn = (client: AskClient) =>
	Effect.map(
		Effect.all([client.page("open", null, PAGE_SIZE), client.page("recent", null, PAGE_SIZE)]),
		([open, recent]) => ({ open: open.items, recent: recent.items }),
	);

/**
 * A question kept in the workspace's store, as one asked before people had stores of their own:
 * written with SQL, with no audience and no one who raised it. Closed when `closedAt` is given.
 */
export const insertOldAsk = async (
	space: string,
	fields: {
		readonly question?: string;
		readonly createdAt?: string;
		readonly closedAt?: string;
	} = {},
): Promise<string> => {
	const id = crypto.randomUUID();
	const createdAt = fields.createdAt ?? new Date().toISOString();
	const closedAt = fields.closedAt ?? null;
	const prompt = { question: fields.question ?? "From before?", options: [], multiple: false };
	await runInDurableObject(workspaceStub(space), (_object, state) => {
		state.storage.sql.exec(
			`INSERT INTO asks (id, kind, key, status, prompt, created_at, updated_at, closed_at,
				revision, state, sort_at)
			 VALUES (?, 'question', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			id,
			crypto.randomUUID(),
			closedAt === null ? "awaiting_human" : "closed",
			JSON.stringify(prompt),
			createdAt,
			closedAt ?? createdAt,
			closedAt,
			REVISION,
			closedAt === null ? 0 : 1,
			Date.parse(closedAt ?? createdAt),
		);
	});
	return id;
};
