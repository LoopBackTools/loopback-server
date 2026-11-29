/**
 * The spec's vocabularies - every enum the surface reaches, and what each one contains.
 *
 * `as const` so each is a readonly tuple of literals - the type every consumer derives with
 * `(typeof X)[number]` keeps working unchanged.
 */
export declare const SPEC_VOCABULARIES: {
    readonly AskKind: readonly ["question", "review", "action", "update"];
    readonly AskStatus: readonly ["awaiting_human", "awaiting_agent", "closed"];
    readonly Feed: readonly ["own", "workspace"];
    readonly ProblemCode: readonly ["request.invalid", "request.not_acceptable", "not_found", "reload", "auth.unauthorized", "auth.reauthenticate", "reply.not_a_person", "ask.closed", "ask.open", "ask.agent_turn", "ask.changed", "ask.denied", "ask.paused", "asks.cursor_invalid", "reply.invalid", "reply.too_large", "snooze.invalid", "content.invalid", "audience.too_many_groups", "audience.unknown_group", "audience.too_many_people", "audience.unknown_person", "audience.hook_undecidable", "groups.not_allowed", "groups.too_many", "groups.workspace_full", "upload.not_found", "upload.length_required", "upload.too_large", "upload.expired", "upload.rejected", "upload.incomplete", "picture.too_large", "picture.type", "picture.unreadable", "picture.dimensions", "picture.unavailable", "picture.limit", "picture.changed", "plugin.version_unsupported", "events.upgrade_required", "events.feed_required", "core.retry_later", "server.not_configured", "server.defect"];
    readonly Revisions: readonly ["4"];
    readonly Role: readonly ["owner", "admin", "member"];
};
