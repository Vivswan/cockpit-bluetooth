// What drifts silently: Try again repeating something other than the attempt that failed, an older attempt's settle
// landing on a newer one, a dismissal clearing a busy action, a call going out for a device BlueZ no longer lists
// when the attempt runs, or offered by a list that has since unmounted (a dialog outlived both), and entries
// outliving their device.
import { describe, expect, mock, test } from "bun:test";

import type { ObjectPath } from "../../../src/bluez/types";
import { gettext } from "../gettext";

// device-actions reads the page's BlueZ store at run time; that module's imports of Cockpit's client and superuser
// would open channels at load time
mock.module("cockpit", () => ({
    default: {
        gettext,
        message: (problem: string) => problem,
        dbus: () => ({ call: () => Promise.resolve([]), addEventListener: () => undefined, close: () => undefined }),
        addEventListener: () => undefined,
    },
}));
mock.module("superuser", () => ({ superuser: { addEventListener: () => undefined } }));

const { NO_ACTIONS, applyAction, makeRun } = await import("../../../src/devices/device-actions");
type ActionEvent = import("../../../src/devices/device-actions").ActionEvent;
type Attempt = import("../../../src/devices/device-actions").Attempt;

const MOUSE = "/org/bluez/hci0/dev_00_11_22_33_44_04" as ObjectPath;
const PHONE = "/org/bluez/hci0/dev_00_11_22_33_44_03" as ObjectPath;
const ERROR = { sentence: "x", tier: "try-again", detail: "x" } as const;
const attempt = (label: string): Attempt => ({ label, task: () => Promise.resolve() });

describe("applyAction", () => {
    test("a failure keeps the attempt that failed; the same attempt run again and answered ok clears it", () => {
        const first = attempt("Connect Travel mouse");
        const busy = applyAction(NO_ACTIONS, { type: "started", path: MOUSE, attempt: first });
        expect(busy.get(MOUSE)).toEqual({ kind: "busy", attempt: first });

        const failed = applyAction(busy, { type: "settled", path: MOUSE, attempt: first, error: ERROR });
        expect(failed.get(MOUSE)).toEqual({ kind: "failed", attempt: first, error: ERROR });

        const retried = applyAction(failed, { type: "started", path: MOUSE, attempt: first });
        expect(retried.get(MOUSE)).toEqual({ kind: "busy", attempt: first });
        expect(applyAction(retried, { type: "settled", path: MOUSE, attempt: first, error: null }).has(MOUSE)).toBe(
            false,
        );
    });

    test("a settle from an older attempt is dropped once a newer one has started", () => {
        const first = attempt("Connect Travel mouse");
        const second = attempt("Trust Travel mouse");
        const failed = applyAction(applyAction(NO_ACTIONS, { type: "started", path: MOUSE, attempt: first }), {
            type: "settled",
            path: MOUSE,
            attempt: first,
            error: ERROR,
        });
        const again = applyAction(failed, { type: "started", path: MOUSE, attempt: second });
        expect(applyAction(again, { type: "settled", path: MOUSE, attempt: first, error: null })).toBe(again);
        expect(applyAction(again, { type: "settled", path: MOUSE, attempt: second, error: null }).size).toBe(0);
    });

    test("dismiss clears a failure and leaves a busy action alone; a device that goes takes its entry with it", () => {
        const first = attempt("Forget Travel mouse");
        const busy = applyAction(NO_ACTIONS, { type: "started", path: MOUSE, attempt: first });
        expect(applyAction(busy, { type: "dismissed", path: MOUSE })).toBe(busy);
        const failed = applyAction(busy, { type: "settled", path: MOUSE, attempt: first, error: ERROR });
        expect(applyAction(failed, { type: "dismissed", path: MOUSE }).size).toBe(0);

        const two = applyAction(failed, { type: "started", path: PHONE, attempt: attempt("Connect") });
        expect(applyAction(two, { type: "listed", paths: new Set([PHONE, MOUSE]) })).toBe(two);
        expect([...applyAction(two, { type: "listed", paths: new Set([PHONE]) }).keys()]).toEqual([PHONE]);
    });
});

describe("makeRun", () => {
    test("the list's life and the store's devices are read when the attempt runs, not when it was offered", async () => {
        const events: ActionEvent[] = [];
        const dispatch = (event: ActionEvent): void => {
            events.push(event);
        };
        let calls = 0;
        const rename: Attempt = {
            label: "Rename Travel mouse",
            task: () => {
                calls += 1;
                return Promise.resolve();
            },
        };
        let devices = new Map<ObjectPath, unknown>([[MOUSE, {}]]);
        let alive = true;
        const run = makeRun({ getSnapshot: () => ({ devices }) }, dispatch, () => alive);

        // the row offered Rename while the device was listed; BlueZ dropped it (or went away: an empty map) while
        // the dialog was open
        devices = new Map();
        await run(MOUSE, rename);
        expect(calls).toBe(0);
        expect(events).toEqual([]);

        devices = new Map([[MOUSE, {}]]);
        await run(MOUSE, rename);
        expect(calls).toBe(1);
        expect(events).toEqual([
            { type: "started", path: MOUSE, attempt: rename },
            { type: "settled", path: MOUSE, attempt: rename, error: null },
        ]);

        const failing: Attempt = { label: "Connect", task: () => Promise.reject(new Error("no")) };
        await run(MOUSE, failing);
        const last = events.at(-1);
        expect(last?.type === "settled" && last.error !== null).toBe(true);

        // the list that offered the attempt unmounted before the dialog answered
        alive = false;
        await run(MOUSE, rename);
        expect(calls).toBe(1);
        expect(events.length).toBe(4);
    });
});
