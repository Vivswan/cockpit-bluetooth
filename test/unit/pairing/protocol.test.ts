// The parser must read what src/pairing/agent.py writes and write what it reads: the sample lines below
// are the shapes test/unit/pairing/test_agent.py pins on the helper, so the two files drift together.

import { describe, expect, test } from "bun:test";
import { encode, type HelperMessage, parseLine } from "../../../src/pairing/protocol";

const DEVICE = "/org/bluez/hci0/dev_00_11_22_33_44_03";
const HID_UUID = "00001124-0000-1000-8000-00805f9b34fb";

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

describe("parseLine", () => {
    test.each(REQUESTS)("a %s request parses to its typed shape and nothing more", (_kind, line, expected) => {
        expect(parseLine(line)).toEqual(expected);
        expect(parseLine(line.replace("}", ',"extra":1}'))).toEqual(expected);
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
