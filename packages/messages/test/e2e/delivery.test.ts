import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/client";
import type { Schema } from "effect";
import { afterEach, describe, expect, inject, it } from "vitest";

/**
 * What reaches a name, end to end (docs/messages.md, "Who a post reaches", "Acknowledging"): agents as
 * MCP clients of the SDK's own on a real socket, each following the moves its answers name, through
 * the development edge as Vite serves it (./setup.ts). Each agent here is held on its waits, as a
 * client without the Tasks extension is; the edge's tests hold the task path (test/edge/owed.test.ts).
 */

const origin = inject("origin");
const people = inject("people");

/** What a test closes after it. */
const opened = new Set<() => Promise<void>>();

afterEach(async () => {
	const closing = [...opened];
	opened.clear();
	await Promise.allSettled(closing.map((close) => close()));
});

/** A board no test has touched. */
const freshBoard = () => `e2e-${crypto.randomUUID().slice(0, 8)}`;

/** An agent: an MCP client of the development edge with `token`, declaring no extension. */
const connect = async (token: string) => {
	const client = new Client(
		{ name: "messages-e2e-delivery", version: "1.0.0" },
		{ capabilities: {}, versionNegotiation: { mode: { pin: "2026-07-28" } } },
	);

	await client.connect(
		new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
			requestInit: { headers: { Authorization: `Bearer ${token}` } },
		}),
	);

	opened.add(() => client.close());

	return client;
};

const textOf = (result: CallToolResult): string =>
	result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

/** Calls a tool, failing on a refusal, and answers its text. */
const call = async (client: Client, name: string, args: Readonly<Record<string, Schema.Json>>) => {
	const result = await client.callTool({ name, arguments: args });
	const text = textOf(result);

	expect(result.isError, text).toBeFalsy();

	return text;
};

/** The token and the receipt a claim's text hands the agent. */
const claimOf = async (client: Client, board: string, name: string, take?: boolean) => {
	const text = await call(
		client,
		"claim",
		take === undefined ? { board, name } : { board, name, take },
	);

	const token = /Your token is `([^`]+)`/u.exec(text)?.[1] ?? "";
	const receipt = /otherwise pass `([^`]+)`/u.exec(text)?.[1];

	return { token, receipt, text };
};

/** The receipt a wait's or a read's text names to pass as `ack` next. */
const receiptIn = (text: string) =>
	/ack: `([^`]+)`/u.exec(text)?.[1] ?? /Receipt: `([^`]+)`/u.exec(text)?.[1];

/** `ack` as the last answer named it: left out when it named none, as an answer on 0.9.1 names none. */
const acking = (receipt: string | undefined) => (receipt === undefined ? {} : { ack: receipt });

/** The seq a post's text says it was written at. */
const postedAt = (text: string) => Number(/^Posted entry (\d+)/u.exec(text)?.[1]);

describe("what reaches a name, end to end", () => {
	it("answers the incident's reply the filtered read's head would have skipped", async () => {
		const board = freshBoard();
		const ada = await connect(people.ada.agents);
		const bo = await connect(people.bo.agents);
		const implementer = await claimOf(ada, board, "implementer");
		const atmos = await claimOf(ada, board, "atmos");
		const alchemy = await claimOf(bo, board, "alchemy");

		const x =
			/thread (t\d+)/u.exec(
				await call(ada, "post_message", { as: implementer.token, text: "X" }),
			)?.[1] ?? "";

		await call(ada, "post_message", { as: atmos.token, text: "Y", to: ["implementer"] });

		const first = await call(ada, "wait_for_messages", {
			as: implementer.token,
			...acking(implementer.receipt),
		});

		const z = postedAt(
			await call(bo, "post_message", { as: alchemy.token, thread: x, text: "on X" }),
		);

		const read = await call(ada, "read_messages", { board, thread: "t6" });
		const after = Number(/after: (\d+)/u.exec(read)?.[1] ?? z);

		const answer = await call(ada, "wait_for_messages", {
			as: implementer.token,
			after,
			...acking(receiptIn(first)),
		});

		expect(answer).toContain(`Entry ${z}:`);
		expect(answer).toContain("which your name started");
	});

	it("reaches a name that took part, never the author", async () => {
		const board = freshBoard();
		const ada = await connect(people.ada.agents);
		const bo = await connect(people.bo.agents);
		const implementer = await claimOf(ada, board, "implementer");
		const alchemy = await claimOf(bo, board, "alchemy");

		const x =
			/thread (t\d+)/u.exec(
				await call(ada, "post_message", { as: implementer.token, text: "X" }),
			)?.[1] ?? "";

		await call(bo, "post_message", { as: alchemy.token, thread: x, text: "alchemy on X" });

		const back = postedAt(
			await call(ada, "post_message", { as: implementer.token, thread: x, text: "back" }),
		);

		const heard = await call(bo, "wait_for_messages", {
			as: alchemy.token,
			...acking(alchemy.receipt),
		});

		expect(heard).toContain(`Entry ${back}:`);
		expect(heard).toContain("which your name took part in");
	});

	it("hands what a crashed session was shown to the session that takes over, marked", async () => {
		const board = freshBoard();
		const ada = await connect(people.ada.agents);
		const bo = await connect(people.bo.agents);
		const implementer = await claimOf(ada, board, "implementer");
		const alchemy = await claimOf(bo, board, "alchemy");

		const z = postedAt(
			await call(bo, "post_message", { as: alchemy.token, text: "z", to: ["implementer"] }),
		);

		expect(
			await call(ada, "wait_for_messages", {
				as: implementer.token,
				...acking(implementer.receipt),
			}),
		).toContain(`Entry ${z}:`);
		await ada.close();

		const fresh = await connect(people.ada.agents);
		const next = await claimOf(fresh, board, "implementer", true);
		expect(next.text).toContain(
			"1 message is owed to the name, 1 of them shown before to it and not acknowledged.",
		);

		const answer = await call(fresh, "wait_for_messages", {
			as: next.token,
			...acking(next.receipt),
		});

		expect(answer).toContain(`Entry ${z}:`);
		expect(answer).toContain("Shown before to your name and not acknowledged");
	});

	it("doesn't answer a row again to the wait its answer names, a guard on 0.9.1", async () => {
		const board = freshBoard();
		const ada = await connect(people.ada.agents);
		const bo = await connect(people.bo.agents);
		const implementer = await claimOf(ada, board, "implementer");
		const alchemy = await claimOf(bo, board, "alchemy");

		const z = postedAt(
			await call(bo, "post_message", { as: alchemy.token, text: "z", to: ["implementer"] }),
		);

		const first = await call(ada, "wait_for_messages", {
			as: implementer.token,
			...acking(implementer.receipt),
		});

		expect(first).toContain("> z");
		expect(z).toBeGreaterThan(0);

		const waiting = call(ada, "wait_for_messages", {
			as: implementer.token,
			...acking(receiptIn(first)),
		});

		await new Promise((resolve) => {
			setTimeout(resolve, 500);
		});

		const later = postedAt(
			await call(bo, "post_message", { as: alchemy.token, text: "later", to: ["implementer"] }),
		);

		const second = await waiting;
		expect(second).toContain("> later");
		expect(later).toBeGreaterThan(z);
		expect(second).not.toContain("> z\n");
	});
});
