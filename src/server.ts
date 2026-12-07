import { McpAdapterBase, McpBehavior, McpEventLog, McpEventsExtension, McpServerBuilder, McpToolResults } from "@cyanmycelium/mcp-core";
import type { IMcpRequestContext, IMcpServer, IMessageTransport, McpEventsExtensionOptions, McpResourceContent, McpTool, McpToolResult } from "@cyanmycelium/mcp-core";
import { brokerIdentity, roomCallerOf } from "./identity.js";
import type { IdentityResolver } from "./identity.js";
import { ROOM_BODY_SCHEMA, ROOM_MESSAGE_SCHEMA } from "./model.js";
import type { RoomMessage, RoomPostInput } from "./model.js";
import { ofKinds, Room, RoomError, wakes } from "./room.js";
import type { RoomWake } from "./room.js";

/** The name of the event a room publishes for each message. */
export const ROOM_MESSAGE_EVENT = "room.message";

/** Tool names. */
export const ROOM_TOOLS = Object.freeze({
    post: "room_post",
    read: "room_read",
    wait: "room_wait",
    ack: "room_ack",
    members: "room_members",
    kinds: "room_kinds",
} as const);

/** Options of {@link createRoomServer}. */
export interface RoomServerOptions {
    /** The server's name. @default "agent-room" */
    readonly name?: string;
    /** Who called. @default {@link brokerIdentity}() */
    readonly identity?: IdentityResolver;
    /** Occurrences the event log keeps for `events/poll` and `events/stream`. @default 1000 */
    readonly eventCapacity?: number;
    readonly events?: McpEventsExtensionOptions;
}

/** What {@link createRoomServer} built. */
export interface RoomServer {
    readonly server: IMcpServer;
    /** The log behind `room.message`. Its cursors are message sequences. */
    readonly events: McpEventLog;
    /** Stops publishing the room's messages as events. Does not stop the server. */
    detach(): void;
}

const WAKE_SCHEMA = {
    type: "string",
    enum: ["addressed", "any"],
    description: '"addressed" (default): wake on messages to the whole room or addressed to you. "any": every message but your own.',
};

const KINDS_FILTER_SCHEMA = {
    type: "array",
    items: { type: "string" },
    description: 'Only messages of these kinds; "" stands for free discussion.',
};

function kindsArgument(value: unknown): string[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) throw new RoomError("invalid", "kinds must be a list of strings");
    return value;
}

/**
 * Serves a room as an MCP server: six tools and the `room.message` event.
 * The author of a message is the caller's identity (from the broker by
 * default), never a field of the call.
 */
export function createRoomServer(room: Room, transport: IMessageTransport, options: RoomServerOptions = {}): RoomServer {
    const identity = options.identity ?? brokerIdentity();
    const log = new McpEventLog({ capacity: options.eventCapacity ?? 1_000 });
    log.define({
        name: ROOM_MESSAGE_EVENT,
        description: "A message posted in the room. Pass your participant id to receive only what wakes you.",
        delivery: ["poll", "push"],
        inputSchema: {
            type: "object",
            properties: {
                participant: { type: "string", description: "Your participant id, as room_members reports it under `you`." },
                wake: WAKE_SCHEMA,
                kinds: KINDS_FILTER_SCHEMA,
            },
            additionalProperties: false,
        },
        payloadSchema: ROOM_MESSAGE_SCHEMA,
        matches: (args, data) => {
            const message = data as unknown as RoomMessage;
            const participant = typeof args["participant"] === "string" ? args["participant"] : undefined;
            const wake = args["wake"] === "any" ? "any" : args["wake"] === "addressed" ? "addressed" : undefined;
            const kinds = Array.isArray(args["kinds"]) ? args["kinds"].filter((k): k is string => typeof k === "string") : undefined;
            return ofKinds(message, kinds) && wakes(message, participant, wake);
        },
    });

    // The log's positions are the room's sequences: replay everything, in order.
    const publish = (message: RoomMessage) =>
        log.publish(ROOM_MESSAGE_EVENT, message as unknown as Record<string, unknown>, { eventId: message.envelope.id, timestamp: message.envelope.timestamp });
    for (let page = room.read(0); page.messages.length > 0; page = room.read(page.cursor)) page.messages.forEach(publish);
    const detach = room.onMessage(publish);

    const server = new McpServerBuilder()
        .withName(options.name ?? "agent-room")
        .withTransport(transport)
        .register(new RoomBehavior(room, new RoomAdapter(room, identity), { namespace: "room" }))
        .withExtension(new McpEventsExtension(log, options.events))
        .build();
    return { server, events: log, detach };
}

class RoomBehavior extends McpBehavior {
    constructor(
        private readonly _room: Room,
        adapter: RoomAdapter,
        options: { namespace: string }
    ) {
        super(adapter, options);
    }

    protected override _buildTools(): McpTool[] {
        const list = { type: "array", items: { type: "string" } };
        const cursor = { type: "integer", minimum: 0, description: "A message sequence: read or wait for what comes after it. 0 is the start of the room." };
        const kinds = this._room.kinds.map((kind) => kind.name);
        return [
            {
                name: ROOM_TOOLS.post,
                description:
                    "Post a message in the room. A message is an envelope and a body. The room sets the envelope: id, sequence, time, and you as the author (it knows who you are and takes no author from you); you choose its addressing: `to` (participant ids, or roles as role:<name>; without it the message is for the whole room), `replyTo`, `correlationId`. The body is what you say: `text` always, and for a typed act a `kind` with its `data` (room_kinds gives each kind's schema). Everyone in the room reads every message: `to` decides who is woken, not who may read.",
                inputSchema: {
                    type: "object",
                    properties: {
                        body: { ...ROOM_BODY_SCHEMA, properties: { ...ROOM_BODY_SCHEMA.properties, kind: { ...ROOM_BODY_SCHEMA.properties.kind, enum: kinds } } },
                        to: { ...list, description: "Participant ids or role:<name>." },
                        replyTo: { type: "string", description: "The id of the message this one answers." },
                        correlationId: { type: "string", description: "Links a request and its answers." },
                        clientMessageId: { type: "string", description: "Your own key for this message: a retry with the same key returns the first post instead of a second message." },
                    },
                    required: ["body"],
                    additionalProperties: false,
                },
                annotations: { title: "Post a message", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
            },
            {
                name: ROOM_TOOLS.read,
                description: "Read the room's messages after a cursor, oldest first. Continue from the returned `cursor` while `hasMore` is true.",
                inputSchema: {
                    type: "object",
                    properties: { after: cursor, limit: { type: "integer", minimum: 1, description: "At most this many messages." }, kinds: KINDS_FILTER_SCHEMA },
                    additionalProperties: false,
                },
                annotations: { title: "Read messages", readOnlyHint: true, openWorldHint: false },
            },
            {
                name: ROOM_TOOLS.wait,
                description:
                    "Wait for messages after a cursor that concern you, for at most `timeoutMs` (capped by the room, under a minute). Returns at once when some are already there. Then wait again from the returned `cursor`.",
                inputSchema: {
                    type: "object",
                    properties: { after: cursor, timeoutMs: { type: "integer", minimum: 0 }, wake: WAKE_SCHEMA, kinds: KINDS_FILTER_SCHEMA },
                    required: ["after"],
                    additionalProperties: false,
                },
                annotations: { title: "Wait for messages", readOnlyHint: true, openWorldHint: false },
            },
            {
                name: ROOM_TOOLS.kinds,
                description: "List the kinds of typed messages this room accepts, each with what it is for and the JSON Schema of its data.",
                inputSchema: { type: "object", properties: {}, additionalProperties: false },
                annotations: { title: "List message kinds", readOnlyHint: true, openWorldHint: false },
            },
            {
                name: ROOM_TOOLS.ack,
                description: "Mark the room as read up to a cursor. Your marker only moves forward; room_members shows it to everyone.",
                inputSchema: { type: "object", properties: { cursor }, required: ["cursor"], additionalProperties: false },
                annotations: { title: "Mark as read", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            },
            {
                name: ROOM_TOOLS.members,
                description: "List the room's participants with their roles, last post and read marker, the room's head, and who you are (`you`).",
                inputSchema: { type: "object", properties: {}, additionalProperties: false },
                annotations: { title: "List members", readOnlyHint: true, openWorldHint: false },
            },
        ];
    }
}

class RoomAdapter extends McpAdapterBase {
    constructor(
        private readonly _room: Room,
        private readonly _identity: IdentityResolver
    ) {
        super("room");
    }

    override async readResourceAsync(): Promise<McpResourceContent | undefined> {
        return undefined;
    }

    override async executeToolAsync(_uri: string, tool: string, args: Record<string, unknown>, request?: IMcpRequestContext): Promise<McpToolResult> {
        const known = roomCallerOf(this._identity(request));
        const caller = known?.id;
        try {
            switch (tool) {
                case ROOM_TOOLS.post: {
                    if (!known) return anonymous("post");
                    const { message, duplicate } = await this._room.post(known.id, args as unknown as RoomPostInput, known.trace);
                    const { id, sequence, timestamp } = message.envelope;
                    return McpToolResults.json({ id, sequence, timestamp, duplicate });
                }
                case ROOM_TOOLS.read: {
                    const after = optionalInteger(args["after"], "after") ?? 0;
                    const limit = optionalInteger(args["limit"], "limit");
                    const kinds = kindsArgument(args["kinds"]);
                    const page = this._room.read(after, limit, kinds ? { kinds } : {});
                    return McpToolResults.json({ messages: page.messages, cursor: page.cursor, hasMore: page.hasMore });
                }
                case ROOM_TOOLS.wait: {
                    const after = optionalInteger(args["after"], "after");
                    if (after === undefined) throw new RoomError("invalid", "after is required");
                    const timeoutMs = optionalInteger(args["timeoutMs"], "timeoutMs") ?? this._room.limits.maxWaitMs;
                    const wake = optionalWake(args["wake"]);
                    const kinds = kindsArgument(args["kinds"]);
                    const result = await this._room.wait(after, timeoutMs, {
                        ...(caller ? { participant: caller } : {}),
                        ...(wake ? { wake } : {}),
                        ...(kinds ? { kinds } : {}),
                        ...(request?.signal ? { signal: request.signal } : {}),
                    });
                    return McpToolResults.json({ messages: result.messages, cursor: result.cursor, timedOut: result.timedOut });
                }
                case ROOM_TOOLS.ack: {
                    if (!caller) return anonymous("acknowledge");
                    const cursor = optionalInteger(args["cursor"], "cursor");
                    if (cursor === undefined) throw new RoomError("invalid", "cursor is required");
                    return McpToolResults.json({ acknowledged: await this._room.ack(caller, cursor) });
                }
                case ROOM_TOOLS.members:
                    return McpToolResults.json({ you: caller ?? null, head: this._room.head, members: this._room.members() });
                case ROOM_TOOLS.kinds:
                    return McpToolResults.json({ kinds: this._room.kinds });
                default:
                    return McpToolResults.error(`Unknown tool: ${tool}`);
            }
        } catch (error) {
            if (error instanceof RoomError) return McpToolResults.error(error.message);
            throw error;
        }
    }
}

function anonymous(action: string): McpToolResult {
    return McpToolResults.error(
        `The room does not know who you are, so you cannot ${action}. It learns the caller from the broker, which tells it only on the slots its operator chose and only for an authenticated caller.`
    );
}

function optionalInteger(value: unknown, name: string): number | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isInteger(value)) throw new RoomError("invalid", `${name} must be an integer`);
    return value;
}

function optionalWake(value: unknown): RoomWake | undefined {
    if (value === undefined) return undefined;
    if (value !== "addressed" && value !== "any") throw new RoomError("invalid", 'wake must be "addressed" or "any"');
    return value;
}
