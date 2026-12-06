import type { McpPart } from "@loopbacktools/server/edge";
import { Result, Schema } from "effect";
import { Page } from "../contract/schema.ts";
import {
	boardsText,
	claimedText,
	pageShown,
	pageText,
	postedText,
	releasedText,
	threadClaimedText,
	waitAnswer,
} from "../domain/text.ts";
import { attachEvents } from "./events.ts";
import { registerTools } from "./generated/mcp.gen.ts";
import type { ToolCall } from "./generated/mcp.gen.ts";
import type { ToolDeps } from "./generated/mcp-runtime.gen.ts";
import { operations, settle, UndeclaredRefusal } from "./handlers.ts";
import type { Served } from "./handlers.ts";
import { isWaitTask, taskStoreFor, WAIT_TASKS } from "./waiting.ts";
import type { TaskCaller } from "./waiting.ts";

/**
 * Messages' part of the edge's MCP server (`McpPart`), on its one /mcp, after the inbox's tools: the
 * contract's five tools, generated from the spec (`registerTools`), each answering in text an agent
 * reads (src/domain/text.ts), and no output schema, since every tool answers in text, and MCP Events
 * (./events.ts). Every tool is given the edge's layer for every tool, as the inbox's are: its schemas
 * converted once per isolate, and arguments its schema refuses refused as an agent reads a refusal. A
 * refusal of the core's is the tool's error, its text the agent refusal Loopback's edge writes for
 * every tool, `v`, `code`, `message`, `retryAfter` and the code's `next` (`refused`); a call that
 * failed is answered as the edge answers the inbox's (`MountRequest.failed`).
 *
 * `wait_for_messages` answers a client that declares the Tasks extension with a task at once, under
 * the edge's one Tasks extension, which the client checks with `tasks/get` until it completes, its
 * result then the answer a blocking call would have had (./waiting.ts); a client that doesn't is held
 * until something reaches the name, or the wait runs out, with progress every lap to a client that
 * asked for it, on the edge's wait (`MountRequest.wait`).
 *
 * A 2025-era client cancels a held wait on a request of its own, and stays: the edge names each of
 * its tool calls by its session and the call's JSON-RPC id, and passes a cancel in that session on to
 * the part (`McpPart.cancel`), which tells the core before the SDK answers it, so the wait stops
 * before it hands anything over, as the inbox's do.
 */

/** What a held wait tells a client that asked for progress, every lap. */
const PROGRESS = "Waiting for what reaches the name";

/** A tool's answer in text: what its 200 is to an agent. */
const text = (body: string) => ({ status: 200, contentType: "text/plain", body }) as const;

const decodePage = Schema.decodeUnknownSync(Page);

/**
 * A handler that answers a failure through its call's `failed`, as an agent reads it, rather than
 * letting it reach the SDK, which would answer its message, whatever it holds.
 */
const guarded =
	<Input, Answer>(handler: (call: TaskCaller, input: Input) => Promise<Answer>) =>
	async (call: TaskCaller, input: Input): Promise<Answer> => {
		try {
			return await handler(call, input);
		} catch (error) {
			return call.failed(error);
		}
	};

/**
 * The tools' handlers, the same for every server: each is the route's operation (src/edge/handlers.ts),
 * its 200 told in text, and its refusals as they are, the agent refusal's JSON in text, which the tool
 * answers as its error.
 */
const TOOLS = {
	claim: guarded(async (call, input: Parameters<typeof operations.claim>[1]) => {
		const answer = await operations.claim(call, input);

		if (answer.status !== 200) {
			return answer;
		}

		return text("token" in answer.body ? claimedText(answer.body) : threadClaimedText(answer.body));
	}),
	release: guarded(async (call, input: Parameters<typeof operations.release>[1]) => {
		const answer = await operations.release(call, input);

		return answer.status === 200 ? text(releasedText(answer.body, input.thread)) : answer;
	}),
	post_message: guarded(async (call, input: Parameters<typeof operations.post_message>[1]) => {
		const answer = await operations.post_message(call, input);

		return answer.status === 200 ? text(postedText(answer.body)) : answer;
	}),
	read_messages: guarded(async (call, input: Parameters<typeof operations.read_messages>[1]) => {
		const answer = await operations.read_messages(call, input);

		if (answer.status !== 200) {
			return answer;
		}

		if ("boards" in answer.body) {
			return text(boardsText(answer.body));
		}

		const page = decodePage(answer.body);

		return text(pageText(pageShown(page), page));
	}),
	wait_for_messages: guarded(
		async (call, input: Parameters<typeof operations.wait_for_messages>[1]) => {
			const answer = await operations.wait_for_messages(call, input);

			if (answer.status !== 200) {
				return answer;
			}

			const page = decodePage(answer.body);

			return text(waitAnswer(pageShown(page), page));
		},
	),
};

const handlers = () => TOOLS;

/**
 * Messages' part of the edge's MCP server, for one caller, `served` as the mount serves them: its
 * five tools and MCP Events, registered on each request's server; its wait tasks, by their ids
 * (`isWaitTask`), in a store that calls the core as the caller; and a 2025-era client's cancel of a
 * call, passed on to the core.
 */
export const partFor = (served: Served): McpPart => ({
	register: (server, tasks, request) => {
		attachEvents(server, { call: served, request });

		const deps: ToolDeps<TaskCaller, ToolCall> = {
			permits: () => true,
			// Each call's wait is the edge's, named for a 2025-era client's cancel to reach.
			context: (context) => ({
				...served,
				surface: "mcp",
				wait: () => request.wait(context, PROGRESS),
				tasks,
				failed: request.failed,
			}),
			// Every call has a context: the edge serves the part only to a caller its gate let in, so
			// this is never sent.
			noContext: () => ({
				content: [{ type: "text", text: "A bearer token is required." }],
				isError: true,
			}),
			tasks: WAIT_TASKS,
		};

		registerTools(server, handlers, deps);
	},
	owns: isWaitTask,
	store: (request) => taskStoreFor(served, request),
	/**
	 * Tells the core the caller cancelled the call the edge named `named`. The core refuses a cancel
	 * nothing: a refusal is a defect, as `UndeclaredRefusal`.
	 */
	cancel: async (named) => {
		const answer = await settle(served, (core) => core.cancelCall(served.caller, named));

		if (Result.isFailure(answer)) {
			throw new UndeclaredRefusal("notifications/cancelled", answer.failure._tag);
		}
	},
});
