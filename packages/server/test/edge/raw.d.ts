/**
 * A file imported as its text, which Vite serves for `?raw`: how a test reads a reviewed snapshot,
 * such as `instructions.r4.txt`, in the Workers runtime, which has no file system.
 */
declare module "*?raw" {
	const text: string;
	export default text;
}
