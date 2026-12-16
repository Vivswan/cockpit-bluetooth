// What drifts silently: each tier picks a different alert button, and the names are spelled by BlueZ, D-Bus and
// Cockpit, not by this repository ("AuthenticationCanceled" with one l, "Not Powered" as a Failed message).
// The sentences themselves are this repository's wording and are not pinned.
import { describe, expect, mock, test } from "bun:test";

mock.module("cockpit", () => ({
    default: {
        gettext: (text: string) => text,
        message: (problem: string) => `message for ${problem}`,
    },
}));

const { describeError } = await import("../../../src/bluez/errors");
type Expected = Pick<import("../../../src/bluez/errors").ErrorDescription, "tier" | "detail">;

describe("describeError", () => {
    test.each<[string, unknown, Expected]>([
        [
            "BlueZ name",
            { name: "org.bluez.Error.NotAuthorized", message: "Operation Not Authorized" },
            { tier: "admin-access", detail: "org.bluez.Error.NotAuthorized: Operation Not Authorized" },
        ],
        [
            "BlueZ name spelled with one l",
            { name: "org.bluez.Error.AuthenticationCanceled", message: "" },
            { tier: "nothing-to-do", detail: "org.bluez.Error.AuthenticationCanceled" },
        ],
        [
            "BlueZ sub-interface",
            { name: "org.bluez.Error.BREDR.ProfileUnavailable", message: "" },
            { tier: "fix-device", detail: "org.bluez.Error.BREDR.ProfileUnavailable" },
        ],
        [
            "Failed with a classic reason",
            { name: "org.bluez.Error.Failed", message: "br-connection-page-timeout" },
            { tier: "fix-device", detail: "org.bluez.Error.Failed: br-connection-page-timeout" },
        ],
        [
            "Failed with an LE reason",
            { name: "org.bluez.Error.Failed", message: "le-connection-key-missing" },
            { tier: "fix-device", detail: "org.bluez.Error.Failed: le-connection-key-missing" },
        ],
        [
            "Failed on Discoverable while powered off",
            { name: "org.bluez.Error.Failed", message: "Not Powered" },
            { tier: "try-again", detail: "org.bluez.Error.Failed: Not Powered" },
        ],
        [
            "Failed with a reason nobody mapped",
            { name: "org.bluez.Error.Failed", message: "Input/output error" },
            { tier: "report-bug", detail: "org.bluez.Error.Failed: Input/output error" },
        ],
        [
            "Blocked under rfkill",
            { name: "org.bluez.Error.Blocked", message: "Blocked through rfkill" },
            { tier: "fix-machine", detail: "org.bluez.Error.Blocked: Blocked through rfkill" },
        ],
        [
            "bus error for a missing service",
            {
                name: "org.freedesktop.DBus.Error.ServiceUnknown",
                message: "The name org.bluez was not provided by any .service files",
            },
            {
                tier: "fix-machine",
                detail: "org.freedesktop.DBus.Error.ServiceUnknown: The name org.bluez was not provided by any .service files",
            },
        ],
        [
            "bus error for a vanished object",
            { name: "org.freedesktop.DBus.Error.UnknownObject", message: "" },
            { tier: "nothing-to-do", detail: "org.freedesktop.DBus.Error.UnknownObject" },
        ],
        [
            "bus error for no reply",
            { name: "org.freedesktop.DBus.Error.NoReply", message: "" },
            { tier: "try-again", detail: "org.freedesktop.DBus.Error.NoReply" },
        ],
        [
            "systemd masked unit",
            { name: "org.freedesktop.systemd1.UnitMasked", message: "Unit bluetooth.service is masked." },
            { tier: "fix-machine", detail: "org.freedesktop.systemd1.UnitMasked: Unit bluetooth.service is masked." },
        ],
        [
            "Cockpit problem as an object",
            { problem: "access-denied", message: "Not permitted to perform this action." },
            { tier: "admin-access", detail: "access-denied: Not permitted to perform this action." },
        ],
        [
            "Cockpit problem as a bare string",
            "disconnected",
            { tier: "try-again", detail: "disconnected: message for disconnected" },
        ],
        [
            "Cockpit call timeout",
            { problem: "timeout", message: "Connection has timed out." },
            { tier: "try-again", detail: "timeout: Connection has timed out." },
        ],
        ["Cockpit not-found", { problem: "not-found", message: "" }, { tier: "nothing-to-do", detail: "not-found" }],
        [
            "a name nobody mapped keeps the raw name for Show details",
            { name: "org.example.Error.Weird", message: "boom" },
            { tier: "report-bug", detail: "org.example.Error.Weird: boom" },
        ],
        ["a plain Error", new Error("boom"), { tier: "report-bug", detail: "Error: boom" }],
    ])("%s", (_name, input, expected) => {
        const { tier, detail } = describeError(input);
        expect({ tier, detail }).toEqual(expected);
    });
});
