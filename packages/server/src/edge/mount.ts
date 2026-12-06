import type { McpServer } from "@modelcontextprotocol/server";
import type { TasksExtension, TaskStore } from "./generated/mcp-runtime.gen.ts";
import type { Admitted, EdgeEnv } from "./ports.ts";
import { NotConfigured } from "./problems.ts";

/**
 * A unit a deployment serves behind the edge, which the edge names nowhere: paths of its own, which
 * the edge answers behind its gate, a part of the edge's MCP server, and skill files beside the
 * inbox's. A deployment hands each to `createEdge`, after its ports.
 */
export interface Mount<E extends EdgeEnv> {
	/** What the mount is called: its own among an edge's mounts, as `messages`. */
	readonly name: string;
	/**
	 * The paths it answers, as `run_worker_first` patterns: `/x/*`, every path under `/x/`, or any
	 * other, that path alone. None takes a path the edge's own routes, or another mount's, take.
	 */
	readonly paths: ReadonlyArray<string>;
	/** Its skill files, each one's text by its path. */
	readonly skills: Readonly<Record<string, string>>;
	/**
	 * What it serves a caller the gate let in, in the environment the Worker was handed, or
	 * `undefined` for a caller it serves nothing.
	 */
	serve(admitted: Admitted, env: E, ctx: ExecutionContext): MountServed | undefined;
}

/** What a mount serves one caller: its paths, and its part of the MCP server. */
export interface MountServed {
	/** Answers the caller's request to one of the mount's paths. */
	fetch(request: Request): Promise<Response>;
	readonly mcp: McpPart;
}

/**
 * A mount's part of the edge's MCP server, for one caller: the tools it registers, the tasks it
 * owns, by their ids, the store that holds them, and a 2025-era client's cancel of a call, by the
 * call's name.
 */
export interface McpPart {
	register(server: McpServer, tasks: MountTasks): void;
	owns(taskId: string): boolean;
	readonly store: TaskStore;
	cancel(callName: string): Promise<void>;
}

/** The MCP server's one Tasks extension, as a mount's part makes a task through it. */
export type MountTasks = Pick<TasksExtension, "create">;

/**
 * The paths an edge serves, its own routes' and its mounts', as the platform reads `run_worker_first`
 * patterns: for its app, and for a deployment's router.
 */
export interface EdgePaths {
	/** Each as a `run_worker_first` pattern: the edge's own, then each mount's, in its order. */
	readonly workerFirst: ReadonlyArray<string>;
	/** Whether one of `workerFirst` takes a path. */
	readonly isEdgePath: (pathname: string) => boolean;
	/** The name of the mount whose paths take a path, when one's do. */
	readonly mountAt: (pathname: string) => string | undefined;
}

/**
 * Whether a `run_worker_first` pattern takes a path, as the platform reads the two forms the edge
 * serves: `/x/*`, everything under `/x/`, and any other, that path alone.
 */
const takes = (pattern: string, pathname: string): boolean =>
	pattern.endsWith("/*") ? pathname.startsWith(pattern.slice(0, -1)) : pathname === pattern;

/** Whether a pattern is in one of the two forms: a path from the root, with no `*` but a last `/*`. */
const readable = (pattern: string): boolean =>
	pattern.startsWith("/") && !pattern.replace(/\/\*$/, "").includes("*");

/** The shortest path a pattern takes: itself, or, for `/x/*`, `/x/`. */
const shortest = (pattern: string): string => pattern.replace(/\*$/, "");

/**
 * Whether some path is taken by both patterns. One that takes the other's shortest path takes a path
 * of the other's; and when neither does, no path is both's: two single paths differ, a single path
 * not under `/x/` is no path under it, and of two trees neither is under the other.
 */
const overlap = (a: string, b: string): boolean => takes(a, shortest(b)) || takes(b, shortest(a));

/** A path an edge serves, and who serves it: the edge's own routes, or a mount, by its name. */
interface Taken {
	readonly pattern: string;
	readonly mount: string | undefined;
}

/** Who serves a path, as a refusal names them. */
const servedBy = ({ pattern, mount }: Taken) =>
	mount === undefined ? `the edge's own ${pattern}` : `the mount "${mount}"'s ${pattern}`;

/**
 * The paths an edge serves, `own` its own routes', and then each of its mounts', checked as the edge
 * is made: a deployment's mounts are its code, so a mistake in them stops every request until it is
 * fixed. A mount named as another is, a path in neither of the two forms, and a path some other
 * pattern takes too, the mount's own others among them, are refused, `NotConfigured`, naming the
 * mount and the paths.
 */
export const edgePaths = <E extends EdgeEnv>(
	own: ReadonlyArray<string>,
	mounts: ReadonlyArray<Mount<E>>,
): EdgePaths => {
	const taken: Array<Taken> = own.map((pattern) => ({ pattern, mount: undefined }));
	const names = new Set<string>();

	for (const { name, paths } of mounts) {
		if (names.has(name)) {
			throw new NotConfigured(`Two mounts are named "${name}": each mount's name is its own.`);
		}

		names.add(name);

		for (const pattern of paths) {
			if (!readable(pattern)) {
				throw new NotConfigured(
					`The mount "${name}" serves ${pattern}, which is no run_worker_first pattern the edge reads: "/x/*" for every path under /x/, or one path from the root.`,
				);
			}

			const other = taken.find((each) => overlap(each.pattern, pattern));

			if (other !== undefined) {
				throw new NotConfigured(
					`The mount "${name}" serves ${pattern}, a path ${servedBy(other)} takes too: each path is served by one.`,
				);
			}

			taken.push({ pattern, mount: name });
		}
	}

	// Frozen, the paths the app routes by and the patterns a deployment's router reads are the same
	// for the isolate's life: no cast of `workerFirst` to a mutable array changes one without the other.
	const served = Object.freeze(taken);
	const workerFirst = Object.freeze(served.map(({ pattern }) => pattern));

	return {
		workerFirst,
		isEdgePath: (pathname) => workerFirst.some((pattern) => takes(pattern, pathname)),
		mountAt: (pathname) => served.find(({ pattern }) => takes(pattern, pathname))?.mount,
	};
};
