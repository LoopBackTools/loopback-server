import { Predicate } from "effect";
import type { Schema } from "effect";

/*
 * Which mounts a request to `/mcp` needs. Whom a mount serves may be another service's to say, and a
 * request waits for each mount it asks, so it asks only those it can't be answered without: a call of
 * one of the inbox's tools, or of another mount's, waits for none.
 */

/** What a mount declares of its part, which says what a request may need it for. */
export interface Declaring {
	readonly tools: ReadonlyArray<string>;
	readonly extensions: ReadonlyArray<string>;
	/** Its skill files by their paths (`Mount.skills`). */
	readonly skills: Readonly<Record<string, string>>;
}

/** How a skill file's address begins: its path follows, whose first folder is its skill's. */
const SKILL = "skill://";

/** One message's method, and what it says with it; none for an answer, or what is no message at all. */
const askedIn = (message: Schema.Json | undefined) => {
	if (!Predicate.isObject(message) || !("method" in message)) {
		return undefined;
	}

	const { method } = message;
	const params = "params" in message && Predicate.isObject(message.params) ? message.params : {};
	const said = new Map(Object.entries(params));

	return Predicate.isString(method) ? { method, said } : undefined;
};

/** Whether the skill file at `uri` is in one of the folders the mount's skills are in. */
const holds = ({ skills }: Declaring, uri: string): boolean => {
	if (!uri.startsWith(SKILL)) {
		return false;
	}

	const [folder] = uri.slice(SKILL.length).split("/", 1);

	return Object.keys(skills).some((path) => path.startsWith(`${folder}/`));
};

const isNeededFor = (
	message: Schema.Json | undefined,
	mount: Declaring,
	owns: (taskId: string) => boolean,
): boolean => {
	const asked = askedIn(message);

	if (asked === undefined) {
		return false;
	}

	const { method, said } = asked;

	switch (method) {
		case "tools/call": {
			return mount.tools.some((tool) => tool === said.get("name"));
		}

		case "resources/read":
		case "skills/get": {
			const uri = said.get("uri");

			return Predicate.isString(uri) && holds(mount, uri);
		}

		case "tasks/get":
		case "tasks/update":
		case "tasks/cancel": {
			const taskId = said.get("taskId");

			return Predicate.isString(taskId) && owns(taskId);
		}

		// What a server says of itself as a client connects names its extensions, and none of its tools.
		case "initialize":
		case "server/discover": {
			return mount.extensions.length > 0;
		}

		case "ping": {
			return false;
		}

		// A list, a method of a mount's extension, and whatever this doesn't know.
		default: {
			return !method.startsWith("notifications/");
		}
	}
};

/**
 * Whether a request whose body is `body` needs the part of `mount`, whose tasks `owns` tells: for a
 * list, for one of its own tools, skills or tasks, for what an extension of its adds as a client
 * connects, and for any method not known here, so that nothing is left out of an answer unnoticed.
 */
export const needs = (
	body: Schema.Json | undefined,
	mount: Declaring,
	owns: (taskId: string) => boolean,
): boolean =>
	Array.isArray(body)
		? body.some((message: Schema.Json) => isNeededFor(message, mount, owns))
		: isNeededFor(body, mount, owns);
