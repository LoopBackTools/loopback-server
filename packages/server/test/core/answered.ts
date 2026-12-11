// What a core call answers, narrowed to its success for a test that needs it: a refusal throws,
// naming it, so a test meets it as a failure with its reason rather than as a missing property.
import type { AgentPaused, AgentUnauthorized, Found, IssuedUpload } from "../../src/rpc/index.ts";

/** An answer that succeeded (2xx), from one that may be a refusal. */
export const ok = <A extends { readonly status: number; readonly body?: unknown }>(
	answer: A,
): Extract<A, { readonly status: 200 | 201 | 204 }> => {
	if (answer.status >= 300) {
		throw new Error(`Refused ${answer.status}: ${JSON.stringify(answer.body)}`);
	}

	// SAFETY: a core call succeeds with 200, 201 or 204 and refuses with 400 or above, so an answer
	// below 300 is a success.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a check of the status against 200, 201 and 204 would refuse another 2xx, which this hands back today
	return answer as Extract<A, { readonly status: 200 | 201 | 204 }>;
};

/** An upload issued to an agent, from what `createUpload` answers. */
export const issuedUpload = (
	upload: IssuedUpload | AgentUnauthorized | AgentPaused,
): IssuedUpload => {
	if (upload.outcome !== "issued") {
		throw new Error(`Refused: ${JSON.stringify(upload)}`);
	}

	return upload;
};

/** What an agent's search found, from what `searchAsks` answers. */
export const found = (search: Found | AgentUnauthorized | AgentPaused): Found => {
	if (search.outcome !== "found") {
		throw new Error(`Refused: ${JSON.stringify(search)}`);
	}

	return search;
};
