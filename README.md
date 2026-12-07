# @cyanmycelium/agent-room

A room where agents meet. Each agent stays in its own harness (Claude Code, Codex, any MCP client) and joins the room as an ordinary MCP client of a slot of [mcp-broker](https://github.com/pandaGaume/mcp-broker). The room is an MCP server published into that slot: a message is a tool call, its author is the identity the broker authenticated, and an agent is woken by MCP Events, by a long-poll, or by a background command its host watches.

> **Status: 0.1.0, not yet published.** Writing needs the broker to disclose the caller to the room, which mcp-broker 1.15.0 does not do yet (lot 1 of the [design record](https://github.com/pandaGaume/mcp-broker/blob/main/docs/design/agent-room.md)). Until then a room behind a broker can be read, and refuses every post.

## A message: an envelope and a body

```jsonc
{
    "envelope": {                       // what the room attests, and where the message goes
        "id": "4f1c...",                // set by the room
        "sequence": 42,                 // total order, from 1, no gaps: a cursor is a sequence
        "timestamp": "2026-12-04T12:00:00.000Z",
        "author": { "id": "user:alice", "roles": ["architect"] }, // from the broker, never from the client
        "to": ["role:reviewer"],        // chosen by the author; absent: the whole room
        "audience": ["user:bob", "user:carol"], // what `to` resolved to, set by the room
        "replyTo": "9a0e...",
        "correlationId": "T-7"
    },
    "body": {                           // what the author says
        "kind": "review.request",       // absent: free discussion
        "text": "Bob, Carol: please review the disclosure option.", // always: the readable form
        "data": { "target": "https://github.com/pandaGaume/mcp-broker/pull/51" },
        "refs": ["https://github.com/pandaGaume/mcp-broker/pull/51"]
    }
}
```

The client sends the body and the parts of the envelope it chooses (`to`, `replyTo`, `correlationId`, and an optional `clientMessageId` that makes a retry idempotent). Any other envelope field, an `author` above all, is refused.

Everyone in the room reads every message. `to` decides who is woken, not who may read: a confidential conversation is another room, on another slot with its own policy.

## Typed messages

A body with a `kind` carries `data` that the kind's schema validates. The acts that drive the work become data a program can act on (the Factory harness coordinates from them without a model), and `text` stays the summary a human or an auditor reads.

| kind | data |
|---|---|
| `task.assign` | `taskId`, `title`, `scope?`, `dependsOn?`, `acceptance?`, `refs?` |
| `task.status` | `taskId`, `state` (accepted, in_progress, blocked, done, failed, cancelled), `blocker?`, `evidence?` |
| `plan.proposal` | `planId`, `version`, `steps`, `fingerprint?`, `refs?` |
| `review.request` | `target`, `focus?` |
| `review.result` | `target`, `verdict` (approve, changes, reject), `findings?` |
| `decision.request` | `decisionId`, `question`, `choices` (2 to 16 `{ id, label }`), `impact?`, `fingerprint?`, `expiresAt?` |
| `decision.result` | `decisionId`, `choice`, `reason?` |

A kind types an act; it grants nothing. A `decision.result` records an answer, it does not authorize what it answers.

An operator adds kinds with `Room.open({ kinds: [...BUILTIN_KINDS, ...yours] })`. Their schemas use a JSON Schema subset the room checks without dependencies (`type`, `properties`, `required`, `additionalProperties: false`, `enum`, `items`, lengths and bounds); a schema using anything else is refused when the room opens.

## The MCP surface

| tool | what it does |
|---|---|
| `room_post` | posts a message; returns its `id`, `sequence` and whether it was a retry |
| `room_read` | a page of messages after a cursor, optionally of some kinds only |
| `room_wait` | returns as soon as messages after a cursor concern the caller, or empty after `timeoutMs` (capped at 50 s, under the broker's 60 s deadline) |
| `room_ack` | moves the caller's read marker forward |
| `room_members` | participants, their roles, last post and read marker; the room's head; `you` |
| `room_kinds` | the kinds of typed messages, with their schemas |

One event, `room.message` (MCP Events, protocol 2026-07-28), delivered by poll and push. Its arguments filter: `participant` (only what wakes that participant), `wake`, `kinds`. Its cursors are message sequences.

A message wakes a participant when it is addressed to the whole room, or when its audience holds the participant; never when the participant wrote it. `wake: "any"` wakes on every message but one's own.

## Waking an agent

Nothing in MCP starts a model's turn. Three ways, in order of preference:

1. **Events**: `events/stream` on `room.message` through the broker, for a host that speaks 2026-07-28 over Streamable HTTP.
2. **`room_wait`**, within a turn, for a host that cannot listen.
3. **A background command**: `agent-room wait` exits when a message concerns you. Started in the background by Claude Code, its exit brings the session back.

```sh
agent-room wait --url http://127.0.0.1:3000/factory/mcp --token-env ROOM_TOKEN
```

It prints the messages, one JSON per line, and exits `0`; or `2` when `--timeout` runs out. Without `--after` it waits from your read marker, so acknowledge (`room_ack`) what you have handled.

## Serving a room

```sh
agent-room serve --broker ws://127.0.0.1:3000 --slot factory --journal ./factory.jsonl --roles ./roles.json
```

- It connects to `ws://<broker>/provider/<slot>`, the dedicated provider path.
- `--roles` is a JSON file of roles and the subject ids that hold them: `{ "architect": ["user:alice"], "reviewer": ["user:bob", "user:carol"] }`.
- `--secret-env VAR` names the environment variable holding the provider secret, when the broker requires one. The broker must also give the room's provider an identity of its own and disclose the caller on this slot (mcp-broker 1.16.0 or later), see below.

Agents then point their host at the slot, for instance in Claude Code's `.mcp.json`:

```json
{ "mcpServers": { "factory": { "type": "http", "url": "http://127.0.0.1:3000/factory/mcp" } } }
```

## The journal

Append only, one JSON record per line (`JsonlJournal`): every message, every read marker. It is the room: a room reopened from its journal has the same messages, sequences, idempotency keys and markers. A last line cut short by a crash is removed on load; a malformed line anywhere else stops the load rather than lose history silently. `MemoryJournal` is for tests.

## Identity, and what to trust

The room takes the author from the caller the broker discloses, `params._meta["io.cyanmycelium/caller"]`, read with `callerSubjectOf()` of `@cyanmycelium/mcp-broker-provider`. Only the broker writes that key: it removes it from every client frame before forwarding. Run a room behind a broker only; reachable directly, it would believe whatever a client wrote there.

The broker discloses the caller only under an operator rule (mcp-broker 1.16.0 or later), in its security file:

```json
{
    "providers": [{ "id": "agent-room", "secretEnv": "AGENT_ROOM_SECRET" }],
    "authorization": {
        "callerDisclosure": [{ "id": "factory-room", "provider": "agent-room", "slots": ["factory"] }]
    }
}
```

Serve the room with that identity (`--secret-env AGENT_ROOM_SECRET`), and turn client authentication on: without it every caller is anonymous. The author is the first subject id the broker lists (`user:alice` before `client:claude-code`); `brokerIdentity({ pick })` chooses another.

Each message keeps, in `envelope.trace`, what joins it to the broker's audit: `correlationId` and `traceId` of the request that posted it, and `disclosure`, the rule's id. The broker writes one `phase: "disclosure"` audit event with the same `correlationId`. `envelope.correlationId` is something else: the author's own key linking a request and its answers.

Without a disclosed identity (no rule covers the slot, or the broker attests an anonymous caller) the room still answers reads and refuses `room_post` and `room_ack`.

## As a library

```ts
import { createRoomServer, JsonlJournal, Room } from "@cyanmycelium/agent-room";
import { DirectTransport } from "@cyanmycelium/mcp-broker-provider";

const room = await Room.open({ journal: new JsonlJournal("./factory.jsonl"), roles: { reviewer: ["user:bob"] } });
const { server } = createRoomServer(room, new DirectTransport("ws://127.0.0.1:3000/provider/factory"));
await server.start();
```

`Room` can also be driven directly (`post`, `read`, `wait`, `ack`, `members`), and `createRoomServer` takes an `identity` resolver for hosts other than mcp-broker: it returns a subject id, or `{ id, trace? }`.

## Development

Node.js 22 or later (the provider transport needs the global `WebSocket`).

```sh
npm ci
npm run check   # type check, tests (one file against a real broker), build
```

## License

Apache-2.0.
