/**
 * A file imported as its text, which Vite serves for `?raw`: how a test reads a reviewed snapshot,
 * such as `instructions.r6.txt`, in the Workers runtime, which has no file system.
 */
declare module "*?raw" {
	const text: string;
	export default text;
}

/**
 * Vite's glob import, as a test in the Workers runtime reads files it has no file system for: every
 * file a pattern matches, by its path from the test, as its text.
 */
interface ImportMeta {
	glob(
		pattern: string,
		options: { readonly query: "?raw"; readonly import: "default"; readonly eager: true },
	): Readonly<Record<string, string>>;
}
