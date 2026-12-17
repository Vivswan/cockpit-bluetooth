// The parser must read what src/pairing/agent.py writes and write what it reads: the sample lines below
// are the shapes test/unit/pairing/test_agent.py pins on the helper, so the two files drift together.
// The properties mirror test/unit/pairing/test_properties.py: their vocabulary is written out by hand from the
// schema's shapes, never read from protocol.ts, so a schema that drops a kind or moves a bound fails here.

import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import * as v from "valibot";

import { encode, type HelperMessage, type PageMessage, parseLine } from "../../../src/pairing/protocol";
import { fuzz } from "../fuzz";

const DEVICE = "/org/bluez/hci0/dev_00_11_22_33_44_03";
const HID_UUID = "00001124-0000-1000-8000-00805f9b34fb";
// Bluetooth passkeys are six decimal digits, 0 to 999999, by the Core Specification: the test's own ceiling.
const MAX_PASSKEY = 999_999;
// The helper message types and the kinds under `request`, the test's own lists; a line with any other is no message.
const MESSAGE_TYPES = [
    "ready",
    "request",
    "request-cancelled",
    "paired",
    "result",
    "error",
    "released",
    "bluez",
    "log",
] as const;
const REQUEST_KINDS = [
    "request-pin",
    "display-pin",
    "request-passkey",
    "display-passkey",
    "confirm",
    "authorize",
    "authorize-service",
] as const;
// The page types src/pairing/agent.py has a handler for; a type the union gains fails to compile here until the
// helper reads it. The helper answers a reply by its `req`, shutdown by nothing, and every other message by its `id`.
const PAGE_TYPES: Readonly<Record<PageMessage["type"], true>> = {
    hello: true,
    pair: true,
    cancel: true,
    reply: true,
    "set-default": true,
    shutdown: true,
};

const REQUESTS: [string, string, HelperMessage][] = [
    [
        "request-pin",
        `{"type":"request","req":"r1","kind":"request-pin","device":"${DEVICE}","incoming":false,"deadline_ms":55000}`,
        { type: "request", req: "r1", kind: "request-pin", device: DEVICE, incoming: false, deadline_ms: 55000 },
    ],
    [
        "display-pin",
        `{"type":"request","req":"r2","kind":"display-pin","device":"${DEVICE}","incoming":true,"pin":"042817"}`,
        { type: "request", req: "r2", kind: "display-pin", device: DEVICE, incoming: true, pin: "042817" },
    ],
    [
        "request-passkey",
        `{"type":"request","req":"r3","kind":"request-passkey","device":"${DEVICE}","incoming":false,"deadline_ms":55000}`,
        {
            type: "request",
            req: "r3",
            kind: "request-passkey",
            device: DEVICE,
            incoming: false,
            deadline_ms: 55000,
        },
    ],
    [
        "display-passkey",
        `{"type":"request","req":"r4","kind":"display-passkey","device":"${DEVICE}","incoming":false,"passkey":42817,"entered":3}`,
        {
            type: "request",
            req: "r4",
            kind: "display-passkey",
            device: DEVICE,
            incoming: false,
            passkey: 42817,
            entered: 3,
        },
    ],
    [
        "confirm",
        `{"type":"request","req":"r5","kind":"confirm","device":"${DEVICE}","incoming":false,"passkey":42817,"deadline_ms":55000}`,
        {
            type: "request",
            req: "r5",
            kind: "confirm",
            device: DEVICE,
            incoming: false,
            passkey: 42817,
            deadline_ms: 55000,
        },
    ],
    [
        "authorize",
        `{"type":"request","req":"r6","kind":"authorize","device":"${DEVICE}","incoming":true,"deadline_ms":55000}`,
        { type: "request", req: "r6", kind: "authorize", device: DEVICE, incoming: true, deadline_ms: 55000 },
    ],
    [
        "authorize-service",
        `{"type":"request","req":"r7","kind":"authorize-service","device":"${DEVICE}","incoming":true,"uuid":"${HID_UUID}","deadline_ms":55000}`,
        {
            type: "request",
            req: "r7",
            kind: "authorize-service",
            device: DEVICE,
            incoming: true,
            uuid: HID_UUID,
            deadline_ms: 55000,
        },
    ],
];

const OTHERS: [string, string, HelperMessage][] = [
    [
        "ready",
        '{"type":"ready","id":"h1","agent_path":"/org/cockpit/bluetooth/agent4242","unique_name":":1.7","bluez_owner":":1.2"}',
        {
            type: "ready",
            id: "h1",
            agent_path: "/org/cockpit/bluetooth/agent4242",
            unique_name: ":1.7",
            bluez_owner: ":1.2",
        },
    ],
    ["request-cancelled", '{"type":"request-cancelled","req":"r1"}', { type: "request-cancelled", req: "r1" }],
    [
        "paired",
        '{"type":"paired","id":"p1","device":"/org/bluez/hci0/dev_00_11_22_33_44_03"}',
        { type: "paired", id: "p1", device: "/org/bluez/hci0/dev_00_11_22_33_44_03" },
    ],
    ["result", '{"type":"result","id":"p1"}', { type: "result", id: "p1" }],
    [
        "error",
        '{"type":"error","id":"p1","name":"org.bluez.Error.AuthenticationRejected","message":"Authentication Rejected"}',
        {
            type: "error",
            id: "p1",
            name: "org.bluez.Error.AuthenticationRejected",
            message: "Authentication Rejected",
        },
    ],
    ["released", '{"type":"released"}', { type: "released" }],
    ["bluez gone", '{"type":"bluez","owner":null}', { type: "bluez", owner: null }],
    [
        "log",
        '{"type":"log","level":"info","text":"request r1 passed its deadline and was canceled"}',
        { type: "log", level: "info", text: "request r1 passed its deadline and was canceled" },
    ],
];

// [name, line, the type the warning should name (undefined when the line has none), a value it must not leak]
const BAD_LINES: [string, string, string | undefined, string][] = [
    ["not JSON", '{not json "042817"', undefined, "042817"],
    ["no type", '{"req":"r1","pin":"042817"}', undefined, "042817"],
    ["unknown type", '{"type":"dance","pin":"042817"}', "dance", "042817"],
    ["missing field", '{"type":"result","pin":"042817"}', "result", "042817"],
    [
        "wrong field type",
        `{"type":"request","req":"r1","kind":"confirm","device":"${DEVICE}","incoming":false,"passkey":"042817","deadline_ms":55000}`,
        "request",
        "042817",
    ],
    [
        "passkey out of range",
        `{"type":"request","req":"r1","kind":"confirm","device":"${DEVICE}","incoming":false,"passkey":1000000,"deadline_ms":55000}`,
        "request",
        "1000000",
    ],
    [
        "unknown kind",
        `{"type":"request","req":"r1","kind":"wave","device":"${DEVICE}","incoming":false,"pin":"042817"}`,
        "request",
        "042817",
    ],
];

const property = fuzz(import.meta.path);
const ids = fc.string();
// Free text as BlueZ may hand it: Unicode code points, lone surrogates excluded, newlines included, so the line's
// escaping is exercised.
const texts = fc.string({ unit: "binary" });
const objectPaths = fc.stringMatching(/^\/org\/bluez\/hci[0-9]\/dev(_[0-9A-F]{2}){6}$/);
const uniqueNames = fc.stringMatching(/^:1\.[0-9]{1,5}$/);
const owners = fc.option(uniqueNames, { nil: null });
// 1 to 16 ASCII alphanumerics: the PIN the dialog lets the user type and the helper forwards to bluetoothd.
const pins = fc.stringMatching(/^[A-Za-z0-9]{1,16}$/);
const passkeys = fc.nat(MAX_PASSKEY);
// From one millisecond up to the helper's own REQUEST_DEADLINE_MS.
const deadlines = fc.integer({ min: 1, max: 55_000 });
// A PIN or passkey as a bad line could carry one; digits only, so a warn text made of words never holds one by chance.
const secrets = fc.stringMatching(/^[0-9]{4,8}$/);
// Fields beside a message's own; on a shared name the message's value wins, so the line stays that message.
const extraFields = fc.dictionary(fc.string(), fc.jsonValue(), { maxKeys: 2 });
// Each request kind without the field a boundary property varies; a shape below adds it.
const requestFrame = { type: fc.constant("request" as const), req: ids, device: objectPaths, incoming: fc.boolean() };
const requestPinFrame = { ...requestFrame, kind: fc.constant("request-pin" as const) };
const displayPinFrame = { ...requestFrame, kind: fc.constant("display-pin" as const) };
const requestPasskeyFrame = { ...requestFrame, kind: fc.constant("request-passkey" as const) };
const displayPasskeyFrame = { ...requestFrame, kind: fc.constant("display-passkey" as const), entered: fc.nat() };
const confirmFrame = { ...requestFrame, kind: fc.constant("confirm" as const) };
const authorizeFrame = { ...requestFrame, kind: fc.constant("authorize" as const) };
const authorizeServiceFrame = { ...requestFrame, kind: fc.constant("authorize-service" as const), uuid: fc.uuid() };
// One arbitrary per shape the schema lists, keyed by the test's own names, so a shape left out fails to compile and
// every run exercises every shape.
const shapes: Readonly<Record<Exclude<MessageType, "request"> | RequestKind, fc.Arbitrary<HelperMessage>>> = {
    ready: fc.record({
        type: fc.constant("ready" as const),
        id: ids,
        agent_path: fc.stringMatching(/^\/org\/cockpit\/bluetooth\/agent[0-9]{1,7}$/),
        unique_name: uniqueNames,
        bluez_owner: owners,
    }),
    "request-cancelled": fc.record({ type: fc.constant("request-cancelled" as const), req: ids }),
    paired: fc.record({ type: fc.constant("paired" as const), id: ids, device: objectPaths }),
    result: fc.record({ type: fc.constant("result" as const), id: ids }),
    error: fc.record({ type: fc.constant("error" as const), id: ids, name: fc.string(), message: texts }),
    released: fc.constant({ type: "released" as const }),
    bluez: fc.record({ type: fc.constant("bluez" as const), owner: owners }),
    log: fc.record({
        type: fc.constant("log" as const),
        level: fc.constantFrom("debug", "info", "warn", "error"),
        text: texts,
    }),
    "request-pin": fc.record({ ...requestPinFrame, deadline_ms: deadlines }),
    "display-pin": fc.record({ ...displayPinFrame, pin: pins }),
    "request-passkey": fc.record({ ...requestPasskeyFrame, deadline_ms: deadlines }),
    "display-passkey": fc.record({ ...displayPasskeyFrame, passkey: passkeys }),
    confirm: fc.record({ ...confirmFrame, passkey: passkeys, deadline_ms: deadlines }),
    authorize: fc.record({ ...authorizeFrame, deadline_ms: deadlines }),
    "authorize-service": fc.record({ ...authorizeServiceFrame, deadline_ms: deadlines }),
};
const replyFrame = { type: fc.constant("reply" as const), req: ids };
const pageMessages: fc.Arbitrary<PageMessage> = fc.oneof(
    fc.record({ type: fc.constant("hello" as const), id: ids }),
    fc.record({ type: fc.constant("hello" as const), id: ids, capability: fc.string() }),
    fc.record({ type: fc.constant("pair" as const), id: ids, device: objectPaths }),
    fc.record({ type: fc.constant("cancel" as const), id: ids, device: objectPaths }),
    fc.record({ ...replyFrame, ok: fc.constant(true as const) }),
    fc.record({ ...replyFrame, ok: fc.constant(false as const), reason: fc.constantFrom("rejected", "canceled") }),
    fc.record({ ...replyFrame, pin: pins }),
    fc.record({ ...replyFrame, passkey: passkeys }),
    fc.record({ type: fc.constant("set-default" as const), id: ids, on: fc.boolean() }),
    fc.constant({ type: "shutdown" as const }),
);
// A line that could parse as a message: a JSON object whose `type` the schema lists, in the test's own vocabulary.
const LISTED_TYPE_LINE = v.pipe(v.string(), v.parseJson(), v.object({ type: v.picklist([...MESSAGE_TYPES]) }));
// The head of a line the page must refuse: a type the schema does not list, no string type, or an unlisted kind.
const strayHeads = fc.oneof(
    fc
        .string()
        .filter((type) => !(MESSAGE_TYPES as readonly string[]).includes(type))
        .map((type) => ({ type })),
    fc
        .jsonValue()
        .filter((type) => typeof type !== "string")
        .map((type) => ({ type })),
    fc
        .string()
        .filter((kind) => !(REQUEST_KINDS as readonly string[]).includes(kind))
        .map((kind) => ({ type: "request", kind })),
);
// Where a refused line could carry a secret: never a head's own key, which would take the secret's place.
const secretKeys = fc
    .oneof(fc.constantFrom("pin", "passkey", "text"), fc.string())
    .filter((key) => key !== "type" && key !== "kind");
// A refused line carrying a secret under a key of its own; a type that holds the secret is named by right, so it
// is out.
const strayLines = fc
    .tuple(strayHeads, secretKeys, secrets, extraFields)
    .filter(([head, , secret]) => typeof head.type !== "string" || !head.type.includes(secret))
    .map(([head, key, secret, extra]): StrayLine => {
        const line = JSON.stringify({ ...extra, [key]: secret, ...head });
        return { line, type: typeof head.type === "string" ? head.type : undefined, secret };
    });
// A JSON object with no type at all, the secret inside: the warning for it must not echo the line either.
const typelessLines = fc
    .tuple(fc.jsonValue(), secrets)
    .map(([value, secret]): StrayLine => ({ line: JSON.stringify({ pin: secret, value }), type: undefined, secret }));
// Any JSON value that is no listed message: a number, text, an array, an object with another type or none.
const valueLines = fc
    .json()
    .filter((line) => !v.safeParse(LISTED_TYPE_LINE, line).success)
    .map((line): StrayLine => ({ line, type: undefined, secret: undefined }));
// A valid display-pin line whose PIN is the secret, cut to a proper prefix past the PIN: not JSON, the secret inside.
const brokenLines = fc.tuple(fc.record(displayPinFrame), secrets, fc.nat()).map(([frame, secret, at]): StrayLine => {
    const line = JSON.stringify({ ...frame, pin: secret });
    const end = line.indexOf('"pin":"') + '"pin":"'.length + secret.length;
    return { line: line.slice(0, end + (at % (line.length - end))), type: undefined, secret };
});
// Random text with the secret spliced in anywhere: almost never JSON, so the not-JSON warning must not echo it.
const noisyLines = fc.tuple(fc.oneof(fc.string(), texts), secrets, fc.nat()).map(([noise, secret, at]): StrayLine => {
    const cut = at % (noise.length + 1);
    return { line: noise.slice(0, cut) + secret + noise.slice(cut), type: undefined, secret };
});
const refusedLines = fc.oneof(strayLines, typelessLines, valueLines, brokenLines, noisyLines);
// Candidates for a passkey field: in range, any integer, a fraction, digits as text, a boolean, null; the edges are
// plain tests beside the property.
const passkeyValues = fc.oneof(
    passkeys,
    fc.integer(),
    fc.double({ noNaN: true, noDefaultInfinity: true, noInteger: true }),
    fc.stringMatching(/^[0-9]{1,8}$/),
    fc.boolean(),
    fc.constant(null),
);
// Candidates for a deadline field: in range, any integer, a fraction, digits as text, a boolean, null; the edges are
// plain tests beside the property.
const deadlineValues = fc.oneof(
    deadlines,
    fc.integer(),
    fc.double({ noNaN: true, noDefaultInfinity: true, noInteger: true }),
    fc.stringMatching(/^[0-9]{1,6}$/),
    fc.boolean(),
    fc.constant(null),
);
// Candidates for a pin field: the PIN shape, any text, a number, a boolean, null; the edges are plain tests beside
// the property.
const pinValues = fc.oneof(pins, fc.string(), texts, fc.integer(), fc.boolean(), fc.constant(null));
// The request shapes that carry a passkey, and those that wait on the page under a deadline, without that field.
const passkeyFrames = fc.oneof(fc.record({ ...confirmFrame, deadline_ms: deadlines }), fc.record(displayPasskeyFrame));
const deadlineFrames = fc.oneof(
    fc.record(requestPinFrame),
    fc.record(requestPasskeyFrame),
    fc.record({ ...confirmFrame, passkey: passkeys }),
    fc.record(authorizeFrame),
    fc.record(authorizeServiceFrame),
);

type MessageType = (typeof MESSAGE_TYPES)[number];
type RequestKind = (typeof REQUEST_KINDS)[number];

// A line the page must refuse, the type its warning should name when the line carried one, and a value it must
// not leak.
type StrayLine = {
    readonly line: string;
    readonly type: string | undefined;
    readonly secret: string | undefined;
};

/** Each message of `messages` with one line of it: `extraFields` beside its fields and the keys in a random order. */
function withShuffledLine(messages: fc.Arbitrary<HelperMessage>): fc.Arbitrary<[HelperMessage, string]> {
    return fc.tuple(messages, extraFields).chain(([message, extra]) => {
        const entries = Object.entries({ ...extra, ...message });
        const lines = fc
            .shuffledSubarray(entries, { minLength: entries.length })
            .map((shuffled) => JSON.stringify(Object.fromEntries(shuffled)));

        return fc.tuple(fc.constant(message), lines);
    });
}

/** The warn log a refused line becomes: its text names `type` when the line carried one; nothing else is pinned. */
function warnNaming(type: string | undefined): HelperMessage {
    if (type === undefined) {
        return { type: "log", level: "warn", text: expect.any(String) };
    }

    return { type: "log", level: "warn", text: expect.stringContaining(`"${type}"`) };
}

/** What src/pairing/agent.py reads first off a page line: whether `type` names a handler, and what it answers to. */
function helperReading(value: Record<string, unknown>): { readonly handled: boolean; readonly answersTo: unknown } {
    const handled = typeof value.type === "string" && Object.hasOwn(PAGE_TYPES, value.type);
    const answersTo = value.type === "reply" ? value.req : value.id;

    return { handled, answersTo };
}

describe("parseLine", () => {
    test.each(REQUESTS)("a %s request parses to its typed shape and nothing more", (_kind, line, expected) => {
        expect(parseLine(line)).toEqual(expected);
        expect(parseLine(JSON.stringify({ ...JSON.parse(line), extra: 1 }))).toEqual(expected);
    });

    test.each(OTHERS)("a %s message parses to its typed shape", (_name, line, expected) => {
        expect(parseLine(line)).toEqual(expected);
    });

    test.each(BAD_LINES)(
        "%s becomes a warn log that names the type and never the content",
        (_name, line, type, secret) => {
            const message = parseLine(line);

            expect(message).toMatchObject({ type: "log", level: "warn" });
            if (message.type !== "log") {
                throw new Error("unreachable: asserted above");
            }
            expect(message.text).not.toContain(secret);
            if (type !== undefined) {
                expect(message.text).toContain(`"${type}"`);
            }
        },
    );
});

describe("encode", () => {
    test("replies carry a PIN as a string with its zeros and a passkey as a number", () => {
        expect(encode({ type: "reply", req: "r1", pin: "0042" })).toBe('{"type":"reply","req":"r1","pin":"0042"}\n');
        expect(encode({ type: "reply", req: "r2", passkey: 7 })).toBe('{"type":"reply","req":"r2","passkey":7}\n');
        expect(encode({ type: "reply", req: "r3", ok: false, reason: "canceled" })).toBe(
            '{"type":"reply","req":"r3","ok":false,"reason":"canceled"}\n',
        );
        expect(encode({ type: "hello", id: "h1" })).toBe('{"type":"hello","id":"h1"}\n');
    });
});

property(
    "every page message encodes to one line: a newline at the end, none inside, and JSON that reads back as the message",
    pageMessages,
    (message) => {
        const [body, ...afterNewlines] = encode(message).split("\n");

        expect(afterNewlines).toEqual([""]);
        expect(JSON.parse(body)).toEqual(message);
    },
);

// One property per shape, so a plain run exercises every type and every request kind.
for (const [name, messages] of Object.entries(shapes)) {
    const noun = (REQUEST_KINDS as readonly string[]).includes(name) ? "request" : "message";

    property(
        `a ${name} ${noun} parses to its typed shape, whatever its key order, with extra fields dropped`,
        withShuffledLine(messages),
        ([message, line]) => {
            expect(parseLine(line)).toEqual(message);
        },
    );
}

property(
    "a line that is no helper message never throws and becomes a warn log that names its type and never a PIN-like value it carries",
    refusedLines,
    ({ line, type, secret }) => {
        const message = parseLine(line);

        expect(message).toEqual(warnNaming(type));
        if (secret !== undefined) {
            expect(message).toEqual({ type: "log", level: "warn", text: expect.not.stringContaining(secret) });
        }
    },
);

// The positive control of that property's filter: the line it keeps out is a message, so only refusable lines are
// drawn.
test("a released line, which the refused-line filter keeps out, parses as the message it is", () => {
    expect(v.safeParse(LISTED_TYPE_LINE, '{"type":"released"}').success).toBe(true);
    expect(parseLine('{"type":"released"}')).toEqual({ type: "released" });
});

property(
    "a confirm or display-passkey request parses exactly when its passkey is an integer from 0 to 999999",
    fc.tuple(passkeyFrames, passkeyValues),
    ([frame, passkey]) => {
        const taken =
            typeof passkey === "number" && Number.isInteger(passkey) && passkey >= 0 && passkey <= MAX_PASSKEY;
        const expected = taken ? { ...frame, passkey } : warnNaming("request");

        expect(parseLine(JSON.stringify({ ...frame, passkey }))).toEqual(expected);
    },
);

// The edges by name, so every plain run meets them; the property above draws the rest at random.
test.each([
    [0, "parses"],
    [MAX_PASSKEY, "parses"],
    [-1, "is refused"],
    [MAX_PASSKEY + 1, "is refused"],
] as const)("a confirm request with passkey %i %s", (passkey, outcome) => {
    const request: HelperMessage = {
        type: "request",
        req: "r5",
        kind: "confirm",
        device: DEVICE,
        incoming: false,
        passkey,
        deadline_ms: 55000,
    };

    expect(parseLine(JSON.stringify(request))).toEqual(outcome === "parses" ? request : warnNaming("request"));
});

property(
    "a request that waits on the page parses exactly when its deadline is an integer of at least 1 ms: 0 and negatives become warn logs",
    fc.tuple(deadlineFrames, deadlineValues),
    ([frame, deadline]) => {
        const taken = typeof deadline === "number" && Number.isInteger(deadline) && deadline >= 1;
        const expected = taken ? { ...frame, deadline_ms: deadline } : warnNaming("request");

        expect(parseLine(JSON.stringify({ ...frame, deadline_ms: deadline }))).toEqual(expected);
    },
);

// The edges by name, so every plain run meets them; the property above draws the rest at random.
test.each([
    [1, "parses"],
    [55_000, "parses"],
    [0, "is refused"],
    [-1, "is refused"],
] as const)("an authorize request with deadline %i ms %s", (deadline_ms, outcome) => {
    const request: HelperMessage = {
        type: "request",
        req: "r6",
        kind: "authorize",
        device: DEVICE,
        incoming: true,
        deadline_ms,
    };

    expect(parseLine(JSON.stringify(request))).toEqual(outcome === "parses" ? request : warnNaming("request"));
});

property(
    "a display-pin request parses exactly when its pin is a non-empty string: the page shows whatever bluetoothd handed the helper",
    fc.tuple(fc.record(displayPinFrame), pinValues),
    ([frame, pin]) => {
        const taken = typeof pin === "string" && pin.length > 0;
        const expected = taken ? { ...frame, pin } : warnNaming("request");

        expect(parseLine(JSON.stringify({ ...frame, pin }))).toEqual(expected);
    },
);

// The edges by name, so every plain run meets them; the property above draws the rest at random.
test.each([
    ["a".repeat(16), "parses"],
    ["a".repeat(17), "parses"],
    ["04 28", "parses"],
    ["", "is refused"],
] as const)("a display-pin request with pin %j %s", (pin, outcome) => {
    const request: HelperMessage = {
        type: "request",
        req: "r2",
        kind: "display-pin",
        device: DEVICE,
        incoming: true,
        pin,
    };

    expect(parseLine(JSON.stringify(request))).toEqual(outcome === "parses" ? request : warnNaming("request"));
});

property(
    "every encoded page message is one the helper handles: a listed type, a string req on a reply, nothing on shutdown, a string id on the rest",
    pageMessages,
    (message) => {
        const reading = helperReading(JSON.parse(encode(message)) as Record<string, unknown>);
        const answersTo = message.type === "shutdown" ? undefined : expect.any(String);

        expect(reading).toEqual({ handled: true, answersTo });
    },
);
