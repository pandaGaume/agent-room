/**
 * The room behind a real broker (`startTestBroker`, mcp-broker 1.16.0):
 * published into a slot by DirectTransport with an identity of its own,
 * called over Streamable HTTP by an authenticated caller.
 *
 * An operator rule (`callerDisclosure`) tells the room who calls on the
 * `factory` slot, and the broker audits each disclosure. These tests prove
 * lot 3 of the caller disclosure ADR: the message is accepted, its author is
 * the identity the broker authenticated, and its envelope joins the broker's
 * disclosure audit. On a slot no rule covers, the room still refuses to write.
 */
import { vi } from "vitest";
import { DirectTransport } from "@cyanmycelium/mcp-broker-provider";
import { startTestBroker } from "@cyanmycelium/mcp-broker/testing";
import type { ITestBroker } from "@cyanmycelium/mcp-broker/testing";
import { McpClient } from "@cyanmycelium/mcp-core";
import type { McpToolResult } from "@cyanmycelium/mcp-core";
import { StreamableHttpTransport } from "@cyanmycelium/mcp-core/node";
import { CALLER_META_KEY, createRoomServer, Room, ROOM_TOOLS } from "../src/index";
import type { RoomServer } from "../src/index";

const SLOT = "factory";
/** Same room identity, on a slot no disclosure rule covers. */
const UNCOVERED = "lobby";
const IDENTITY = "agent-room";
const RULE = "factory-room";

interface Published {
    readonly room: Room;
    readonly served: RoomServer;
    readonly transport: DirectTransport;
    readonly client: McpClient;
}

let broker: ITestBroker;
let factory: Published;
let lobby: Published;
const auditLines: string[] = [];

/** Publishes a room into `slot` as {@link IDENTITY}, and connects alice to it. */
async function publish(slot: string): Promise<Published> {
    const room = await Room.open({ roles: { architect: ["user:alice"] } });
    const transport = new DirectTransport(broker.providerUrl(slot), { secret: broker.providerSecret(IDENTITY) });
    const served = createRoomServer(room, transport);
    await served.server.start();
    const client = new McpClient({ name: "alice", version: "0" }, new StreamableHttpTransport(broker.mcpUrl(slot), { headers: broker.bearer("alice"), enableGetStream: false }), 10_000);
    await client.connect();
    // The slot answers before the provider is attached; wait until the tools are there.
    for (let i = 0; i < 100 && (await client.listTools()).length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 50));
    return { room, served, transport, client };
}

beforeAll(async () => {
    // The broker writes its authorization audit, disclosures included, to stderr.
    vi.spyOn(console, "error").mockImplementation((line: unknown) => {
        if (typeof line === "string") auditLines.push(line);
    });
    broker = await startTestBroker({
        callers: { alice: { client: "claude-code" } },
        providers: { [IDENTITY]: {} },
        callerDisclosure: [{ id: RULE, provider: IDENTITY, slots: [SLOT] }],
    });
    factory = await publish(SLOT);
    lobby = await publish(UNCOVERED);
});

afterAll(async () => {
    for (const published of [factory, lobby]) {
        published?.client.disconnect();
        published?.transport.close();
        await published?.room.close();
    }
    await broker?.stop();
    vi.restoreAllMocks();
});

function call(on: Published, tool: string, args: Record<string, unknown>, meta?: Record<string, unknown>): Promise<McpToolResult> {
    return on.client.request<McpToolResult>("tools/call", { name: tool, arguments: args, ...(meta ? { _meta: meta } : {}) });
}

/** The disclosure events the broker audited. */
function disclosures(): Record<string, unknown>[] {
    const prefix = "[broker] authorization ";
    return auditLines
        .filter((line) => line.startsWith(`${prefix}{`))
        .map((line) => JSON.parse(line.slice(prefix.length)) as Record<string, unknown>)
        .filter((event) => event.phase === "disclosure");
}

describe("behind mcp-broker", () => {
    test("the slot serves the room's tools", async () => {
        const names = (await factory.client.listTools()).map((tool) => tool.name).sort();
        expect(names).toEqual(Object.values(ROOM_TOOLS).sort());
    });

    test("the room knows who calls: the identity the broker authenticated", async () => {
        const members = await call(factory, ROOM_TOOLS.members, {});
        expect(members.isError ?? false).toBe(false);
        expect(members.structuredContent).toMatchObject({ you: "user:alice" });
    });

    test("a message is accepted, its author verified, and its envelope joins the broker's disclosure audit", async () => {
        const posted = await call(factory, ROOM_TOOLS.post, { body: { text: "hello from alice" } });
        expect(posted.isError ?? false).toBe(false);

        const message = factory.room.read(0).messages.at(-1)!;
        expect(message.body.text).toBe("hello from alice");
        expect(message.envelope.author).toEqual({ id: "user:alice", roles: ["architect"] });

        const trace = message.envelope.trace!;
        expect(trace.disclosure).toBe(RULE);
        expect(trace.correlationId).toMatch(/^corr_/);
        expect(trace.traceId).toMatch(/^[0-9a-f]{32}$/);

        const audited = disclosures().find((event) => event.correlationId === trace.correlationId);
        expect(audited).toMatchObject({
            rule: RULE,
            slot: SLOT,
            provider: IDENTITY,
            subjectIds: ["user:alice", "client:claude-code"],
            method: "tools/call",
            tool: ROOM_TOOLS.post,
            traceId: trace.traceId,
        });
    });

    test("a caller key forged by the client is removed by the broker: the author stays the authenticated one", async () => {
        const head = factory.room.head;
        const forged = { [CALLER_META_KEY]: { correlationId: "x", traceId: "x", subject: { ids: ["user:mallory"] }, disclosure: "forged" } };
        const posted = await call(factory, ROOM_TOOLS.post, { body: { text: "as mallory?" } }, forged);
        expect(posted.isError ?? false).toBe(false);
        const message = factory.room.read(head).messages[0]!;
        expect(message.envelope.author.id).toBe("user:alice");
        expect(message.envelope.trace?.disclosure).toBe(RULE);
    });

    test("on a slot no rule covers, the room reads but refuses to write: not attributable", async () => {
        const members = await call(lobby, ROOM_TOOLS.members, {});
        expect(members.structuredContent).toMatchObject({ you: null });
        const refused = await call(lobby, ROOM_TOOLS.post, { body: { text: "hello" } });
        expect(refused.isError).toBe(true);
        expect(lobby.room.head).toBe(0);
    });
});
