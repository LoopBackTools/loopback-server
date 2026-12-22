import { describe, expect, inject, it } from "vitest";

const origin = inject("origin");
const { ada, bo, di } = inject("people");

const ask = async (path: string, token?: string, init: RequestInit = {}) =>
	fetch(`${origin}${path}`, {
		...init,
		headers: {
			"Content-Type": "application/json",
			...(token !== undefined && { Authorization: `Bearer ${token}` }),
		},
	});

const answer = async (response: Response) => ({
	status: response.status,
	body: await response.json(),
});

describe("self-hosted Loopback with Connect in it", () => {
	it("answers the inbox's calls as it did, and Connect's beside them", async () => {
		const asks = await ask("/api/v1/snapshot", di.inbox);
		const devices = await ask("/connect/v1/devices", di.inbox);

		expect(asks.status).toBe(200);
		expect(devices.status).toBe(200);
		expect(await devices.json()).toMatchObject({ devices: [], windows: [], removals: [] });
	});

	it("refuses an agents' token as it does nobody's, on every call a person makes", async () => {
		for (const [method, path, body] of [
			["GET", "/devices"],
			["GET", `/removals/${"0".repeat(32)}`],
			["POST", "/devices", {}],
			["POST", "/windows", { holder: "a".repeat(32) }],
			["POST", "/removals", {}],
		] as const) {
			for (const token of [ada.agents, "x".repeat(40), undefined]) {
				// oxlint-disable-next-line no-await-in-loop -- one after another
				const response = await ask(`/connect/v1${path}`, token, {
					method,
					...(body !== undefined && { body: JSON.stringify(body) }),
				});

				// oxlint-disable-next-line no-await-in-loop -- as above
				expect(await answer(response)).toMatchObject({
					status: 401,
					body: { code: "auth.unauthorized" },
				});
			}
		}
	});

	it("keeps each person's devices apart", async () => {
		const [first, second] = await Promise.all(
			[ada, bo].map(async ({ inbox }) => answer(await ask("/connect/v1/devices", inbox))),
		);

		expect(first?.body).toMatchObject({ store: expect.stringMatching(/^[0-9a-f]{64}$/) });
		expect(first?.body).not.toEqual(second?.body);
	});
});
