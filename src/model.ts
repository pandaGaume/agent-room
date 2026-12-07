/**
 * The data of a room: messages, participants, and what a client may send.
 *
 * A message is an envelope and a body. The envelope is what the room
 * attests (id, sequence, time, the author the broker named) and where the
 * message goes (addressing, threading). The body is what the author says:
 * free text, or a typed act (`kind` and `data`) with its readable summary.
 *
 * Everything here is plain JSON. The JSON Schemas below are the contract a
 * client sees in `tools/list` and `events/list`; the TypeScript types follow
 * them.
 */

/** The prefix that marks a role in `to`: `role:architect`. */
export const ROLE_PREFIX = "role:";

/** The author of a message: who the broker says called, and the roles the room gives them. */
export interface RoomAuthor {
    /** The caller's subject id, as the broker disclosed it (`user:alice`, `service:harness`). */
    readonly id: string;
    /** The roles the room configuration gives this subject, at the time of posting. */
    readonly roles: readonly string[];
}

/**
 * What joins a message to the broker's audit: the keys the broker wrote when
 * it disclosed the author. Set by the room, from the broker. Kept apart from
 * {@link RoomEnvelope.correlationId}, which the author chooses.
 */
export interface RoomTrace {
    /** The broker's correlation id of the request that posted the message, as in its disclosure audit. */
    readonly correlationId: string;
    /** The W3C trace id of that request. */
    readonly traceId?: string;
    /** The id of the operator rule under which the broker disclosed the author. */
    readonly disclosure: string;
}

/** What the room attests about a message, and where it goes. */
export interface RoomEnvelope {
    /** Set by the room. */
    readonly id: string;
    /** Total order in the room, from 1, without gaps. A cursor is a sequence. Set by the room. */
    readonly sequence: number;
    /** ISO 8601, the room's clock. Set by the room. */
    readonly timestamp: string;
    /** Set by the room, from the broker. Never taken from the client. */
    readonly author: RoomAuthor;
    /** Participants or roles (`role:<name>`) the message is addressed to. Absent: the whole room. */
    readonly to?: readonly string[];
    /**
     * The participants `to` resolved to when the message was posted: the
     * explicit ids, plus the members of each role. Set by the room; absent when `to` is.
     */
    readonly audience?: readonly string[];
    /** The id of the message this one answers. */
    readonly replyTo?: string;
    /** Links a request and its answers across messages. Chosen by the author. */
    readonly correlationId?: string;
    /** Joins the message to the broker's audit. Set by the room, from the broker; absent when the author came from elsewhere. */
    readonly trace?: RoomTrace;
}

/** What the author says. */
export interface RoomBody {
    /** The kind of act, from the room's kinds (`task.assign`...). Absent: free discussion. */
    readonly kind?: string;
    /** Markdown. Always there: the readable form, the summary of a typed act. */
    readonly text: string;
    /** The act's data, valid against the schema of `kind`. Only with a kind. */
    readonly data?: Readonly<Record<string, unknown>>;
    /** References to artifacts: a commit, a pull request, a file, a resource URI. */
    readonly refs?: readonly string[];
}

/** One message of a room. */
export interface RoomMessage {
    readonly envelope: RoomEnvelope;
    readonly body: RoomBody;
}

/** What a client sends to post: the body, and the parts of the envelope the author chooses. */
export interface RoomPostInput {
    readonly body: RoomBody;
    readonly to?: readonly string[];
    readonly replyTo?: string;
    readonly correlationId?: string;
    /** Makes a retry idempotent: the same author and key return the first message. */
    readonly clientMessageId?: string;
}

/** A participant as `room_members` lists it. */
export interface RoomMember {
    readonly id: string;
    readonly roles: readonly string[];
    /** Sequence of the last message this participant posted, `0` if none. */
    readonly lastPosted: number;
    /** The read marker this participant set with `room_ack`, `0` if none. */
    readonly acknowledged: number;
}

/** Bounds of what a client may send. */
export interface RoomLimits {
    /** Characters of `body.text`. @default 16384 */
    readonly maxTextLength: number;
    /** Characters of `body.data`, serialized as JSON. @default 32768 */
    readonly maxDataLength: number;
    /** Entries of `to`, and of `body.refs`. @default 32 */
    readonly maxListLength: number;
    /** Characters of one entry of `to` or `refs`, of `replyTo`, `correlationId` and `clientMessageId`. @default 512 */
    readonly maxFieldLength: number;
    /** Messages one `room_read` returns at most. @default 200 */
    readonly maxPage: number;
    /**
     * Longest `room_wait`, in milliseconds. Kept under the broker's deadline
     * for an ordinary request (60 s by default). @default 50000
     */
    readonly maxWaitMs: number;
}

export const DEFAULT_LIMITS: RoomLimits = Object.freeze({
    maxTextLength: 16_384,
    maxDataLength: 32_768,
    maxListLength: 32,
    maxFieldLength: 512,
    maxPage: 200,
    maxWaitMs: 50_000,
});

const STRINGS = { type: "array", items: { type: "string" } } as const;

/** JSON Schema of a body, as a client sends it. */
export const ROOM_BODY_SCHEMA = Object.freeze({
    type: "object",
    properties: {
        kind: { type: "string", description: "The kind of act (room_kinds lists them). Leave it out for free discussion." },
        text: { type: "string", minLength: 1, description: "Markdown. With a kind, the readable summary of the act." },
        data: { type: "object", description: "The act's data, valid against the schema of its kind. Only with a kind." },
        refs: { ...STRINGS, description: "References to artifacts: commit, pull request, file, resource URI." },
    },
    required: ["text"],
    additionalProperties: false,
});

/** JSON Schema of a message, as tools return it and as the `room.message` event carries it. */
export const ROOM_MESSAGE_SCHEMA = Object.freeze({
    type: "object",
    properties: {
        envelope: {
            type: "object",
            properties: {
                id: { type: "string" },
                sequence: { type: "integer", minimum: 1 },
                timestamp: { type: "string", format: "date-time" },
                author: {
                    type: "object",
                    properties: { id: { type: "string" }, roles: STRINGS },
                    required: ["id", "roles"],
                },
                to: STRINGS,
                audience: STRINGS,
                replyTo: { type: "string" },
                correlationId: { type: "string" },
                trace: {
                    type: "object",
                    properties: { correlationId: { type: "string" }, traceId: { type: "string" }, disclosure: { type: "string" } },
                    required: ["correlationId", "disclosure"],
                },
            },
            required: ["id", "sequence", "timestamp", "author"],
        },
        body: ROOM_BODY_SCHEMA,
    },
    required: ["envelope", "body"],
});
