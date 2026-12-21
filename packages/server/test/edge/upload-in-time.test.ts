// An upload whose bytes stop coming, through the edge and the core's binding, as a deployment serves
// it: held to the core's own time for a part, so the test takes that long.
import { describe, expect, it } from "vitest";
import { PART_WITHIN_MS } from "../../src/core/files.ts";
import { uploadPath } from "../../src/edge/index.ts";
import { issuedUpload } from "../core/answered.ts";
import { api, core, deploy, fetchEdge, ORIGIN, OWNER, ownerRef } from "./helpers.ts";

/** The size each upload declares, of which it sends one byte. */
const SIZE = 1_000_000;

describe("an upload whose bytes stop coming", () => {
	it(
		"is refused once its part's time is up, saying to send it again to a new URL, and stores nothing",
		async () => {
			const issued = issuedUpload(await core().createUpload(OWNER, "image/png"));
			const { readable, writable } = new FixedLengthStream(SIZE);
			const writer = writable.getWriter();
			void writer.write(new Uint8Array([0x89])).catch(() => undefined);
			const started = Date.now();

			const response = await fetchEdge(
				`${ORIGIN}${uploadPath({ workspace: "default", storeRef: ownerRef, token: issued.token })}`,
				{
					method: "PUT",
					body: readable,
					headers: { "Content-Type": "image/png", "Content-Length": String(SIZE) },
				},
				deploy({}),
			);

			expect(response.status).toBe(422);
			expect(await response.json()).toEqual({
				code: "upload.incomplete",
				message:
					"The file took too long to arrive: each 5 MB of it may take 60 seconds. Ask for a new upload URL, then send the file again.",
			});
			expect(Date.now() - started).toBeGreaterThanOrEqual(PART_WITHIN_MS - 1000);
			expect((await api(`/files/${issued.uploadId}?owner=owner`)).status).toBe(404);
			await writer.abort(new Error("The test is done.")).catch(() => undefined);
		},
		PART_WITHIN_MS + 30_000,
	);
});
