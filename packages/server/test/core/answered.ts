// What a core call answers, narrowed to its success for a test that needs it: a refusal throws,
// naming it, so a test meets it as a failure with its reason rather than as a missing property.
import type { AgentUnauthorized, Found, IssuedUpload } from "../../src/rpc.ts";

/** An answer that succeeded (2xx), from one that may be a refusal. */
export const ok = <A extends { readonly status: number; readonly body?: unknown }>(
	answer: A,
): Extract<A, { readonly status: 200 | 201 | 204 }> => {
	if (answer.status >= 300) {
		throw new Error(`Refused ${answer.status}: ${JSON.stringify(answer.body)}`);
	}

	return answer as Extract<A, { readonly status: 200 | 201 | 204 }>;
};

/** An upload issued to an agent, from what `createUpload` answers. */
export const issuedUpload = (upload: IssuedUpload | AgentUnauthorized): IssuedUpload => {
	if (upload.outcome !== "issued") {
		throw new Error(`Refused ${upload.status}: ${upload.message}`);
	}

	return upload;
};

/** What an agent's search found, from what `searchAsks` answers. */
export const found = (search: Found | AgentUnauthorized): Found => {
	if (search.outcome !== "found") {
		throw new Error(`Refused ${search.status}: ${search.message}`);
	}

	return search;
};
