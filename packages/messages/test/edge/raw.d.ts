/**
 * A file imported as its text, which Vite serves for `?raw`: how a test reads a skill's SKILL.md as
 * it is written in `skills/`, in the Workers runtime, which has no file system.
 */
declare module "*?raw" {
	const text: string;
	export default text;
}
