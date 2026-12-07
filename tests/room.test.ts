import { BUILTIN_KINDS, MemoryJournal, Room, RoomError } from "../src/index";
import type { RoomKind, RoomPostInput } from "../src/index";

const ALICE = "user:alice";
const BOB = "user:bob";
const CAROL = "user:carol";

async function openRoom(journal = new MemoryJournal(), kinds?: readonly RoomKind[]): Promise<Room> {
    let id = 0;
    return Room.open({
        journal,
        roles: { architect: [BOB], reviewer: [BOB, CAROL] },
        ...(kinds ? { kinds } : {}),
        now: () => Date.UTC(2026, 11, 4, 12, 0, 0),
        newId: () => `m${++id}`,
        limits: { maxTextLength: 100, maxWaitMs: 200 },
    });
}

/** A free-discussion post. */
const say = (text: string, envelope: Omit<RoomPostInput, "body"> = {}): RoomPostInput => ({ body: { text }, ...envelope });

describe("posting", () => {
    test("keeps the trace the broker gave, only its own fields, and refuses one without its keys", async () => {
        const room = await openRoom();
        const trace = { correlationId: "corr_1", traceId: "0af7651916cd43dd8448eb211c80319c", disclosure: "factory-room" };
        const { message } = await room.post(ALICE, say("hello"), { ...trace, extra: "dropped" } as never);
        expect(message.envelope.trace).toEqual(trace);
        // The author's own correlationId stays apart from the broker's.
        const reply = await room.post(BOB, say("answer", { correlationId: "task-7" }), { correlationId: "corr_2", disclosure: "factory-room" });
        expect(reply.message.envelope).toMatchObject({ correlationId: "task-7", trace: { correlationId: "corr_2", disclosure: "factory-room" } });
        expect((await room.post(ALICE, say("no trace"))).message.envelope.trace).toBeUndefined();
        await expect(room.post(ALICE, say("bad"), { correlationId: "corr_3" } as never)).rejects.toThrow("A trace needs a correlationId and a disclosure");
        expect(room.head).toBe(3);
    });

    test("the room sets the envelope: id, sequence, time, author with roles, audience", async () => {
        const room = await openRoom();
        const first = await room.post(ALICE, say("hello"));
        const second = await room.post(BOB, { body: { text: "review this", refs: ["https://github.com/o/r/pull/1"] }, to: ["role:reviewer", ALICE] });

        expect(first.message).toEqual({
            envelope: { id: "m1", sequence: 1, timestamp: "2026-12-04T12:00:00.000Z", author: { id: ALICE, roles: [] } },
            body: { text: "hello" },
        });
        expect(second.message).toEqual({
            envelope: {
                id: "m2",
                sequence: 2,
                timestamp: "2026-12-04T12:00:00.000Z",
                author: { id: BOB, roles: ["architect", "reviewer"] },
                to: ["role:reviewer", ALICE],
                audience: [BOB, CAROL, ALICE],
            },
            body: { text: "review this", refs: ["https://github.com/o/r/pull/1"] },
        });
        expect(room.head).toBe(2);
    });

    test("an author, or any field of the envelope the room sets, is refused from the client", async () => {
        const room = await openRoom();
        await expect(room.post(ALICE, { ...say("hi"), author: BOB } as never)).rejects.toThrow("Unknown field: author");
        await expect(room.post(ALICE, { ...say("hi"), sequence: 9 } as never)).rejects.toThrow(RoomError);
        await expect(room.post(ALICE, { body: { text: "hi", author: BOB } } as never)).rejects.toThrow("Unknown field: body.author");
        await expect(room.post(ALICE, { text: "flat" } as never)).rejects.toThrow("Unknown field: text");
        expect(room.head).toBe(0);
    });

    test("bad input is refused with a reason", async () => {
        const room = await openRoom();
        await expect(room.post(ALICE, say("   "))).rejects.toThrow("non-empty");
        await expect(room.post(ALICE, say("x".repeat(101)))).rejects.toThrow("longer than 100");
        await expect(room.post(ALICE, say("hi", { to: ["role:nobody"] }))).rejects.toThrow("Unknown role: nobody");
        await expect(room.post(ALICE, say("hi", { to: [] }))).rejects.toThrow("list of 1");
        await expect(room.post(ALICE, say("hi", { replyTo: "m404" }))).rejects.toThrow("replyTo names no message");
        await expect(room.post(ALICE, {} as never)).rejects.toThrow("body must be an object");
        await expect(room.post("", say("hi"))).rejects.toThrow("needs an author");
    });

    test("a retry with the same clientMessageId returns the first message", async () => {
        const room = await openRoom();
        const first = await room.post(ALICE, say("plan v1", { clientMessageId: "k1" }));
        const retry = await room.post(ALICE, say("plan v1", { clientMessageId: "k1" }));
        expect(retry).toEqual({ message: first.message, duplicate: true });
        expect(room.head).toBe(1);

        await expect(room.post(ALICE, say("plan v2", { clientMessageId: "k1" }))).rejects.toThrow("already used");
        // The key belongs to its author: another author may use it.
        expect((await room.post(BOB, say("plan v1", { clientMessageId: "k1" }))).duplicate).toBe(false);
    });

    test("concurrent posts keep a total order without gaps", async () => {
        const room = await openRoom();
        const results = await Promise.all(Array.from({ length: 20 }, (_, i) => room.post(i % 2 ? ALICE : BOB, say(`n${i}`))));
        expect(results.map((result) => result.message.envelope.sequence)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    });
});

describe("typed messages", () => {
    test("a known kind with valid data is stored with its summary", async () => {
        const room = await openRoom();
        const { message } = await room.post(BOB, {
            body: { kind: "task.assign", text: "Alice: add the disclosure option", data: { taskId: "T-1", title: "callerDisclosure in the security file", dependsOn: ["T-0"] } },
            to: [ALICE],
        });
        expect(message.body).toEqual({
            kind: "task.assign",
            text: "Alice: add the disclosure option",
            data: { taskId: "T-1", title: "callerDisclosure in the security file", dependsOn: ["T-0"] },
        });
    });

    test("data must fit the schema of its kind, and needs a kind", async () => {
        const room = await openRoom();
        await expect(room.post(ALICE, { body: { kind: "task.status", text: "done", data: { taskId: "T-1", state: "finished" } } })).rejects.toThrow(
            'body.data.state must be one of "accepted", "in_progress", "blocked", "done", "failed", "cancelled"'
        );
        await expect(room.post(ALICE, { body: { kind: "task.status", text: "done", data: { state: "done", extra: 1 } } })).rejects.toThrow(
            "body.data.taskId is required; body.data.extra is not allowed"
        );
        await expect(room.post(ALICE, { body: { kind: "task.status", text: "done" } })).rejects.toThrow("needs body.data");
        await expect(room.post(ALICE, { body: { text: "x", data: { a: 1 } } })).rejects.toThrow("needs a body.kind");
        await expect(room.post(ALICE, { body: { kind: "gossip", text: "x", data: {} } })).rejects.toThrow("Unknown kind: gossip");
        expect(room.head).toBe(0);
    });

    test("decision requests need at least two well-formed choices", async () => {
        const room = await openRoom();
        const ask = (choices: unknown) => room.post(BOB, { body: { kind: "decision.request", text: "Release 1.16.0?", data: { decisionId: "D-1", question: "Release?", choices } } });
        await expect(ask([{ id: "yes", label: "Release" }])).rejects.toThrow("at least 2 items");
        await expect(ask([{ id: "yes", label: "Release" }, { id: "no" }])).rejects.toThrow("body.data.choices[1].label is required");
        expect((await ask([{ id: "yes", label: "Release" }, { id: "no", label: "Wait" }])).message.envelope.sequence).toBe(1);
    });

    test("an operator adds kinds; a schema the room cannot check is refused at start", async () => {
        const deploy: RoomKind = {
            name: "deploy.request",
            description: "Ask to deploy a build to an environment.",
            schema: { type: "object", properties: { build: { type: "string" }, env: { type: "string", enum: ["staging"] } }, required: ["build", "env"], additionalProperties: false },
        };
        const room = await openRoom(new MemoryJournal(), [...BUILTIN_KINDS, deploy]);
        expect(room.kinds.map((kind) => kind.name)).toContain("deploy.request");
        await expect(room.post(ALICE, { body: { kind: "deploy.request", text: "prod please", data: { build: "b1", env: "prod" } } })).rejects.toThrow('must be one of "staging"');

        const unsupported = { ...deploy, name: "x.y", schema: { ...deploy.schema, pattern: "^a" } } as unknown as RoomKind;
        await expect(openRoom(new MemoryJournal(), [unsupported])).rejects.toThrow("unsupported keyword pattern");
        await expect(openRoom(new MemoryJournal(), [deploy, deploy])).rejects.toThrow("defined twice");
    });

    test("reads and waits filter by kind; an empty string stands for free discussion", async () => {
        const room = await openRoom();
        await room.post(ALICE, say("chat"));
        await room.post(BOB, { body: { kind: "task.status", text: "T-1 done", data: { taskId: "T-1", state: "done" } } });
        await room.post(ALICE, say("more chat"));
        expect(room.read(0, 10, { kinds: ["task.status"] }).messages.map((m) => m.body.text)).toEqual(["T-1 done"]);
        expect(room.read(0, 10, { kinds: [""] }).messages.map((m) => m.body.text)).toEqual(["chat", "more chat"]);

        const statuses = room.wait(3, 1_000, { participant: CAROL, kinds: ["task.status"] });
        await room.post(ALICE, say("noise"));
        await room.post(BOB, { body: { kind: "task.status", text: "T-2 blocked", data: { taskId: "T-2", state: "blocked", blocker: "CI" } } });
        expect((await statuses).messages.map((m) => m.body.text)).toEqual(["T-2 blocked"]);
    });
});

describe("reading", () => {
    test("pages follow the sequence from a cursor", async () => {
        const room = await openRoom();
        for (let i = 1; i <= 5; i++) await room.post(ALICE, say(`n${i}`));
        const page = room.read(1, 2);
        expect(page.messages.map((m) => m.envelope.sequence)).toEqual([2, 3]);
        expect(page).toMatchObject({ cursor: 3, hasMore: true });
        expect(room.read(page.cursor, 10)).toMatchObject({ cursor: 5, hasMore: false });
        expect(room.read(5)).toEqual({ messages: [], cursor: 5, hasMore: false });
        expect(() => room.read(6)).toThrow("Invalid cursor");
    });
});

describe("waiting", () => {
    test("resolves at once when a message after the cursor concerns the participant", async () => {
        const room = await openRoom();
        await room.post(BOB, say("to alice", { to: [ALICE] }));
        const result = await room.wait(0, 1_000, { participant: ALICE });
        expect(result).toMatchObject({ cursor: 1, timedOut: false });
        expect(result.messages).toHaveLength(1);
    });

    test("wakes on a later message addressed to the participant, or to the whole room", async () => {
        const room = await openRoom();
        const toAlice = room.wait(0, 1_000, { participant: ALICE });
        await room.post(BOB, say("to carol", { to: [CAROL] }));
        await room.post(BOB, say("to alice", { to: [ALICE] }));
        expect((await toAlice).messages.map((m) => m.body.text)).toEqual(["to alice"]);

        const broadcast = room.wait(room.head, 1_000, { participant: ALICE });
        await room.post(CAROL, say("everyone"));
        expect((await broadcast).messages.map((m) => m.body.text)).toEqual(["everyone"]);
    });

    test("a participant's own messages never wake it; a role addresses its members", async () => {
        const room = await openRoom();
        const reviewer = room.wait(0, 1_000, { participant: CAROL });
        await room.post(CAROL, say("my own"));
        await room.post(ALICE, say("reviewers please", { to: ["role:reviewer"] }));
        expect((await reviewer).messages.map((m) => m.body.text)).toEqual(["reviewers please"]);
    });

    test("times out empty, within the room's cap, and stops on abort", async () => {
        const room = await openRoom();
        const started = Date.now();
        expect(await room.wait(0, 60_000, { participant: ALICE })).toEqual({ messages: [], cursor: 0, timedOut: true });
        expect(Date.now() - started).toBeLessThan(2_000);

        const abort = new AbortController();
        const waiting = room.wait(0, 10_000, { participant: ALICE, signal: abort.signal });
        abort.abort();
        expect((await waiting).timedOut).toBe(true);
    });
});

describe("read markers and members", () => {
    test("a marker only moves forward and shows in the member list", async () => {
        const room = await openRoom();
        await room.post(ALICE, say("one"));
        await room.post(BOB, say("two"));
        expect(await room.ack(CAROL, 2)).toBe(2);
        expect(await room.ack(CAROL, 1)).toBe(2);
        await expect(room.ack(CAROL, 3)).rejects.toThrow("Invalid cursor");

        expect(room.members()).toEqual([
            { id: ALICE, roles: [], lastPosted: 1, acknowledged: 0 },
            { id: BOB, roles: ["architect", "reviewer"], lastPosted: 2, acknowledged: 0 },
            { id: CAROL, roles: ["reviewer"], lastPosted: 0, acknowledged: 2 },
        ]);
    });
});

describe("the journal is the room", () => {
    test("a room reopened from its journal has the same messages, keys and markers", async () => {
        const journal = new MemoryJournal();
        const room = await openRoom(journal);
        await room.post(ALICE, say("one", { clientMessageId: "k" }));
        await room.post(BOB, { body: { kind: "task.status", text: "T-1 done", data: { taskId: "T-1", state: "done" } }, to: [ALICE] });
        await room.ack(ALICE, 2);
        await room.close();

        const again = await openRoom(new MemoryJournal(journal.records));
        expect(again.head).toBe(2);
        expect(again.read(0).messages).toEqual(room.read(0).messages);
        expect(again.acknowledged(ALICE)).toBe(2);
        expect((await again.post(ALICE, say("one", { clientMessageId: "k" }))).duplicate).toBe(true);
    });

    test("a journal out of order is refused rather than silently repaired", async () => {
        const journal = new MemoryJournal();
        const room = await openRoom(journal);
        await room.post(ALICE, say("one"));
        await room.post(ALICE, say("two"));
        const [first, second] = journal.records;
        await expect(openRoom(new MemoryJournal([second!, first!]))).rejects.toThrow("out of order");
    });

    test("a closed room refuses work and ends pending waits", async () => {
        const room = await openRoom();
        const waiting = room.wait(0, 10_000, { participant: ALICE });
        await room.close();
        expect((await waiting).messages).toEqual([]);
        await expect(room.post(ALICE, say("late"))).rejects.toThrow("closed");
    });
});
