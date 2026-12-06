import { API } from "typescript/sync";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { storageMappingsIn } from "./storage.ts";

let parser: API;

beforeAll(() => {
	parser = new API({ cwd: import.meta.dirname });
});

afterAll(() => {
	parser.close();
});

describe("the stores' storage rule", () => {
	it("refuses Effect.orDie, and a SqlError caught by its tag, but not a comment naming either", () => {
		const source = [
			'import { Effect, Layer } from "effect";',
			"const a = statement.pipe(Effect.orDie);",
			'const b = statement.pipe(Effect.catchTag("SqlError", Effect.die));',
			'const c = Effect.catchTag(statement, "SqlError", Effect.die);',
			"const d = statement.pipe(Effect.catchTags({ SqlError: Effect.die }));",
			'// Effect.orDie, and catchTag("SqlError"), named in a comment.',
			'const e = statement.pipe(Effect.catchTag("ThreadNotFound", Effect.die));',
			"const f = layer.pipe(Layer.orDie);",
		].join("\n");

		expect(storageMappingsIn(parser, "src/core/store/fixture.ts", source)).toEqual([
			"src/core/store/fixture.ts:2 dies as it came",
			"src/core/store/fixture.ts:3 catches a SqlError by its tag",
			"src/core/store/fixture.ts:4 catches a SqlError by its tag",
			"src/core/store/fixture.ts:5 catches a SqlError by its tag",
		]);
	});
});
