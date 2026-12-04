/**
 * `agent-room`: serve a room into a broker slot, or wait for a message.
 *
 *   agent-room serve --broker ws://127.0.0.1:3000 --slot factory --journal ./factory.jsonl [--roles roles.json] [--secret-env VAR]
 *   agent-room wait  --url http://127.0.0.1:3000/factory/mcp --token-env VAR [--after N] [--wake addressed|any] [--timeout SECONDS]
 *
 * Secrets are read from the environment variable named on the command line,
 * never from the command line itself.
 */
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { DirectTransport } from "@cyanmycelium/mcp-broker-provider";
import { McpClient } from "@cyanmycelium/mcp-core";
import { StreamableHttpTransport } from "@cyanmycelium/mcp-core/node";
import { JsonlJournal } from "./journal.js";
import type { RoomMessage } from "./model.js";
import { Room } from "./room.js";
import { createRoomServer, ROOM_TOOLS } from "./server.js";

const USAGE = `agent-room serve --broker <ws url> --slot <name> --journal <file> [--roles <file>] [--secret-env <VAR>]
agent-room wait --url <http url of the slot> --token-env <VAR> [--after <sequence>] [--wake addressed|any] [--timeout <seconds>]

serve  publishes a room into a broker slot, at <broker>/provider/<slot>.
wait   exits 0 with the messages that concern you, one JSON per line,
       or 2 when --timeout runs out. Without --after, waits from your read marker.`;

async function main(argv: string[]): Promise<number> {
    const [command, ...rest] = argv;
    if (command === "serve") return serve(rest);
    if (command === "wait") return wait(rest);
    process.stderr.write(USAGE + "\n");
    return command === undefined || command === "--help" || command === "-h" ? 0 : 64;
}

async function serve(args: string[]): Promise<number> {
    const { values } = parseArgs({
        args,
        options: {
            broker: { type: "string" },
            slot: { type: "string" },
            journal: { type: "string" },
            roles: { type: "string" },
            "secret-env": { type: "string" },
        },
    });
    if (!values.broker || !values.slot || !values.journal) return usage("serve needs --broker, --slot and --journal");

    // DirectTransport pairs with /provider/<slot>; /providers/<slot> would make this a client.
    const url = `${values.broker.replace(/\/+$/, "")}/provider/${encodeURIComponent(values.slot)}`;
    const roles = values.roles ? (JSON.parse(await readFile(values.roles, "utf8")) as Record<string, string[]>) : {};
    const secret = values["secret-env"] ? process.env[values["secret-env"]] : undefined;
    if (values["secret-env"] && !secret) return usage(`${values["secret-env"]} is not set`);

    const room = await Room.open({ journal: new JsonlJournal(values.journal), roles });
    const transport = new DirectTransport(url, secret ? { secret } : {});
    const { server } = createRoomServer(room, transport, { name: `agent-room:${values.slot}` });
    await server.start();
    process.stderr.write(`agent-room: serving ${values.slot} (${room.head} messages) at ${url}\n`);

    await new Promise<void>((resolve) => {
        process.once("SIGINT", resolve);
        process.once("SIGTERM", resolve);
    });
    transport.close();
    await room.close();
    return 0;
}

async function wait(args: string[]): Promise<number> {
    const { values } = parseArgs({
        args,
        options: {
            url: { type: "string" },
            "token-env": { type: "string" },
            after: { type: "string" },
            wake: { type: "string" },
            timeout: { type: "string" },
        },
    });
    if (!values.url || !values["token-env"]) return usage("wait needs --url and --token-env");
    const token = process.env[values["token-env"]];
    if (!token) return usage(`${values["token-env"]} is not set`);
    if (values.wake !== undefined && values.wake !== "addressed" && values.wake !== "any") return usage("--wake is addressed or any");
    const deadline = values.timeout !== undefined ? Date.now() + Number(values.timeout) * 1000 : Infinity;
    if (Number.isNaN(deadline)) return usage("--timeout is a number of seconds");

    const transport = new StreamableHttpTransport(values.url, { headers: { authorization: `Bearer ${token}` }, enableGetStream: false });
    const client = new McpClient({ name: "agent-room-wait", version: "0.1.0" }, transport, 70_000);
    await client.connect();
    try {
        let after: number;
        if (values.after !== undefined) {
            after = Number(values.after);
            if (!Number.isInteger(after) || after < 0) return usage("--after is a sequence, an integer from 0");
        } else {
            const members = toolJson<{ you: string | null; members: { id: string; acknowledged: number }[] }>(await client.callTool(ROOM_TOOLS.members, {}));
            after = members.members.find((member) => member.id === members.you)?.acknowledged ?? 0;
        }
        while (Date.now() < deadline) {
            const timeoutMs = Math.max(0, Math.min(50_000, deadline - Date.now()));
            const result = toolJson<{ messages: RoomMessage[]; cursor: number }>(
                await client.callTool(ROOM_TOOLS.wait, { after, timeoutMs, ...(values.wake ? { wake: values.wake } : {}) })
            );
            if (result.messages.length > 0) {
                for (const message of result.messages) process.stdout.write(JSON.stringify(message) + "\n");
                return 0;
            }
            after = result.cursor;
        }
        return 2;
    } finally {
        client.disconnect();
    }
}

/** The JSON a room tool returned, or an error with the tool's own message. */
function toolJson<T>(result: { content?: { type: string; text?: string }[]; isError?: boolean; structuredContent?: unknown }): T {
    const text = result.content?.find((block) => block.type === "text")?.text ?? "";
    if (result.isError) throw new Error(text || "The room refused the call");
    return (result.structuredContent as T | undefined) ?? (JSON.parse(text) as T);
}

function usage(problem: string): number {
    process.stderr.write(`agent-room: ${problem}\n\n${USAGE}\n`);
    return 64;
}

main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
        process.stderr.write(`agent-room: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exit(1);
    }
);
