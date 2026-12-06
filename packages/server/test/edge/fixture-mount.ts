import type { Admitted, McpPart, Mount } from "../../src/edge/index.ts";

/** A mount's part of the MCP server that adds nothing to it: no tools, no tasks and no cancels. */
export const NO_MCP: McpPart = {
	register: () => undefined,
	owns: () => false,
	store: {
		create: () => Promise.reject(new Error("The fixture mount makes no task.")),
		get: () => Promise.resolve(undefined),
		update: () => Promise.resolve(false),
		cancel: () => Promise.resolve(false),
	},
	cancel: () => Promise.resolve(),
};

/** What the fixture mount's paths answer by default: who it was served for, and the path asked. */
export interface Answered {
	readonly workspace: string;
	readonly actor: string;
	readonly path: string;
}

/** The fixture mount's default answer: the caller it was served for, and the path asked. */
const answered = async (request: Request, admitted: Admitted): Promise<Response> =>
	Response.json({
		workspace: admitted.access.workspace,
		actor: admitted.access.actor.id,
		path: new URL(request.url).pathname,
	} satisfies Answered);

/**
 * A mount for the edge's tests, `fixture`, on `/fixture/*`. It serves the callers `serves` says, every
 * one unless told, and answers each request to its paths as `answer` says, by default with the caller
 * it was served for and the path asked (`Answered`). Each caller the edge asks it about is kept in
 * `asked`, in order.
 */
export const fixture = (
	serves: (admitted: Admitted) => boolean = () => true,
	answer: (request: Request, admitted: Admitted) => Promise<Response> = answered,
) => {
	const asked: Array<Admitted> = [];

	const mount: Mount<Env> = {
		name: "fixture",
		paths: ["/fixture/*"],
		skills: {},
		serve: (admitted) => {
			asked.push(admitted);

			return serves(admitted)
				? { fetch: async (request) => answer(request, admitted), mcp: NO_MCP }
				: undefined;
		},
	};

	return { mount, asked };
};
