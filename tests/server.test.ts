import { LoopbackTransport, McpClient, McpEventsClient } from "@cyanmycelium/mcp-core";
import type { McpToolResult } from "@cyanmycelium/mcp-core";
import { CALLER_META_KEY, createRoomServer, MemoryJournal, Room, ROOM_MESSAGE_EVENT, ROOM_TOOLS } from "../src/index";
import type { RoomServer } from "../src/index";

const TRACE_ID = "0af7651916cd43dd8448eb211c80319c";

/** What the broker writes in `_meta` on a slot where it discloses the caller (mcp-broker 1.16.0). */
function asCaller(id: string, ids: string[] = [id, "group:agents"]): Record<string, unknown> {
    return { [CALLER_META_KEY]: { correlationId: `corr_${id}`, traceId: TRACE_ID, subject: { ids }, disclosure: "test-room" } };
}

let room: Room;
let served: RoomServer;
let client: McpClient;

async function start(protocol: "legacy" | "stateless" = "legacy"): Promise<void> {
    room = await Room.open({ journal: new MemoryJournal(), roles: { reviewer: ["user:bob"] }, limits: { maxWaitMs: 300 } });
    const [serverEnd, clientEnd] = LoopbackTransport.createPair();
    served = createRoomServer(room, serverEnd);
    await served.server.start();
    client = new McpClient({ name: "test", version: "0" }, clientEnd, 5_000, { protocol });
    await client.connect();
}

afterEach(async () => {
    client?.disconnect();
    await served?.server.stop?.();
    await room?.close();
});

async function call(tool: string, args: Record<string, unknown>, caller?: string): Promise<McpToolResult> {
    return client.request<McpToolResult>("tools/call", { name: tool, arguments: args, ...(caller ? { _meta: asCaller(caller) } : {}) });
}

function json<T = Record<string, unknown>>(result: McpToolResult): T {
    expect(result.isError ?? false).toBe(false);
    return result.structuredContent as T;
}

describe("the MCP surface", () => {
    beforeEach(() => start());

    test("lists the six tools, none of which takes an author", async () => {
        const tools = await client.listTools();
        expect(tools.map((tool) => tool.name).sort()).toEqual(Object.values(ROOM_TOOLS).sort());
        for (const tool of tools) {
            const properties = (tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
            expect(Object.keys(properties)).not.toContain("author");
        }
    });

    test("the author is the caller the broker names, never an argument", async () => {
        const posted = json<{ sequence: number }>(await call(ROOM_TOOLS.post, { body: { text: "hello" }, to: ["role:reviewer"] }, "user:alice"));
        expect(posted.sequence).toBe(1);
        const page = json<{ messages: { envelope: { author: { id: string }; audience: string[] } }[] }>(await call(ROOM_TOOLS.read, {}));
        expect(page.messages[0]).toMatchObject({ envelope: { author: { id: "user:alice" }, audience: ["user:bob"] } });
        // P2: the envelope keeps the keys that join the message to the broker's disclosure audit.
        expect(room.read(0).messages[0]!.envelope.trace).toEqual({ correlationId: "corr_user:alice", traceId: TRACE_ID, disclosure: "test-room" });

        const forged = await call(ROOM_TOOLS.post, { body: { text: "as bob" }, author: "user:bob" }, "user:alice");
        expect(forged.isError).toBe(true);
        expect(room.head).toBe(1);
    });

    test("P3: an anonymous caller, or a caller reference without a disclosure, may not write", async () => {
        const anonymousCaller = await client.request<McpToolResult>("tools/call", { name: ROOM_TOOLS.post, arguments: { body: { text: "hi" } }, _meta: asCaller("x", []) });
        expect(anonymousCaller.isError).toBe(true);
        const referenceOnly = { [CALLER_META_KEY]: { ref: "r", correlationId: "c", traceId: TRACE_ID } };
        const notAttributable = await client.request<McpToolResult>("tools/call", { name: ROOM_TOOLS.post, arguments: { body: { text: "hi" } }, _meta: referenceOnly });
        expect(notAttributable.isError).toBe(true);
        expect(room.head).toBe(0);
    });

    test("an unknown caller may read but not write", async () => {
        const refused = await call(ROOM_TOOLS.post, { body: { text: "anonymous" } });
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).toContain("does not know who you are");
        expect((await call(ROOM_TOOLS.ack, { cursor: 0 })).isError).toBe(true);
        expect(json(await call(ROOM_TOOLS.members, {}))).toMatchObject({ you: null, head: 0 });
    });

    test("room_wait wakes on a message for the caller; room_ack and room_members report the marker", async () => {
        const waiting = call(ROOM_TOOLS.wait, { after: 0, timeoutMs: 5_000 }, "user:bob");
        await call(ROOM_TOOLS.post, { body: { text: "not for bob" }, to: ["user:carol"] }, "user:alice");
        await call(ROOM_TOOLS.post, { body: { text: "for reviewers" }, to: ["role:reviewer"] }, "user:alice");
        const woken = json<{ messages: { body: { text: string } }[]; cursor: number; timedOut: boolean }>(await waiting);
        expect(woken).toMatchObject({ cursor: 2, timedOut: false });
        expect(woken.messages.map((m) => m.body.text)).toEqual(["for reviewers"]);

        expect(json(await call(ROOM_TOOLS.ack, { cursor: 2 }, "user:bob"))).toEqual({ acknowledged: 2 });
        const members = json<{ you: string; members: { id: string; acknowledged: number }[] }>(await call(ROOM_TOOLS.members, {}, "user:bob"));
        expect(members.you).toBe("user:bob");
        expect(members.members.find((m) => m.id === "user:bob")?.acknowledged).toBe(2);
    });

    test("a client mistake comes back as a tool error the model can read", async () => {
        const result = await call(ROOM_TOOLS.read, { after: 99 });
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain("Invalid cursor");
    });
});

describe("the room.message event", () => {
    test("its cursors are message sequences, including messages from before the server started", async () => {
        const journal = new MemoryJournal();
        const before = await Room.open({ journal });
        await before.post("user:alice", { body: { text: "old" } });
        await before.close();

        room = await Room.open({ journal: new MemoryJournal(journal.records) });
        const [serverEnd, clientEnd] = LoopbackTransport.createPair();
        served = createRoomServer(room, serverEnd);
        await served.server.start();
        await room.post("user:bob", { body: { text: "new" }, to: ["user:alice"] });
        await room.post("user:carol", { body: { text: "elsewhere" }, to: ["user:bob"] });

        expect(served.events.head).toBe(room.head);
        client = new McpClient({ name: "test", version: "0" }, clientEnd, 5_000, { protocol: "stateless" });
        await client.connect();
        const events = new McpEventsClient(client);

        expect((await events.list()).map((event) => event.name)).toEqual([ROOM_MESSAGE_EVENT]);
        const all = await events.poll(ROOM_MESSAGE_EVENT, {}, "0");
        expect(all.events.map((event) => (event.data["body"] as { text: string }).text)).toEqual(["old", "new", "elsewhere"]);
        expect(all.events.map((event) => event.eventId)).toEqual(room.read(0).messages.map((m) => m.envelope.id));

        const forAlice = await events.poll(ROOM_MESSAGE_EVENT, { participant: "user:alice" }, "1");
        expect(forAlice.events.map((event) => (event.data["body"] as { text: string }).text)).toEqual(["new"]);
        expect(forAlice.cursor).toBe("3");
    });
});

describe("typed messages over MCP", () => {
    beforeEach(() => start());

    test("room_kinds lists the kinds and room_post offers them; a typed act is posted and filtered", async () => {
        const listed = json<{ kinds: { name: string; schema: { type: string } }[] }>(await call(ROOM_TOOLS.kinds, {}));
        expect(listed.kinds.map((kind) => kind.name)).toEqual(["task.assign", "task.status", "plan.proposal", "review.request", "review.result", "decision.request", "decision.result"]);

        const post = (await client.listTools()).find((tool) => tool.name === ROOM_TOOLS.post)!;
        const body = (post.inputSchema as { properties: { body: { properties: { kind: { enum: string[] } } } } }).properties.body;
        expect(body.properties.kind.enum).toContain("task.status");

        await call(ROOM_TOOLS.post, { body: { text: "chat" } }, "user:alice");
        const typed = await call(ROOM_TOOLS.post, { body: { kind: "task.status", text: "T-1 blocked on CI", data: { taskId: "T-1", state: "blocked", blocker: "CI red" } } }, "user:alice");
        expect(typed.isError ?? false).toBe(false);
        const bad = await call(ROOM_TOOLS.post, { body: { kind: "task.status", text: "?", data: { taskId: "T-1", state: "maybe" } } }, "user:alice");
        expect(bad.isError).toBe(true);
        expect(JSON.stringify(bad.content)).toContain("body.data.state must be one of");

        const statuses = json<{ messages: { body: { kind: string; data: { state: string } } }[] }>(await call(ROOM_TOOLS.read, { kinds: ["task.status"] }));
        expect(statuses.messages.map((m) => m.body.data.state)).toEqual(["blocked"]);
    });
});
