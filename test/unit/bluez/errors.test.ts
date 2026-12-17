// What drifts silently: each tier picks a different alert button, and the names are spelled by BlueZ, D-Bus and
// Cockpit, not by this repository ("AuthenticationCanceled" with one l, "Not Powered" as a Failed message).
// The sentences themselves are this repository's wording and are not pinned, but for the three the gettext row
// reads bracketed.
import { describe, expect, mock, test } from "bun:test";
import fc from "fast-check";

import type { ErrorDescription } from "../../../src/bluez/errors";
import type { BluezErrorSuffix } from "../../../src/bluez/types";
import { fuzz } from "../fuzz";
import { gettext } from "../gettext";

mock.module("cockpit", () => ({
    default: {
        gettext,
        message: (problem: string) => `message for ${problem}`,
    },
}));

const { describeError, errorFields } = await import("../../../src/bluez/errors");
type Expected = Pick<import("../../../src/bluez/errors").ErrorDescription, "tier" | "detail">;

const property = fuzz(import.meta.path);
// `satisfies` holds both lists equal to the unions in src, which the properties need at run time.
const TIERS = Object.keys({
    "try-again": 0,
    "fix-device": 0,
    "admin-access": 0,
    "fix-machine": 0,
    "nothing-to-do": 0,
    "report-bug": 0,
} satisfies Record<RecoveryTier, 0>);
const SUFFIXES = Object.keys({
    AgentNotAvailable: 0,
    AlreadyConnected: 0,
    AlreadyExists: 0,
    AuthenticationCanceled: 0,
    AuthenticationFailed: 0,
    AuthenticationRejected: 0,
    AuthenticationTimeout: 0,
    "BREDR.ProfileUnavailable": 0,
    Blocked: 0,
    Busy: 0,
    Canceled: 0,
    ConnectionAttemptFailed: 0,
    DoesNotExist: 0,
    Failed: 0,
    InProgress: 0,
    InvalidArguments: 0,
    NoSuchAdapter: 0,
    NotAuthorized: 0,
    NotAvailable: 0,
    NotConnected: 0,
    NotPermitted: 0,
    NotReady: 0,
    NotSupported: 0,
    Rejected: 0,
    Unsupported: 0,
} satisfies Record<BluezErrorSuffix, 0>);
// Connection reasons from BlueZ's src/error.h with the recovery tier the page gives each; random text stands for the rest.
const REASON_TIERS: readonly (readonly [string, RecoveryTier])[] = [
    ["page-timeout", "fix-device"],
    ["timeout", "fix-device"],
    ["key-missing", "fix-device"],
    ["refused", "fix-device"],
    ["busy", "try-again"],
    ["canceled", "nothing-to-do"],
    ["sdp-search", "try-again"],
    ["gatt-browsing", "try-again"],
];
// The same reasons as BlueZ spells them: error.h defines each under one transport prefix or both.
const CONNECTION_MESSAGES = [
    "br-connection-page-timeout",
    "le-connection-timeout",
    "le-connection-key-missing",
    "br-connection-refused",
    "le-connection-busy",
    "br-connection-canceled",
    "br-connection-sdp-search",
    "le-connection-gatt-browsing",
];
// BlueZ error names the example table leaves out, with the recovery tier the page gives each.
const NAME_TIERS: readonly (readonly [BluezErrorSuffix, RecoveryTier])[] = [
    ["Busy", "try-again"],
    ["NotReady", "try-again"],
    ["AlreadyExists", "nothing-to-do"],
    ["NotPermitted", "fix-machine"],
    ["AgentNotAvailable", "fix-machine"],
    ["InvalidArguments", "report-bug"],
];
const PROBLEMS = ["access-denied", "not-found", "disconnected", "timeout"];
const errorName = fc.oneof(
    fc.constantFrom(...SUFFIXES).map((suffix) => `org.bluez.Error.${suffix}`),
    fc.string().map((suffix) => `org.bluez.Error.${suffix}`),
    fc.string().map((suffix) => `org.freedesktop.DBus.Error.${suffix}`),
    fc.string().map((suffix) => `org.freedesktop.systemd1.${suffix}`),
    fc.string(),
);
// Messages BlueZ really sends beside random text: connection failures, and the Failed texts the page keys on.
const message = fc.oneof(
    fc.string(),
    fc.constantFrom(...CONNECTION_MESSAGES),
    fc.constantFrom("Not Powered", "No discovery started", "Not paired", "Connect failed"),
);
// What a Cockpit call rejects with: a DBusError (name set, problem null), a BasicError (problem set, no name), any
// mix of the three keys, a bare problem string, or anything at all.
const rejectionObject = fc.record(
    { name: fc.oneof(errorName, fc.constant(null)), problem: fc.oneof(fc.string(), fc.constant(null)), message },
    { requiredKeys: [] },
);
const rejection = fc.oneof(rejectionObject, fc.string(), fc.anything());

type RecoveryTier = ErrorDescription["tier"];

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

property("whatever a call rejects with gets one of the six tiers and a sentence", rejection, (ex) => {
    const { sentence, tier } = describeError(ex);

    expect(TIERS).toContain(tier);
    expect(sentence).not.toBe("");
});

property(
    "errorFields and Show details keep the name, else the problem, and the message exactly as they arrived",
    rejectionObject,
    (ex) => {
        const { detail } = describeError(ex);
        const label = ex.name ?? ex.problem ?? "";

        expect(errorFields(ex)).toEqual({
            name: ex.name ?? null,
            problem: ex.problem ?? null,
            message: ex.message ?? "",
        });
        if (label !== "") expect(detail.startsWith(label)).toBe(true);
        if (ex.message !== undefined && ex.message !== "") expect(detail.endsWith(ex.message)).toBe(true);
    },
);

property(
    "a BlueZ error name other than Failed maps to one tier and sentence whatever its message says, and keeps the tier the page gives it",
    fc.tuple(
        fc.oneof(
            fc.constantFrom(...NAME_TIERS),
            fc
                .constantFrom(...SUFFIXES)
                .filter((suffix) => suffix !== "Failed")
                .map((suffix): readonly [string, null] => [suffix, null]),
        ),
        message,
        message,
    ),
    ([[suffix, expectedTier], one, other]) => {
        const name = `org.bluez.Error.${suffix}`;
        const { sentence, tier } = describeError({ name, message: one });

        expect(describeError({ name, message: other })).toMatchObject({ sentence, tier });
        if (expectedTier !== null) expect(tier).toBe(expectedTier);
    },
);

// Both prefixes are composed for every reason on purpose: the page strips either, whichever transport BlueZ names.
property(
    "a Failed reason reads the same under the br-connection- and le-connection- prefixes, and a reason BlueZ sends keeps its tier",
    fc.oneof(
        fc.constantFrom(...REASON_TIERS),
        fc.string().map((text): readonly [string, null] => [text, null]),
    ),
    ([reason, expectedTier]) => {
        const name = "org.bluez.Error.Failed";
        const { sentence, tier } = describeError({ name, message: `br-connection-${reason}` });

        expect(describeError({ name, message: `le-connection-${reason}` })).toMatchObject({ sentence, tier });
        if (expectedTier !== null) expect(tier).toBe(expectedTier);
    },
);

// Cockpit's own calls reject with DBusError or BasicError objects; the bare problem string is the second shape errors.ts
// accepts by decision.
property(
    "a Cockpit problem reads the same as a bare string and inside a rejection object",
    fc.tuple(fc.oneof(fc.constantFrom(...PROBLEMS), fc.string()), fc.string()),
    ([problem, message]) => {
        const { sentence, tier } = describeError(problem);

        expect(describeError({ problem, message })).toMatchObject({ sentence, tier });
    },
);

// The sentence translates when the failure is described, not when the module loads: the catalog arrives after the
// page's code, so a module-scope translation would keep English for the page's life.
test("a sentence goes through gettext when the failure is described: a BlueZ name, a Failed message, a Cockpit problem", async () => {
    await gettext.withImplementation((text) => `[${text}]`, async () => {
        expect(describeError({ name: "org.bluez.Error.Busy", message: "" }).sentence).toBe("[Bluetooth is busy.]");
        expect(describeError({ name: "org.bluez.Error.Failed", message: "Not paired" }).sentence).toBe(
            "[This device is not paired.]",
        );
        expect(describeError("timeout").sentence).toBe("[The computer did not reply in time.]");
    });
});
