import { randomUUID } from "node:crypto";
import { MemoryJournal } from "./journal.js";
import type { JournalRecord, RoomJournal } from "./journal.js";
import { BUILTIN_KINDS, checkSchema, kindRegistry } from "./kinds.js";
import type { RoomKind } from "./kinds.js";
import { DEFAULT_LIMITS, ROLE_PREFIX } from "./model.js";
import type { RoomBody, RoomEnvelope, RoomLimits, RoomMember, RoomMessage, RoomPostInput, RoomTrace } from "./model.js";

/** Why the room refused something. `invalid` is the client's mistake; `conflict` a reused key. */
export type RoomErrorCode = "invalid" | "conflict" | "closed";

export class RoomError extends Error {
    constructor(
        readonly code: RoomErrorCode,
        message: string
    ) {
        super(message);
        this.name = "RoomError";
    }
}

/** Options of {@link Room.open}. */
export interface RoomOptions {
    /** Where the room keeps what was said. @default a {@link MemoryJournal} */
    readonly journal?: RoomJournal;
    /**
     * Roles, each with the subject ids that hold it: `{ architect: ["user:alice"] }`.
     * The room gives roles; a participant cannot claim one.
     */
    readonly roles?: Readonly<Record<string, readonly string[]>>;
    /**
     * The kinds of typed messages the room accepts. @default {@link BUILTIN_KINDS}.
     * Pass `[...BUILTIN_KINDS, ...yours]` to add some.
     */
    readonly kinds?: readonly RoomKind[];
    readonly limits?: Partial<RoomLimits>;
    /** @default Date.now */
    readonly now?: () => number;
    /** @default crypto.randomUUID */
    readonly newId?: () => string;
}

/** Which messages a read or a wait keeps. */
export interface RoomFilter {
    /** Only messages of these kinds. `""` stands for free discussion (no kind). */
    readonly kinds?: readonly string[];
}

/** A page of the journal. */
export interface RoomPage {
    readonly messages: RoomMessage[];
    /** Where to read from next: the last sequence looked at, or the cursor given. */
    readonly cursor: number;
    readonly hasMore: boolean;
}

/** What {@link Room.post} returns. */
export interface RoomPostResult {
    readonly message: RoomMessage;
    /** `true` when this was a retry of an earlier post with the same `clientMessageId`. */
    readonly duplicate: boolean;
}

/** Which messages wake a participant. */
export type RoomWake = "addressed" | "any";

/** Options of {@link Room.wait}. */
export interface RoomWaitOptions extends RoomFilter {
    /**
     * The participant who waits. Its own messages never wake it. With
     * `wake: "addressed"`, only messages to the whole room or whose audience
     * holds it do.
     */
    readonly participant?: string;
    /** @default "addressed" when a participant is given, else "any" */
    readonly wake?: RoomWake;
    readonly signal?: AbortSignal;
}

/** What {@link Room.wait} returns. */
export interface RoomWaitResult {
    /** The messages after the cursor that wake the participant, oldest first. */
    readonly messages: RoomMessage[];
    /** The room's head when the wait ended: wait again from there. */
    readonly cursor: number;
    readonly timedOut: boolean;
}

interface IWaiter {
    readonly after: number;
    readonly options: RoomWaitOptions;
    readonly resolve: (messages: RoomMessage[]) => void;
}

/** Whether `message` passes a kind filter. */
export function ofKinds(message: RoomMessage, kinds: readonly string[] | undefined): boolean {
    return kinds === undefined || kinds.includes(message.body.kind ?? "");
}

/** Whether `message` wakes `participant`. Without a participant, every message does. */
export function wakes(message: RoomMessage, participant: string | undefined, wake: RoomWake = participant ? "addressed" : "any"): boolean {
    if (participant === undefined) return true;
    const { author, audience } = message.envelope;
    if (author.id === participant) return false;
    if (wake === "any") return true;
    return audience === undefined || audience.includes(participant);
}

/**
 * A conversation of agents: an ordered, append-only list of messages whose
 * authors are given, not claimed. The MCP surface ({@link createRoomServer})
 * is one way in; tests and tools can drive a room directly.
 */
export class Room {
    private readonly _journal: RoomJournal;
    private readonly _roles: ReadonlyMap<string, readonly string[]>;
    private readonly _kinds: ReadonlyMap<string, RoomKind>;
    private readonly _limits: RoomLimits;
    private readonly _now: () => number;
    private readonly _newId: () => string;

    private readonly _messages: RoomMessage[] = [];
    private readonly _byId = new Map<string, RoomMessage>();
    private readonly _byClientKey = new Map<string, RoomMessage>();
    private readonly _acks = new Map<string, number>();
    private readonly _waiters = new Set<IWaiter>();
    private readonly _listeners = new Set<(message: RoomMessage) => void>();
    private _writes: Promise<unknown> = Promise.resolve();
    private _closed = false;

    private constructor(options: RoomOptions) {
        this._journal = options.journal ?? new MemoryJournal();
        this._limits = { ...DEFAULT_LIMITS, ...options.limits };
        this._now = options.now ?? Date.now;
        this._newId = options.newId ?? randomUUID;
        this._kinds = kindRegistry(options.kinds ?? BUILTIN_KINDS);
        const roles = new Map<string, readonly string[]>();
        for (const [role, members] of Object.entries(options.roles ?? {})) {
            if (!isName(role)) throw new RoomError("invalid", `Invalid role name: ${JSON.stringify(role)}`);
            roles.set(role, [...new Set(members)]);
        }
        this._roles = roles;
    }

    /** Opens a room and replays its journal. */
    static async open(options: RoomOptions = {}): Promise<Room> {
        const room = new Room(options);
        room._replay(await room._journal.load());
        return room;
    }

    /** The sequence of the newest message, `0` in an empty room. */
    get head(): number {
        return this._messages.length;
    }

    get limits(): RoomLimits {
        return this._limits;
    }

    /** The kinds the room accepts. */
    get kinds(): readonly RoomKind[] {
        return [...this._kinds.values()];
    }

    /** The roles of a participant, from the configuration. */
    rolesOf(participant: string): string[] {
        const roles: string[] = [];
        for (const [role, members] of this._roles) if (members.includes(participant)) roles.push(role);
        return roles;
    }

    /** Called with each new message, after it is stored. Returns the unsubscribe function. */
    onMessage(listener: (message: RoomMessage) => void): () => void {
        this._listeners.add(listener);
        return () => this._listeners.delete(listener);
    }

    /**
     * Posts a message for `author`, the identity the caller was given (by the
     * broker, through the MCP surface). `trace`, when the broker gave one, is
     * kept as the envelope's `trace`. Resolves once the journal holds it.
     */
    post(author: string, input: RoomPostInput, trace?: RoomTrace): Promise<RoomPostResult> {
        const result = this._writes.then(() => this._post(author, input, trace));
        this._writes = result.catch(() => undefined);
        return result;
    }

    /** The messages after `after` that pass the filter, at most `limit`. */
    read(after = 0, limit: number = this._limits.maxPage, filter: RoomFilter = {}): RoomPage {
        const from = this._cursor(after);
        const count = Math.min(Math.max(1, Math.floor(limit)), this._limits.maxPage);
        const messages: RoomMessage[] = [];
        let cursor = from;
        for (let i = from; i < this._messages.length && messages.length < count; i++) {
            const message = this._messages[i]!;
            cursor = message.envelope.sequence;
            if (ofKinds(message, filter.kinds)) messages.push(message);
        }
        return { messages, cursor, hasMore: cursor < this._messages.length };
    }

    /**
     * Resolves as soon as a message after `after` wakes the participant, or
     * empty when `timeoutMs` (bounded by `limits.maxWaitMs`) runs out or the
     * signal aborts.
     */
    wait(after: number, timeoutMs: number, options: RoomWaitOptions = {}): Promise<RoomWaitResult> {
        this._open();
        const from = this._cursor(after);
        const ready = this._waking(from, options);
        if (ready.length > 0) return Promise.resolve({ messages: ready, cursor: this.head, timedOut: false });
        const delay = Math.min(Math.max(0, timeoutMs), this._limits.maxWaitMs);
        return new Promise<RoomWaitResult>((resolve) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const finish = (messages: RoomMessage[], timedOut: boolean) => {
                this._waiters.delete(waiter);
                if (timer) clearTimeout(timer);
                options.signal?.removeEventListener("abort", onAbort);
                resolve({ messages, cursor: this.head, timedOut });
            };
            const onAbort = () => finish([], true);
            const waiter: IWaiter = { after: from, options, resolve: (messages) => finish(messages, false) };
            if (options.signal?.aborted) return finish([], true);
            this._waiters.add(waiter);
            timer = setTimeout(() => finish([], true), delay);
            options.signal?.addEventListener("abort", onAbort, { once: true });
        });
    }

    /** Moves a participant's read marker forward to `cursor`. Returns the marker. */
    ack(participant: string, cursor: number): Promise<number> {
        const result = this._writes.then(async () => {
            this._open();
            const target = this._cursor(cursor);
            const current = this._acks.get(participant) ?? 0;
            if (target <= current) return current;
            await this._journal.append({ type: "ack", participant, cursor: target, timestamp: new Date(this._now()).toISOString() });
            this._acks.set(participant, target);
            return target;
        });
        this._writes = result.catch(() => undefined);
        return result;
    }

    /** The read marker of a participant, `0` when it never acknowledged. */
    acknowledged(participant: string): number {
        return this._acks.get(participant) ?? 0;
    }

    /** Everyone the room knows: configured in a role, or seen posting or acknowledging. */
    members(): RoomMember[] {
        const ids = new Set<string>();
        for (const members of this._roles.values()) for (const id of members) ids.add(id);
        const lastPosted = new Map<string, number>();
        for (const { envelope } of this._messages) {
            ids.add(envelope.author.id);
            lastPosted.set(envelope.author.id, envelope.sequence);
        }
        for (const id of this._acks.keys()) ids.add(id);
        return [...ids].sort().map((id) => ({
            id,
            roles: this.rolesOf(id),
            lastPosted: lastPosted.get(id) ?? 0,
            acknowledged: this._acks.get(id) ?? 0,
        }));
    }

    /** Ends pending waits and closes the journal. */
    async close(): Promise<void> {
        if (this._closed) return;
        this._closed = true;
        for (const waiter of [...this._waiters]) waiter.resolve([]);
        await this._writes;
        await this._journal.close();
    }

    // -----------------------------------------------------------------------

    private async _post(author: string, input: RoomPostInput, trace: RoomTrace | undefined): Promise<RoomPostResult> {
        this._open();
        if (typeof author !== "string" || author.length === 0) throw new RoomError("invalid", "A message needs an author");
        const fields = this._validate(input);
        const attested = trace === undefined ? undefined : checkTrace(trace);

        if (fields.clientMessageId !== undefined) {
            const earlier = this._byClientKey.get(clientKey(author, fields.clientMessageId));
            if (earlier) {
                if (JSON.stringify(earlier.body) !== JSON.stringify(fields.body)) throw new RoomError("conflict", "clientMessageId was already used for another message");
                return { message: earlier, duplicate: true };
            }
        }

        const envelope: RoomEnvelope = {
            id: this._newId(),
            sequence: this.head + 1,
            timestamp: new Date(this._now()).toISOString(),
            author: { id: author, roles: this.rolesOf(author) },
            ...(fields.to ? { to: fields.to, audience: this._audience(fields.to) } : {}),
            ...(fields.replyTo !== undefined ? { replyTo: fields.replyTo } : {}),
            ...(fields.correlationId !== undefined ? { correlationId: fields.correlationId } : {}),
            ...(attested ? { trace: attested } : {}),
        };
        const message: RoomMessage = { envelope, body: fields.body };
        await this._journal.append({
            type: "message",
            message,
            ...(fields.clientMessageId !== undefined ? { clientMessageId: fields.clientMessageId } : {}),
        });
        this._store(message, fields.clientMessageId);
        this._announce(message);
        return { message, duplicate: false };
    }

    private _validate(input: RoomPostInput): RoomPostInput {
        if (!isRecord(input)) throw new RoomError("invalid", "Expected an object");
        onlyKeys(input, ["body", "to", "replyTo", "correlationId", "clientMessageId"], "");
        const { maxListLength, maxFieldLength } = this._limits;

        const field = (name: string, value: unknown): string | undefined => {
            if (value === undefined) return undefined;
            if (typeof value !== "string" || value.length === 0 || value.length > maxFieldLength)
                throw new RoomError("invalid", `${name} must be a string of 1 to ${maxFieldLength} characters`);
            return value;
        };
        const list = (name: string, value: unknown): string[] | undefined => {
            if (value === undefined) return undefined;
            if (!Array.isArray(value) || value.length === 0 || value.length > maxListLength)
                throw new RoomError("invalid", `${name} must be a list of 1 to ${maxListLength} entries`);
            return [...new Set(value.map((entry, i) => field(`${name}[${i}]`, entry)!))];
        };

        const to = list("to", input.to);
        for (const entry of to ?? []) {
            if (entry.startsWith(ROLE_PREFIX) && !this._roles.has(entry.slice(ROLE_PREFIX.length)))
                throw new RoomError("invalid", `Unknown role: ${entry.slice(ROLE_PREFIX.length)}`);
        }
        const replyTo = field("replyTo", input.replyTo);
        if (replyTo !== undefined && !this._byId.has(replyTo)) throw new RoomError("invalid", `replyTo names no message of this room: ${replyTo}`);
        const correlationId = field("correlationId", input.correlationId);
        const clientMessageId = field("clientMessageId", input.clientMessageId);

        return {
            body: this._validateBody(input.body, list),
            ...(to ? { to } : {}),
            ...(replyTo !== undefined ? { replyTo } : {}),
            ...(correlationId !== undefined ? { correlationId } : {}),
            ...(clientMessageId !== undefined ? { clientMessageId } : {}),
        };
    }

    private _validateBody(body: unknown, list: (name: string, value: unknown) => string[] | undefined): RoomBody {
        if (!isRecord(body)) throw new RoomError("invalid", "body must be an object with at least a text");
        onlyKeys(body, ["kind", "text", "data", "refs"], "body.");
        const { maxTextLength, maxDataLength } = this._limits;

        const text = body["text"];
        if (typeof text !== "string" || text.trim().length === 0) throw new RoomError("invalid", "body.text must be a non-empty string");
        if (text.length > maxTextLength) throw new RoomError("invalid", `body.text is longer than ${maxTextLength} characters`);

        const kindName = body["kind"];
        const data = body["data"];
        if (kindName === undefined) {
            if (data !== undefined) throw new RoomError("invalid", "body.data needs a body.kind that says what it is");
        } else {
            if (typeof kindName !== "string") throw new RoomError("invalid", "body.kind must be a string");
            const kind = this._kinds.get(kindName);
            if (!kind) throw new RoomError("invalid", `Unknown kind: ${kindName} (known: ${[...this._kinds.keys()].join(", ")})`);
            if (data === undefined) throw new RoomError("invalid", `A ${kindName} needs body.data`);
            if (JSON.stringify(data).length > maxDataLength) throw new RoomError("invalid", `body.data is longer than ${maxDataLength} characters as JSON`);
            const problems = checkSchema(kind.schema, data, "body.data");
            if (problems.length > 0) throw new RoomError("invalid", `body.data does not fit ${kindName}: ${problems.join("; ")}`);
        }

        const refs = list("body.refs", body["refs"]);
        return {
            ...(kindName !== undefined ? { kind: kindName as string } : {}),
            text,
            ...(data !== undefined ? { data: structuredClone(data) as Record<string, unknown> } : {}),
            ...(refs ? { refs } : {}),
        };
    }

    /** The participants `to` names: explicit ids, and the members of each role. */
    private _audience(to: readonly string[]): string[] {
        const audience = new Set<string>();
        for (const entry of to) {
            if (entry.startsWith(ROLE_PREFIX)) for (const id of this._roles.get(entry.slice(ROLE_PREFIX.length)) ?? []) audience.add(id);
            else audience.add(entry);
        }
        return [...audience];
    }

    private _store(message: RoomMessage, clientMessageId: string | undefined): void {
        this._messages.push(message);
        this._byId.set(message.envelope.id, message);
        if (clientMessageId !== undefined) this._byClientKey.set(clientKey(message.envelope.author.id, clientMessageId), message);
    }

    private _announce(message: RoomMessage): void {
        for (const waiter of [...this._waiters]) {
            if (message.envelope.sequence <= waiter.after) continue;
            const ready = this._waking(waiter.after, waiter.options);
            if (ready.length > 0) waiter.resolve(ready);
        }
        for (const listener of [...this._listeners]) {
            try {
                listener(message);
            } catch {
                // A listener does not decide whether the message was posted.
            }
        }
    }

    private _waking(from: number, options: RoomWaitOptions): RoomMessage[] {
        return this._messages.slice(from).filter((message) => ofKinds(message, options.kinds) && wakes(message, options.participant, options.wake));
    }

    private _replay(records: readonly JournalRecord[]): void {
        for (const record of records) {
            if (record.type === "message") {
                const { id, sequence } = record.message.envelope;
                if (sequence !== this.head + 1) throw new Error(`Journal out of order: message ${id} has sequence ${sequence}, expected ${this.head + 1}`);
                this._store(record.message, record.clientMessageId);
            } else if (record.type === "ack") {
                this._acks.set(record.participant, Math.max(this._acks.get(record.participant) ?? 0, record.cursor));
            }
        }
    }

    /** A cursor as an index: an integer from 0 to the head. */
    private _cursor(value: number): number {
        if (!Number.isInteger(value) || value < 0 || value > this.head) throw new RoomError("invalid", `Invalid cursor: ${String(value)} (the room is at ${this.head})`);
        return value;
    }

    private _open(): void {
        if (this._closed) throw new RoomError("closed", "The room is closed");
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyKeys(record: Record<string, unknown>, allowed: readonly string[], prefix: string): void {
    for (const key of Object.keys(record)) if (!allowed.includes(key)) throw new RoomError("invalid", `Unknown field: ${prefix}${key}`);
}

/** Keeps only the trace's own fields, and refuses one without its keys. */
function checkTrace(trace: RoomTrace): RoomTrace {
    if (!isRecord(trace) || typeof trace.correlationId !== "string" || trace.correlationId.length === 0 || typeof trace.disclosure !== "string" || trace.disclosure.length === 0)
        throw new RoomError("invalid", "A trace needs a correlationId and a disclosure");
    if (trace.traceId !== undefined && typeof trace.traceId !== "string") throw new RoomError("invalid", "trace.traceId must be a string");
    return { correlationId: trace.correlationId, ...(trace.traceId !== undefined ? { traceId: trace.traceId } : {}), disclosure: trace.disclosure };
}

function clientKey(author: string, clientMessageId: string): string {
    return JSON.stringify([author, clientMessageId]);
}

function isName(value: string): boolean {
    return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
}
