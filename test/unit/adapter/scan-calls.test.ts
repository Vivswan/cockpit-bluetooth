// What drifts silently: which reply means "look again" and which means "stop trying" is a fact about BlueZ and
// D-Bus, not about this page; each effect is exactly one D-Bus call, answered with the effect's id, through one
// channel of the page's own. InProgress on a start and "No discovery started" on a stop mean look again; NotReady
// means look again once the adapter is on; AccessDenied means wait for the user.
import { describe, expect, mock, test } from "bun:test";
import { gettext } from "../gettext";

const buses: unknown[][] = [];
const busCalls: unknown[][] = [];
const handlers: Record<string, (() => void)[]> = {};
let closed = 0;
mock.module("cockpit", () => ({
    default: {
        gettext,
        message: (problem: string) => problem,
        dbus: (...args: unknown[]) => {
            buses.push(args);
            return {
                call: (...call: unknown[]) => Promise.resolve(busCalls.push(call)),
                close: () => {
                    closed += 1;
                },
                addEventListener: (event: string, handler: () => void) => {
                    const registered = handlers[event] ?? [];
                    registered.push(handler);
                    handlers[event] = registered;
                },
            };
        },
    },
}));
// scan-calls reaches the BlueZ client module for the interface name; that module's import of Cockpit's superuser
// would open an internal bus proxy at load time.
mock.module("superuser", () => ({ superuser: { addEventListener: () => undefined } }));

const { performEffect, openScanClient } = await import("../../../src/adapter/scan-calls");
type Bluez = import("../../../src/bluez/client").Bluez;
type Reply = import("../../../src/adapter/scan").Reply;
type ScanEffect = import("../../../src/adapter/scan").ScanEffect;
type ObjectPath = import("../../../src/bluez/types").ObjectPath;

const HCI0 = "/org/bluez/hci0" as ObjectPath;
const START: ScanEffect = { effect: "start", id: 4, adapter: HCI0, sender: 0 };
const STOP: ScanEffect = { effect: "stop", id: 5, adapter: HCI0, sender: 0 };
const NO_REPLY = { name: "org.freedesktop.DBus.Error.NoReply", message: "" };
const ACCESS_DENIED = { name: "org.freedesktop.DBus.Error.AccessDenied", message: "" };
const DISCONNECTED = { name: null, problem: "access-denied", message: "" };
const UNCLASSIFIED = { name: "org.example.Error.Unclassified", message: "" };
const IN_PROGRESS = { name: "org.bluez.Error.InProgress", message: "Operation already in progress" };
const NOT_READY = { name: "org.bluez.Error.NotReady", message: "Resource Not Ready" };
const NO_MEMORY = { name: "org.bluez.Error.Failed", message: "Cannot allocate memory" };
const NO_DISCOVERY = { name: "org.bluez.Error.Failed", message: "No discovery started" };
const METHOD = { start: "StartDiscovery", stop: "StopDiscovery" } as const;

type Sent = readonly [path: string, iface: string, method: string, args: unknown, timeout: unknown];

/** A `call` that answers each method from `replies`, rejecting with the entry when it is an error object. */
function fakeCall(replies: Readonly<Record<string, unknown>>): { call: Bluez["call"]; sent: Sent[] } {
    const sent: Sent[] = [];
    const call: Bluez["call"] = (path, iface, method, args, timeout) => {
        sent.push([path, iface, method, args, timeout]);
        const reply = replies[method];
        if (reply !== undefined && typeof reply === "object" && reply !== null && "name" in reply)
            return Promise.reject(reply);
        return Promise.resolve([]);
    };
    return { call, sent };
}

function runEffect(
    replies: Readonly<Record<string, unknown>>,
    effect: ScanEffect,
): Promise<{ replies: Reply[]; sent: Sent[] }> {
    const { call, sent } = fakeCall(replies);
    const answered: Reply[] = [];
    performEffect(call, (reply) => answered.push(reply), effect);
    // every effect answers within one awaited call
    return new Promise((resolve) => setTimeout(() => resolve({ replies: answered, sent }), 0));
}

const result = async (replies: Readonly<Record<string, unknown>>, effect: ScanEffect) =>
    (await runEffect(replies, effect)).replies.map((reply) => [reply.id, reply.outcome.result]);

describe("performEffect", () => {
    test("each effect is one call on the adapter with a timeout, answered with the effect's id", async () => {
        const start = await runEffect({}, START);
        expect(start.sent).toEqual([[HCI0, "org.bluez.Adapter1", "StartDiscovery", [], 15000]]);
        expect(start.replies).toEqual([{ type: "reply", adapter: HCI0, id: 4, outcome: { result: "ok" } }]);
        const stop = await runEffect({}, STOP);
        expect(stop.sent).toEqual([[HCI0, "org.bluez.Adapter1", "StopDiscovery", [], 15000]]);
        expect(stop.replies).toEqual([{ type: "reply", adapter: HCI0, id: 5, outcome: { result: "ok" } }]);
    });

    test("InProgress on a start and No discovery started on a stop mean look again", async () => {
        expect(await result({ StartDiscovery: IN_PROGRESS }, START)).toEqual([[4, "ok"]]);
        expect(await result({ StopDiscovery: NO_DISCOVERY }, STOP)).toEqual([[5, "ok"]]);
        expect(await result({ StopDiscovery: IN_PROGRESS }, STOP)).toEqual([[5, "failed"]]);
        expect(await result({ StartDiscovery: NO_DISCOVERY }, START)).toEqual([[4, "failed"]]);
    });

    test("NotReady is not-ready, AccessDenied is denied, everything else says look again, on both calls", async () => {
        for (const effect of [START, STOP]) {
            const method = METHOD[effect.effect];
            expect(await result({ [method]: NOT_READY }, effect)).toEqual([[effect.id, "not-ready"]]);
            expect(await result({ [method]: ACCESS_DENIED }, effect)).toEqual([[effect.id, "denied"]]);
            expect(await result({ [method]: DISCONNECTED }, effect)).toEqual([[effect.id, "denied"]]);
            for (const reply of [NO_MEMORY, UNCLASSIFIED, NO_REPLY]) {
                expect(await result({ [method]: reply }, effect)).toEqual([[effect.id, "failed"]]);
            }
        }
    });

    test("a scan client is one superuser-try channel: its calls carry the timeout, its close listener hears close alone", async () => {
        const client = openScanClient();
        await client.call(HCI0, "org.bluez.Adapter1", "StartDiscovery", [], 15000);
        expect(buses).toEqual([["org.bluez", { bus: "system", superuser: "try" }]]);
        expect(busCalls).toEqual([[HCI0, "org.bluez.Adapter1", "StartDiscovery", [], { timeout: 15000 }]]);
        let told = 0;
        client.onClose(() => {
            told += 1;
        });
        expect(Object.keys(handlers)).toEqual(["close"]);
        for (const handler of handlers.close ?? []) handler();
        expect(told).toBe(1);
        client.close();
        expect(closed).toBe(1);
        expect(openScanClient()).not.toBe(client);
        expect(buses.length).toBe(2);
    });
});
