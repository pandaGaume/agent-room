/**
 * The room behind a real broker (`startTestBroker`): published into a slot by
 * DirectTransport, called over Streamable HTTP by an authenticated caller.
 *
 * Broker 1.15.0 does not disclose the caller to a provider yet (lot 1 of the
 * ADR). These tests pin down what holds until it does: the room is reachable
 * and readable, refuses to write, and a client cannot forge the caller key,
 * because the broker removes it before forwarding.
 */
import { DirectTransport } from "@cyanmycelium/mcp-broker-provider";
import { startTestBroker } from "@cyanmycelium/mcp-broker/testing";
import type { ITestBroker } from "@cyanmycelium/mcp-broker/testing";
import { McpClient } from "@cyanmycelium/mcp-core";
import type { McpToolResult } from "@cyanmycelium/mcp-core";
import { StreamableHttpTransport } from "@cyanmycelium/mcp-core/node";
import { CALLER_META_KEY, createRoomServer, Room, ROOM_TOOLS } from "../src/index";
import type { RoomServer } from "../src/index";

const SLOT = "factory";

let broker: ITestBroker;
let room: Room;
let served: RoomServer;
let transport: DirectTransport;
let client: McpClient;

beforeAll(async () => {
    broker = await startTestBroker({ callers: { alice: {} } });
    room = await Room.open({ roles: { architect: ["user:alice"] } });
    transport = new DirectTransport(broker.providerUrl(SLOT));
    served = createRoomServer(room, transport);
    await served.server.start();

    client = new McpClient({ name: "alice", version: "0" }, new StreamableHttpTransport(broker.mcpUrl(SLOT), { headers: broker.bearer("alice"), enableGetStream: false }), 10_000);
    await client.connect();
    // The slot answers before the provider is attached; wait until the tools are there.
    for (let i = 0; i < 100 && (await client.listTools()).length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 50));
});

afterAll(async () => {
    client?.disconnect();
    transport?.close();
    await room?.close();
    await broker?.stop();
});

function call(tool: string, args: Record<string, unknown>, meta?: Record<string, unknown>): Promise<McpToolResult> {
    return client.request<McpToolResult>("tools/call", { name: tool, arguments: args, ...(meta ? { _meta: meta } : {}) });
}

describe("behind mcp-broker", () => {
    test("the slot serves the room's tools", async () => {
        const names = (await client.listTools()).map((tool) => tool.name).sort();
        expect(names).toEqual(Object.values(ROOM_TOOLS).sort());
    });

    test("an authenticated caller can read, and the room does not know who it is yet", async () => {
        const members = await call(ROOM_TOOLS.members, {});
        expect(members.isError ?? false).toBe(false);
        expect(members.structuredContent).toMatchObject({ you: null, head: 0 });
        expect((await call(ROOM_TOOLS.read, {})).isError ?? false).toBe(false);
    });

    test("so it refuses to write: the room fails closed", async () => {
        const refused = await call(ROOM_TOOLS.post, { body: { text: "hello" } });
        expect(refused.isError).toBe(true);
        expect(room.head).toBe(0);
    });

    test("a caller key forged by the client is removed by the broker", async () => {
        const forged = { [CALLER_META_KEY]: { ref: "x", correlationId: "x", traceId: "x", subject: { ids: ["user:mallory"] } } };
        const refused = await call(ROOM_TOOLS.post, { body: { text: "as mallory" } }, forged);
        expect(refused.isError).toBe(true);
        expect(room.head).toBe(0);
    });
});
