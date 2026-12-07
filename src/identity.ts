import { CALLER_META_KEY, callerSubjectOf } from "@cyanmycelium/mcp-broker-provider";
import type { IMcpRequestContext } from "@cyanmycelium/mcp-core";
import type { RoomTrace } from "./model.js";

/**
 * The key under which mcp-broker passes the caller to a provider, in
 * `params._meta`. The broker removes it from every client frame before
 * forwarding, so a client cannot forge it: a value found here was written by
 * the broker.
 */
export { CALLER_META_KEY };

/** Who called, as the room records it on what that caller posts. */
export interface RoomCaller {
    /** The subject id the room takes as the author (`user:alice`, `service:harness`). */
    readonly id: string;
    /** What joins the message to the broker's audit. Kept as the envelope's `trace`. */
    readonly trace?: RoomTrace;
}

/**
 * Who called, from a request: a subject id, a {@link RoomCaller} with its
 * trace, or `undefined` when the caller is not known.
 */
export type IdentityResolver = (request: IMcpRequestContext | undefined) => RoomCaller | string | undefined;

/** Options of {@link brokerIdentity}. */
export interface BrokerIdentityOptions {
    /**
     * Chooses the author among the subject's ids, which the broker lists as
     * its subject mapping produced them (`user:alice`, `client:claude-code`...).
     * @default the first id
     */
    readonly pick?: (ids: readonly string[]) => string | undefined;
}

/**
 * Reads the caller the broker disclosed (mcp-broker 1.16.0, `callerSubjectOf()`
 * of `@cyanmycelium/mcp-broker-provider`), with the keys that join a message to
 * the broker's disclosure audit: `correlationId`, `traceId` and the rule.
 *
 * The broker discloses it only on the slots its operator chose, and only to a
 * provider with an identity of its own. Elsewhere this returns `undefined`:
 * the caller is not attributable, and the room refuses to write. An anonymous
 * caller (the broker attests it with empty ids) is refused the same way.
 * Trust it only behind a broker: a room reachable directly would believe
 * whatever a client wrote there.
 */
export function brokerIdentity(options: BrokerIdentityOptions = {}): IdentityResolver {
    const pick = options.pick ?? ((ids) => ids[0]);
    return (request) => {
        const subject = callerSubjectOf(request?.meta);
        if (!subject) return undefined;
        const ids = subject.ids.filter((id) => id.length > 0);
        if (ids.length === 0) return undefined;
        const id = pick(ids);
        if (typeof id !== "string" || id.length === 0) return undefined;
        const trace: RoomTrace = {
            correlationId: subject.correlationId,
            ...(subject.traceId !== undefined ? { traceId: subject.traceId } : {}),
            disclosure: subject.disclosure,
        };
        return { id, trace };
    };
}

/** Normalizes what a resolver returned. */
export function roomCallerOf(value: RoomCaller | string | undefined): RoomCaller | undefined {
    if (typeof value === "string") return value.length > 0 ? { id: value } : undefined;
    if (value === undefined || typeof value.id !== "string" || value.id.length === 0) return undefined;
    return value;
}
