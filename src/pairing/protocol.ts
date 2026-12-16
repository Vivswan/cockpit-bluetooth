// The wire between the page and src/pairing/agent.py: one JSON object per line, each way.
// agent.py reads and writes the same shapes; a change here is a change there.
// Each helper message is defined once as a schema; the types below are derived from them.
//
// The helper registers its Agent1 with bluetoothd only while the page needs it: during a `pair` of ours, and
// while the page holds the opt-in (`set-default` on) that makes this session the default agent. `ready` says
// the helper is up and names bluetoothd's owner; it never means the agent is registered.
//
//   page -> helper                        helper -> page
//   hello {id, capability?}               ready {id, agent_path, unique_name, bluez_owner}: at hello, and again
//                                           whenever bluetoothd's owner returns; bluez_owner null = unavailable
//   pair {id, device}                     paired {id, device} once Device1.Paired or Bonded is true; result or error {id} at the end
//   cancel {id, device}                   result or error {id}; refused once the device is paired
//   set-default {id, on}                  result or error {id} when the standing changed: on, once the agent is the
//                                           default agent; off, once it is unregistered, which waits for a pair of
//                                           ours to end (the agent stays default until then)
//   reply {req, ...}                      request {req, kind, device, incoming, ...}, request-cancelled {req}
//   shutdown                              released (bluetoothd dropped the agent), bluez {owner}, log {level, text}

import * as v from "valibot";

const MAX_PASSKEY = 999_999;
export const PASSKEY_DIGITS = 6;
export const PIN_PATTERN = /^[A-Za-z0-9]{1,16}$/;

const COUNT = v.pipe(v.number(), v.integer(), v.minValue(0));
const PASSKEY = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(MAX_PASSKEY));
const DEADLINE_MS = v.pipe(v.number(), v.integer(), v.minValue(1));
const OWNER = v.nullable(v.string());
const REQUEST_BASE = {
    type: v.literal("request"),
    req: v.string(),
    device: v.string(),
    // True when no Pair of ours is in flight for the device: the other side started it.
    incoming: v.boolean(),
};
const REQUEST_SCHEMA = v.variant("kind", [
    v.object({ ...REQUEST_BASE, kind: v.literal("request-pin"), deadline_ms: DEADLINE_MS }),
    v.object({ ...REQUEST_BASE, kind: v.literal("display-pin"), pin: v.pipe(v.string(), v.minLength(1)) }),
    v.object({ ...REQUEST_BASE, kind: v.literal("request-passkey"), deadline_ms: DEADLINE_MS }),
    v.object({ ...REQUEST_BASE, kind: v.literal("display-passkey"), passkey: PASSKEY, entered: COUNT }),
    v.object({ ...REQUEST_BASE, kind: v.literal("confirm"), passkey: PASSKEY, deadline_ms: DEADLINE_MS }),
    v.object({ ...REQUEST_BASE, kind: v.literal("authorize"), deadline_ms: DEADLINE_MS }),
    v.object({ ...REQUEST_BASE, kind: v.literal("authorize-service"), uuid: v.string(), deadline_ms: DEADLINE_MS }),
]);
const LOG_SCHEMA = v.object({
    type: v.literal("log"),
    level: v.picklist(["debug", "info", "warn", "error"]),
    text: v.string(),
});
const HELPER_MESSAGE_SCHEMA = v.variant("type", [
    v.object({
        type: v.literal("ready"),
        id: v.string(),
        agent_path: v.string(),
        unique_name: v.string(),
        bluez_owner: OWNER,
    }),
    REQUEST_SCHEMA,
    v.object({ type: v.literal("request-cancelled"), req: v.string() }),
    v.object({ type: v.literal("paired"), id: v.string(), device: v.string() }),
    v.object({ type: v.literal("result"), id: v.string() }),
    v.object({ type: v.literal("error"), id: v.string(), name: v.string(), message: v.string() }),
    v.object({ type: v.literal("released") }),
    v.object({ type: v.literal("bluez"), owner: OWNER }),
    LOG_SCHEMA,
]);

/** Helper to page. */
export type HelperMessage = Readonly<v.InferOutput<typeof HELPER_MESSAGE_SCHEMA>>;

/** One Agent1 call relayed to the page; the answerable kinds carry the helper's own deadline. */
export type PairingRequest = Readonly<v.InferOutput<typeof REQUEST_SCHEMA>>;

/** The page's answer to a held request, one shape at a time; a display request takes only `ok: true` (closed). */
export type Reply =
    | { readonly ok: true; readonly reason?: never; readonly pin?: never; readonly passkey?: never }
    | { readonly ok: false; readonly reason: "rejected" | "canceled"; readonly pin?: never; readonly passkey?: never }
    | { readonly ok?: never; readonly reason?: never; readonly pin: string; readonly passkey?: never }
    | { readonly ok?: never; readonly reason?: never; readonly pin?: never; readonly passkey: number };

/** Page to helper. */
export type PageMessage =
    | { readonly type: "hello"; readonly id: string; readonly capability?: string }
    | { readonly type: "pair"; readonly id: string; readonly device: string }
    | { readonly type: "cancel"; readonly id: string; readonly device: string }
    | ({ readonly type: "reply"; readonly req: string } & Reply)
    | { readonly type: "set-default"; readonly id: string; readonly on: boolean }
    | { readonly type: "shutdown" };

function warn(text: string): HelperMessage {
    return { type: "log", level: "warn", text };
}

function typeOf(value: unknown): string | undefined {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return undefined;
    }

    const type = (value as { readonly type?: unknown }).type;

    return typeof type === "string" ? type : undefined;
}

/**
 * Parse one helper line into a message the page can switch on.
 *
 * A line that is not JSON, not a known type, or missing a field becomes a warn log instead of a throw,
 * so one bad line never takes the session down. The text names the type, never the line's content:
 * a PIN or passkey could be in it.
 *
 * @returns the message, or a `log` of level warn describing what could not be read
 */
export function parseLine(text: string): HelperMessage {
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch {
        return warn("helper sent a line that is not JSON");
    }

    const parsed = v.safeParse(HELPER_MESSAGE_SCHEMA, value);
    if (parsed.success) {
        return parsed.output;
    }

    const type = typeOf(value);
    if (type === undefined) {
        return warn("helper sent a message without a type");
    }

    return warn(`helper sent a malformed or unknown message of type "${type}"`);
}

/** Encode one page message as the line the helper reads, newline included. */
export function encode(message: PageMessage): string {
    return `${JSON.stringify(message)}\n`;
}
