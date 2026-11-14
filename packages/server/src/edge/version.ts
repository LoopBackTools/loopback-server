import packageJson from "../../package.json" with { type: "json" };

/** This release of the server: what the OpenAPI document and the MCP server report. */
export const VERSION: string = packageJson.version;
