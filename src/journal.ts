import { appendFile, mkdir, open, readFile, truncate } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import type { RoomMessage } from "./model.js";

/** One line of a journal. The journal is the room: replaying it rebuilds every state. */
export type JournalRecord =
    | { readonly type: "message"; readonly message: RoomMessage; readonly clientMessageId?: string }
    | { readonly type: "ack"; readonly participant: string; readonly cursor: number; readonly timestamp: string };

/** Where a room keeps what was said. Append only. */
export interface RoomJournal {
    /** Every record, oldest first. Called once, before the first append. */
    load(): Promise<JournalRecord[]>;
    /** Adds one record. Resolves once it is stored. Appends are kept in call order. */
    append(record: JournalRecord): Promise<void>;
    close(): Promise<void>;
}

/** A journal that forgets everything when the process ends: for tests. */
export class MemoryJournal implements RoomJournal {
    private readonly _records: JournalRecord[];

    constructor(records: readonly JournalRecord[] = []) {
        this._records = records.map((record) => structuredClone(record));
    }

    /** What was appended, for a test to inspect or to start another room from. */
    get records(): readonly JournalRecord[] {
        return this._records;
    }

    async load(): Promise<JournalRecord[]> {
        return this._records.map((record) => structuredClone(record));
    }

    async append(record: JournalRecord): Promise<void> {
        this._records.push(structuredClone(record));
    }

    async close(): Promise<void> {}
}

/** Options of {@link JsonlJournal}. */
export interface JsonlJournalOptions {
    /** Flush each record to the disk before the append resolves. @default true */
    readonly sync?: boolean;
}

/**
 * A journal in one file, one JSON record per line, readable and greppable as
 * it is. A last line cut short by a crash is removed from the file on load; a
 * malformed line anywhere else stops the load, since the room would otherwise
 * lose part of its history without saying so.
 */
export class JsonlJournal implements RoomJournal {
    private readonly _path: string;
    private readonly _sync: boolean;
    private _handle: FileHandle | undefined;
    private _tail: Promise<void> = Promise.resolve();

    constructor(path: string, options: JsonlJournalOptions = {}) {
        this._path = path;
        this._sync = options.sync ?? true;
    }

    get path(): string {
        return this._path;
    }

    async load(): Promise<JournalRecord[]> {
        let text: string;
        try {
            text = await readFile(this._path, "utf8");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
            throw error;
        }
        // A crash can leave the last line without its newline. A complete record
        // gets its newline; a record cut short is removed from the file, so that
        // the next append does not run into it.
        const end = text.lastIndexOf("\n") + 1;
        if (end < text.length) {
            if (isJson(text.slice(end))) {
                await appendFile(this._path, "\n");
                text += "\n";
            } else {
                text = text.slice(0, end);
                await truncate(this._path, Buffer.byteLength(text, "utf8"));
            }
        }
        const lines = text.split("\n");
        const records: JournalRecord[] = [];
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i]!.trim();
            if (line.length === 0) continue;
            try {
                records.push(JSON.parse(line) as JournalRecord);
            } catch {
                throw new Error(`${this._path}: line ${i + 1} is not a JSON record`);
            }
        }
        return records;
    }

    append(record: JournalRecord): Promise<void> {
        const line = JSON.stringify(record) + "\n";
        const write = this._tail.then(async () => {
            if (!this._handle) {
                await mkdir(dirname(this._path), { recursive: true });
                this._handle = await open(this._path, "a");
            }
            await this._handle.write(line);
            if (this._sync) await this._handle.datasync();
        });
        // A failed write fails its own append, not the ones after it.
        this._tail = write.catch(() => undefined);
        return write;
    }

    async close(): Promise<void> {
        await this._tail;
        await this._handle?.close();
        this._handle = undefined;
    }
}

function isJson(text: string): boolean {
    try {
        JSON.parse(text);
        return true;
    } catch {
        return false;
    }
}
