import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlJournal, Room } from "../src/index";

let dir: string;
beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agent-room-"));
});
afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
});

describe("JsonlJournal", () => {
    test("keeps a message's trace across a reopen", async () => {
        const path = join(dir, "trace.jsonl");
        const trace = { correlationId: "corr_1", traceId: "0af7651916cd43dd8448eb211c80319c", disclosure: "factory-room" };
        const first = await Room.open({ journal: new JsonlJournal(path, { sync: false }) });
        await first.post("user:alice", { body: { text: "traced" } }, trace);
        await first.close();
        const second = await Room.open({ journal: new JsonlJournal(path, { sync: false }) });
        expect(second.read(0).messages[0]!.envelope.trace).toEqual(trace);
        await second.close();
    });

    test("a missing file is an empty room; records are lines of JSON", async () => {
        const path = join(dir, "nested", "room.jsonl");
        const room = await Room.open({ journal: new JsonlJournal(path) });
        expect(room.head).toBe(0);
        await room.post("user:alice", { body: { text: "hello" } });
        await room.ack("user:alice", 1);
        await room.close();

        const lines = (await readFile(path, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
        expect(lines.map((line) => line.type)).toEqual(["message", "ack"]);
        expect(lines[0].message).toMatchObject({ envelope: { sequence: 1, author: { id: "user:alice" } }, body: { text: "hello" } });
    });

    test("a room survives a restart", async () => {
        const path = join(dir, "room.jsonl");
        const first = await Room.open({ journal: new JsonlJournal(path, { sync: false }) });
        await first.post("user:alice", { body: { text: "one" } });
        await first.post("user:bob", { body: { text: "two" }, to: ["user:alice"] });
        await first.close();

        const second = await Room.open({ journal: new JsonlJournal(path, { sync: false }) });
        expect(second.read(0).messages.map((m) => m.body.text)).toEqual(["one", "two"]);
        expect((await second.post("user:carol", { body: { text: "three" } })).message.envelope.sequence).toBe(3);
        await second.close();
    });

    test("a last line cut short by a crash is ignored, and the next record starts on its own line", async () => {
        const path = join(dir, "room.jsonl");
        const room = await Room.open({ journal: new JsonlJournal(path, { sync: false }) });
        await room.post("user:alice", { body: { text: "kept" } });
        await room.close();
        await appendFile(path, '{"type":"message","mess');

        const reopened = await Room.open({ journal: new JsonlJournal(path, { sync: false }) });
        expect(reopened.head).toBe(1);
        await reopened.post("user:alice", { body: { text: "after the crash" } });
        await reopened.close();

        const again = await Room.open({ journal: new JsonlJournal(path, { sync: false }) });
        expect(again.read(0).messages.map((m) => m.body.text)).toEqual(["kept", "after the crash"]);
        await again.close();
    });

    test("a malformed line in the middle stops the load", async () => {
        const path = join(dir, "room.jsonl");
        await writeFile(path, 'not json\n{"type":"ack","participant":"a","cursor":0,"timestamp":"x"}\n');
        await expect(Room.open({ journal: new JsonlJournal(path) })).rejects.toThrow("line 1 is not a JSON record");
    });
});
