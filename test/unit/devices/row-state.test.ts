// What drifts silently: the main action's first-match order is a design decision no property enforces. A blocked
// device that is still connected must offer Unblock, not Disconnect, and a powered-off adapter's main button is Details.
import { describe, expect, mock, test } from "bun:test";
import { gettext } from "../gettext";

mock.module("cockpit", () => ({ default: { gettext } }));

const { mainAction, statusWords } = await import("../../../src/devices/row-state");

const ON = { radioActions: true, pairingHere: false };

describe("mainAction", () => {
    test.each([
        [
            "adapter off beats everything",
            { Blocked: false, Connected: true, Paired: true },
            { radioActions: false, pairingHere: true },
            "details",
        ],
        [
            "adapter off beats a block",
            { Blocked: true, Connected: false, Paired: true },
            { radioActions: false, pairingHere: false },
            "details",
        ],
        [
            "pairing started here",
            { Blocked: false, Connected: false, Paired: false },
            { ...ON, pairingHere: true },
            "cancel-pairing",
        ],
        [
            "pairing started here beats a block",
            { Blocked: true, Connected: false, Paired: false },
            { ...ON, pairingHere: true },
            "cancel-pairing",
        ],
        [
            "pairing started here, device bonded: nothing to cancel, not yet Connect",
            { Blocked: false, Connected: false, Paired: true },
            { ...ON, pairingHere: true, pairingFinishing: true },
            "details",
        ],
        [
            "pairing started here, a cancel on its way or done: nothing to cancel twice",
            { Blocked: false, Connected: false, Paired: false },
            { ...ON, pairingHere: true, pairingCancelling: true },
            "details",
        ],
        ["blocked while still connected", { Blocked: true, Connected: true, Paired: true }, ON, "unblock"],
        ["connected but unpaired", { Blocked: false, Connected: true, Paired: false }, ON, "disconnect"],
        ["paired and disconnected", { Blocked: false, Connected: false, Paired: true }, ON, "connect"],
        ["unpaired and disconnected", { Blocked: false, Connected: false, Paired: false }, ON, "pair"],
    ] as const)("%s", (_name, device, context, expected) => {
        expect(mainAction(device, context)).toBe(expected);
    });
});

describe("statusWords", () => {
    const DEVICE = { Blocked: false, Connected: false, Trusted: false };

    test.each([
        ["pairing started here", { pairingHere: true }, "Pairing..."],
        ["device bonded, pairing finishing", { pairingHere: true, pairingFinishing: true }, "Paired. Finishing..."],
        ["cancel on its way or done", { pairingHere: true, pairingCancelling: true }, "Cancelling..."],
        ["not pairing here", { pairingHere: false }, "Disconnected"],
    ] as const)("%s", (_name, context, primary) => {
        expect(statusWords(DEVICE, context).primary).toBe(primary);
    });
});
