import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, onTestFinished } from "vitest";
import { API_PATH } from "../../src/contract/index.ts";
import { newDevice } from "../devices/device.ts";
import { bearer, overNet } from "./over-net.ts";

/**
 * A call the test devices expect answered, refused instead: it fails where it was made, by its method,
 * path, status and code, and its body is never read as the answer the test expected.
 */

/** A service in front of which every call but the list of devices is refused 429. */
const refusing = async (): Promise<string> => {
	const server = createServer((request, response) => {
		if (request.method === "GET" && request.url === `${API_PATH}/devices`) {
			response.writeHead(200, { "Content-Type": "application/json" });
			response.end(
				JSON.stringify({ store: "a".repeat(64), devices: [], windows: [], removals: [] }),
			);

			return;
		}

		response.writeHead(429, {
			"Content-Type": "application/json",
			"Retry-After": "10",
			"Loopback-Connect-Refusal": "rate.limited",
		});
		response.end(JSON.stringify({ code: "rate.limited", message: "Too many requests." }));
	});

	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});

	onTestFinished(() => {
		server.close();
	});

	// SAFETY: a server that listens on a port of an address has both, as Node's own page says of `address()`.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Node types it for a pipe's name as well
	const { port } = server.address() as AddressInfo;

	return `http://127.0.0.1:${String(port)}`;
};

it("fails a removal that was refused at the removal, by its name", async () => {
	const { service } = await overNet(await refusing(), bearer("someone"));

	await expect(service.remove("a-device")).rejects.toThrow(
		"POST /removals was refused: 429 rate.limited",
	);
});

it("fails a window that was refused where it was asked for, and never reads the refusal as a window", async () => {
	const { service } = await overNet(await refusing(), bearer("someone"));

	await expect(service.openWindow(await newDevice("phone", "Phone"))).rejects.toThrow(
		"POST /windows was refused: 429 rate.limited",
	);
});
