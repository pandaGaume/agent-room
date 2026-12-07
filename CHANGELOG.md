# Changelog

## [Unreleased]

### Added

- `envelope.trace`: `{ correlationId, traceId?, disclosure }`, set by the room from the broker's disclosure. It joins each message to the broker's `phase: "disclosure"` audit event (same `correlationId`). `Room.post(author, input, trace?)` takes it; the journal keeps it.

### Changed

- `brokerIdentity` reads the disclosed caller with `callerSubjectOf()` of `@cyanmycelium/mcp-broker-provider` 0.6.0. A caller meta without `disclosure` (a caller reference alone) or with empty `ids` (anonymous) gives no author, and the room refuses to write.
- An `IdentityResolver` may return `{ id, trace? }` (`RoomCaller`) as well as a subject id.
- Requires `@cyanmycelium/mcp-broker-provider` `^0.6.0`; tests run against `@cyanmycelium/mcp-broker` `^1.16.0`, which discloses the caller.

## [0.1.0]

### Added

- `Room`: an ordered, append-only conversation. Messages are an envelope (id, sequence, time, author and roles, set by the room; `to`, `replyTo`, `correlationId`, chosen by the author) and a body (`kind`, `text`, `data`, `refs`). Roles from the configuration, audience resolved at posting, idempotent retries by `clientMessageId`, read markers, waits that wake on what concerns a participant.
- Typed messages: seven built-in kinds (`task.assign`, `task.status`, `plan.proposal`, `review.request`, `review.result`, `decision.request`, `decision.result`), each with a schema the room checks; operators add their own.
- `JsonlJournal` (one JSON record per line, repaired after a crash cut the last line) and `MemoryJournal`.
- `createRoomServer`: the MCP surface, six tools (`room_post`, `room_read`, `room_wait`, `room_ack`, `room_members`, `room_kinds`) and the `room.message` event (MCP Events, poll and push).
- `brokerIdentity`: the author from the caller mcp-broker discloses in `_meta["io.cyanmycelium/caller"]`.
- `agent-room serve` and `agent-room wait`.
