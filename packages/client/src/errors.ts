import { Schema } from "effect";

/**
 * A request Loopback refused, or one that never reached it (`status` 0). `retryAfter` is how long,
 * in milliseconds, the response's `Retry-After` asked the caller to wait before trying again, as
 * delta-seconds or an HTTP-date (0 for a date already past), and at most a minute. It is absent
 * when the response sent none or one that doesn't parse, and on an error that never reached
 * Loopback.
 */
export class ApiError extends Schema.TaggedError<ApiError>()("ApiError", {
	status: Schema.Number,
	code: Schema.String,
	message: Schema.String,
	retryAfter: Schema.optionalKey(Schema.Number),
}) {}
