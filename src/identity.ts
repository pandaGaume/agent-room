import type { IMcpRequestContext } from "@cyanmycelium/mcp-core";

/**
 * The key under which mcp-broker passes the caller to a provider, in
 * `params._meta`. The broker removes it from every client frame before
 * forwarding, so a client cannot forge it: a value found here was written by
 * the broker.
 */
export const CALLER_META_KEY = "io.cyanmycelium/caller";

/** Who called, from a request: a subject id, or `undefined` when the caller is not known. */
export type IdentityResolver = (request: IMcpRequestContext | undefined) => string | undefined;

/** Options of {@link brokerIdentity}. */
export interface BrokerIdentityOptions {
    /**
     * Chooses the author among the subject's ids, which the broker lists as
     * its subject mapping produced them (`user:alice`, `group:ops`...).
     * @default the first id
     */
    readonly pick?: (ids: readonly string[]) => string | undefined;
}

/**
 * Reads the caller the broker disclosed: `_meta["io.cyanmycelium/caller"].subject.ids`.
 *
 * The broker discloses it only on the slots its operator chose, and only to a
 * provider with an identity of its own. Elsewhere this returns `undefined`,
 * and the room refuses to write. Trust it only behind a broker: a room
 * reachable directly would believe whatever a client wrote there.
 */
export function brokerIdentity(options: BrokerIdentityOptions = {}): IdentityResolver {
    const pick = options.pick ?? ((ids) => ids[0]);
    return (request) => {
        const caller = request?.meta?.[CALLER_META_KEY];
        if (typeof caller !== "object" || caller === null) return undefined;
        const subject = (caller as { subject?: unknown }).subject;
        if (typeof subject !== "object" || subject === null) return undefined;
        const ids = (subject as { ids?: unknown }).ids;
        if (!Array.isArray(ids)) return undefined;
        const strings = ids.filter((id): id is string => typeof id === "string" && id.length > 0);
        if (strings.length === 0) return undefined;
        const id = pick(strings);
        return typeof id === "string" && id.length > 0 ? id : undefined;
    };
}
