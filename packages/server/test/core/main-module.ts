// A Workers test's calls into its Worker reach that Worker's main module once per runtime, not once
// per call. The pool wraps each Durable Object class and entrypoint of the Worker, and every call
// through a wrapper imports the main module again through vitest's module runner, which answers it
// from no cache of its own: it asks the vitest process to resolve the module, then whether it
// changed. Every runtime of a project queues those two round trips on that one process, and when a
// project's runtimes all start their tests at once, beside 24 busy processes, a call waited 50 ms
// for them and a test of 90 calls took 4 s of its 5. A runtime runs one test file, and the main
// module doesn't change under it, so the first import's answer is every later one's. Imported by the
// Workers projects' setup files, before any test file.

/** What vitest's module runner takes besides the module's id: whether to invalidate it first. */
interface ImportOptions {
	readonly invalidate?: boolean;
}

/** How the pool imports the main module: through vitest's module runner, which answers its exports. */
type Import = (specifier: string, options?: ImportOptions) => Promise<object>;

declare global {
	/** Where vitest keeps its module runner in a runtime: on its mocker, a global of its own. */
	var __vitest_mocker__: { readonly moduleRunner?: { import: Import } } | undefined;
}

const runner = globalThis.__vitest_mocker__?.moduleRunner;

if (runner === undefined) {
	throw new Error(
		"vitest's module runner isn't at globalThis.__vitest_mocker__.moduleRunner, where main-module.ts holds the Worker's import: find how the pool imports it now.",
	);
}

const importAgain: Import = runner.import.bind(runner);
const held = new Map<string, Promise<object>>();

/** How many imports this runtime answered from its own hold, and how many it asked vitest for. */
export const mainImports = { held: 0, asked: 0 };

runner.import = (specifier, options) => {
	// An import that asks for more than the module, as one that invalidates it, goes to vitest.
	if (options !== undefined) {
		return importAgain(specifier, options);
	}

	const holding = held.get(specifier);

	if (holding !== undefined) {
		mainImports.held += 1;

		return holding;
	}

	mainImports.asked += 1;
	const importing = importAgain(specifier);
	held.set(specifier, importing);
	// One that fails is asked for again next time, as the runner would.
	importing.catch(() => held.delete(specifier));

	return importing;
};
