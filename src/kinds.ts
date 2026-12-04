/**
 * Typed messages. A message may carry a `kind` and a `data` object that the
 * schema of that kind validates: the acts that drive the work (assign a task,
 * report its state, ask for a review or a decision) become data a program can
 * act on, while `text` stays the readable summary. A message without a kind is
 * free discussion.
 *
 * The schemas use a small subset of JSON Schema, checked by {@link checkSchema}
 * without any dependency: `type` (object, string, integer, number, boolean,
 * array), `properties`, `required`, `additionalProperties: false`, `enum`,
 * `items`, `minLength`, `maxLength`, `minimum`, `maximum`, `minItems`,
 * `maxItems`. A room refuses a kind whose schema uses anything else.
 */

/** A kind of message: its name, what it is for, and the schema of its `data`. */
export interface RoomKind {
    /** Dotted, lower case: `task.assign`. */
    readonly name: string;
    readonly description: string;
    readonly schema: RoomSchema;
}

/** The JSON Schema subset a kind may use. */
export interface RoomSchema {
    readonly type: "object" | "string" | "integer" | "number" | "boolean" | "array";
    readonly description?: string;
    readonly properties?: Readonly<Record<string, RoomSchema>>;
    readonly required?: readonly string[];
    readonly additionalProperties?: false;
    readonly enum?: readonly (string | number)[];
    readonly items?: RoomSchema;
    readonly minLength?: number;
    readonly maxLength?: number;
    readonly minimum?: number;
    readonly maximum?: number;
    readonly minItems?: number;
    readonly maxItems?: number;
}

const KNOWN_KEYWORDS = new Set(["type", "description", "properties", "required", "additionalProperties", "enum", "items", "minLength", "maxLength", "minimum", "maximum", "minItems", "maxItems"]);

/** The problems of a schema itself, empty when the room can check data against it. */
export function schemaProblems(schema: unknown, path = "schema"): string[] {
    if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return [`${path} is not an object`];
    const problems: string[] = [];
    const s = schema as Record<string, unknown>;
    for (const key of Object.keys(s)) if (!KNOWN_KEYWORDS.has(key)) problems.push(`${path}: unsupported keyword ${key}`);
    if (!["object", "string", "integer", "number", "boolean", "array"].includes(s["type"] as string)) problems.push(`${path}: unsupported type ${String(s["type"])}`);
    if (s["additionalProperties"] !== undefined && s["additionalProperties"] !== false) problems.push(`${path}: additionalProperties may only be false`);
    if (s["properties"] !== undefined) {
        if (typeof s["properties"] !== "object" || s["properties"] === null) problems.push(`${path}.properties is not an object`);
        else for (const [name, sub] of Object.entries(s["properties"])) problems.push(...schemaProblems(sub, `${path}.properties.${name}`));
    }
    if (s["items"] !== undefined) problems.push(...schemaProblems(s["items"], `${path}.items`));
    return problems;
}

/** The problems of `value` against `schema`, empty when it conforms. */
export function checkSchema(schema: RoomSchema, value: unknown, path = "data"): string[] {
    const problems: string[] = [];
    switch (schema.type) {
        case "object": {
            if (typeof value !== "object" || value === null || Array.isArray(value)) return [`${path} must be an object`];
            const record = value as Record<string, unknown>;
            for (const name of schema.required ?? []) if (record[name] === undefined) problems.push(`${path}.${name} is required`);
            for (const [name, item] of Object.entries(record)) {
                const sub = schema.properties?.[name];
                if (sub) problems.push(...checkSchema(sub, item, `${path}.${name}`));
                else if (schema.additionalProperties === false) problems.push(`${path}.${name} is not allowed`);
            }
            return problems;
        }
        case "array": {
            if (!Array.isArray(value)) return [`${path} must be an array`];
            if (schema.minItems !== undefined && value.length < schema.minItems) problems.push(`${path} needs at least ${schema.minItems} items`);
            if (schema.maxItems !== undefined && value.length > schema.maxItems) problems.push(`${path} allows at most ${schema.maxItems} items`);
            if (schema.items) value.forEach((item, i) => problems.push(...checkSchema(schema.items!, item, `${path}[${i}]`)));
            return problems;
        }
        case "string": {
            if (typeof value !== "string") return [`${path} must be a string`];
            if (schema.minLength !== undefined && value.length < schema.minLength) problems.push(`${path} needs at least ${schema.minLength} characters`);
            if (schema.maxLength !== undefined && value.length > schema.maxLength) problems.push(`${path} allows at most ${schema.maxLength} characters`);
            break;
        }
        case "integer":
        case "number": {
            if (typeof value !== "number" || !Number.isFinite(value) || (schema.type === "integer" && !Number.isInteger(value))) return [`${path} must be ${schema.type === "integer" ? "an integer" : "a number"}`];
            if (schema.minimum !== undefined && value < schema.minimum) problems.push(`${path} must be at least ${schema.minimum}`);
            if (schema.maximum !== undefined && value > schema.maximum) problems.push(`${path} must be at most ${schema.maximum}`);
            break;
        }
        case "boolean":
            if (typeof value !== "boolean") return [`${path} must be a boolean`];
            break;
    }
    if (schema.enum && !schema.enum.includes(value as string | number)) problems.push(`${path} must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}`);
    return problems;
}

// ---------------------------------------------------------------------------
// The kinds every room knows
// ---------------------------------------------------------------------------

const id = (description: string): RoomSchema => ({ type: "string", minLength: 1, maxLength: 200, description });
const line = (description: string, maxLength = 2_000): RoomSchema => ({ type: "string", minLength: 1, maxLength, description });
const lines = (description: string): RoomSchema => ({ type: "array", maxItems: 64, items: { type: "string", minLength: 1, maxLength: 2_000 }, description });
const refs = (description: string): RoomSchema => ({ type: "array", maxItems: 64, items: { type: "string", minLength: 1, maxLength: 512 }, description });

/**
 * The kinds every room knows. They type acts; none of them grants anything:
 * a `decision.result` records an answer, it does not authorize what it answers.
 */
export const BUILTIN_KINDS: readonly RoomKind[] = Object.freeze<RoomKind[]>([
    {
        name: "task.assign",
        description: "Give a bounded task to a participant or a role (address it with `to`).",
        schema: {
            type: "object",
            properties: {
                taskId: id("Stable id of the task, reused by every task.status about it."),
                title: line("What to do, in one line.", 200),
                scope: line("What the task may touch, and what it must not."),
                dependsOn: { type: "array", maxItems: 64, items: id("A taskId."), description: "Tasks that must be done first." },
                acceptance: lines("What makes the task done."),
                refs: refs("The plan, issue or files the task comes from."),
            },
            required: ["taskId", "title"],
            additionalProperties: false,
        },
    },
    {
        name: "task.status",
        description: "Report the state of a task: accepted, in progress, blocked, done, failed or cancelled.",
        schema: {
            type: "object",
            properties: {
                taskId: id("The task, as task.assign named it."),
                state: { type: "string", enum: ["accepted", "in_progress", "blocked", "done", "failed", "cancelled"] },
                blocker: line("What blocks it, when blocked."),
                evidence: refs("What shows the state: commit, pull request, CI run, test report."),
            },
            required: ["taskId", "state"],
            additionalProperties: false,
        },
    },
    {
        name: "plan.proposal",
        description: "Propose a plan, or a new version of one, for review and approval.",
        schema: {
            type: "object",
            properties: {
                planId: id("Stable id of the plan."),
                version: { type: "integer", minimum: 1, description: "Grows with each revision." },
                fingerprint: line("A hash of the plan's document, so that an approval names exactly this version.", 200),
                steps: lines("The steps or lots, in order."),
                refs: refs("Where the plan's document lives."),
            },
            required: ["planId", "version", "steps"],
            additionalProperties: false,
        },
    },
    {
        name: "review.request",
        description: "Ask for a review of an artifact.",
        schema: {
            type: "object",
            properties: {
                target: line("What to review: a pull request, a commit, a document.", 512),
                focus: lines("What to look at first."),
            },
            required: ["target"],
            additionalProperties: false,
        },
    },
    {
        name: "review.result",
        description: "Answer a review request.",
        schema: {
            type: "object",
            properties: {
                target: line("What was reviewed, as review.request named it.", 512),
                verdict: { type: "string", enum: ["approve", "changes", "reject"] },
                findings: lines("What was found, most important first."),
            },
            required: ["target", "verdict"],
            additionalProperties: false,
        },
    },
    {
        name: "decision.request",
        description: "Ask a participant or a role to decide between choices. The answer comes as decision.result.",
        schema: {
            type: "object",
            properties: {
                decisionId: id("Stable id of the decision."),
                question: line("What is to be decided."),
                choices: {
                    type: "array",
                    minItems: 2,
                    maxItems: 16,
                    items: {
                        type: "object",
                        properties: { id: id("The choice's id."), label: line("What the choice means.", 500) },
                        required: ["id", "label"],
                        additionalProperties: false,
                    },
                },
                impact: line("What follows from the decision."),
                fingerprint: line("A hash of what is decided upon (a plan version, a release).", 200),
                expiresAt: line("ISO 8601: after this, the question no longer stands.", 40),
            },
            required: ["decisionId", "question", "choices"],
            additionalProperties: false,
        },
    },
    {
        name: "decision.result",
        description: "Answer a decision request. Records the answer; grants nothing by itself.",
        schema: {
            type: "object",
            properties: {
                decisionId: id("The decision, as decision.request named it."),
                choice: id("The id of the choice made."),
                reason: line("Why."),
            },
            required: ["decisionId", "choice"],
            additionalProperties: false,
        },
    },
]);

/** Checks a set of kinds: names, duplicates, schemas. Throws on the first set of problems. */
export function kindRegistry(kinds: readonly RoomKind[]): ReadonlyMap<string, RoomKind> {
    const registry = new Map<string, RoomKind>();
    const problems: string[] = [];
    for (const kind of kinds) {
        if (!/^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)*$/.test(kind.name) || kind.name.length > 64) problems.push(`invalid kind name ${JSON.stringify(kind.name)}`);
        if (registry.has(kind.name)) problems.push(`kind ${kind.name} is defined twice`);
        if (kind.schema?.type !== "object") problems.push(`kind ${kind.name}: data must be an object schema`);
        problems.push(...schemaProblems(kind.schema, `kind ${kind.name}`));
        registry.set(kind.name, kind);
    }
    if (problems.length > 0) throw new Error(`Invalid room kinds: ${problems.join("; ")}`);
    return registry;
}
