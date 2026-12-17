// What drifts silently. Which rows appear is a presence rule no BlueZ property states. The rows are where the
// decoders' words are shown, translated. Connect is offered only for the services BlueZ connects one at a time. Three
// BlueZ versions spell "nothing serves this service" differently, and all read as one plain answer.
import { describe, expect, mock, test } from "bun:test";

import type { Device1, ObjectPath } from "../../../../src/bluez/types";
import type { ProfileOutcome } from "../../../../src/devices/details/model";
import { format } from "../../cockpit-format";
import { gettext } from "../../gettext";

mock.module("cockpit", () => ({ default: { gettext, format, message: (problem: string) => problem } }));

const { detailRows, profileOutcome, profiles, services } = await import("../../../../src/devices/details/model");

const PHONE: Device1 = {
    Address: "00:11:22:33:44:01",
    AddressType: "public",
    Alias: "Example Phone",
    Adapter: "/org/bluez/hci0" as ObjectPath,
    Class: 0x5a020c,
    Appearance: 0,
    Modalias: "bluetooth:v000Fp1200d1436",
    RSSI: -79,
    TxPower: 0,
    Paired: true,
    Connected: false,
    Trusted: false,
    Blocked: false,
    LegacyPairing: false,
    ServicesResolved: true,
};
const LE_KEYBOARD: Device1 = {
    Address: "00:11:22:33:44:02",
    AddressType: "random",
    Alias: "Example Keyboard",
    Adapter: "/org/bluez/hci0" as ObjectPath,
    Appearance: 0x03c1,
    Modalias: "usb:v1D6Bp0246d0540",
    UUIDs: ["00001812-0000-1000-8000-00805f9b34fb"],
    Paired: true,
    Connected: true,
    Trusted: true,
    Blocked: false,
    LegacyPairing: false,
    ServicesResolved: true,
};

describe("detailRows", () => {
    // The address type and the kind translate when the rows are built, not when the module loads.
    test("the address type and the kind go through gettext when the rows are built", async () => {
        await gettext.withImplementation((text) => `[${text}]`, async () => {
            expect(detailRows(LE_KEYBOARD, undefined)).toEqual(
                expect.arrayContaining([
                    { term: "[Address type]", value: "[Random]" },
                    { term: "[Type]", value: "[Input device]" },
                ]),
            );
        });
    });

    test("a paired phone mid-scan with a battery reading shows every row but appearance 0", () => {
        expect(detailRows(PHONE, { Percentage: 80, Source: "HFP 1.7" })).toEqual([
            { term: "Address", value: "00:11:22:33:44:01", monospace: true },
            { term: "Address type", value: "Public" },
            { term: "Type", value: "Phone" },
            { term: "Class", value: "Phone, smartphone (networking, capturing, object transfer, telephony)" },
            { term: "Vendor and product", value: "Broadcom (000f:1200, Bluetooth SIG)" },
            { term: "Battery", value: "80% (HFP 1.7)" },
            { term: "Signal strength", value: "-79 dBm" },
            { term: "Transmit power", value: "0 dBm" },
        ]);
    });

    test("an LE keyboard out of discovery with no battery shows its appearance and USB vendor", () => {
        expect(detailRows(LE_KEYBOARD, undefined)).toEqual([
            { term: "Address", value: "00:11:22:33:44:02", monospace: true },
            { term: "Address type", value: "Random" },
            { term: "Type", value: "Input device" },
            { term: "Appearance", value: "HID, keyboard" },
            { term: "Vendor and product", value: "1d6b:0246 (USB)" },
        ]);
    });

    test.each([
        ["keyboard and pointing combo", 0x0005c0, "Peripheral, keyboard, pointing"],
        ["gamepad", 0x000508, "Peripheral, gamepad"],
        ["uncategorized major keeps its raw minor", 0x001f04, "Uncategorized, minor 1"],
        ["loudspeaker with its service bits", 0x240414, "Audio video, loudspeaker (rendering, audio)"],
        ["LAN access point, an acronym the SIG spells in capitals", 0x000300, "LAN"],
    ])("class row for a %s", (_name, cod, expected) => {
        const rows = detailRows({ ...LE_KEYBOARD, Class: cod }, undefined);

        expect(rows.find((row) => row.term === "Class")?.value).toBe(expected);
    });

    test.each([
        ["HVAC", 0x0600, "HVAC"],
        ["AV equipment", 0x09c0, "AV equipment"],
        ["generic watch", 0x00c0, "Watch"],
    ] as const)("the appearance row reads the category's word: %s", (_name, appearance, expected) => {
        const rows = detailRows({ ...LE_KEYBOARD, Appearance: appearance }, undefined);

        expect(rows.find((row) => row.term === "Appearance")?.value).toBe(expected);
    });

    test("a battery without a source, and a class of zero, are a bare percentage and no class row", () => {
        const rows = detailRows({ ...LE_KEYBOARD, Class: 0 }, { Percentage: 15 });

        expect(rows.map((row) => row.term)).not.toContain("Class");
        expect(rows.find((row) => row.term === "Battery")?.value).toBe("15%");
    });

    test("a SIG company id the page does not name stays a number, labelled as the SIG's", () => {
        const rows = detailRows({ ...PHONE, Modalias: "bluetooth:v2B8Ap0001d0100" }, undefined);

        expect(rows.find((row) => row.term === "Vendor and product")?.value).toBe("2b8a:0001 (Bluetooth SIG)");
    });

    test("the LE report's 127 for an unavailable RSSI is no signal row", () => {
        const rows = detailRows({ ...LE_KEYBOARD, RSSI: 127 }, undefined);

        expect(rows.map((row) => row.term)).not.toContain("Signal strength");
    });
});

describe("services and profiles", () => {
    const uuids = [
        "0000110b-0000-1000-8000-00805f9b34fb",
        "00001115-0000-1000-8000-00805f9b34fb",
        "6e400001-b5a3-f393-e0a9-e50e24dcca9e",
        "0x1812",
    ];

    test("every service is named by its SIG label, its number, or nothing for a vendor UUID, with the UUID kept in full", () => {
        expect(services({ UUIDs: uuids })).toEqual([
            { uuid: "0000110b-0000-1000-8000-00805f9b34fb", name: "Audio Sink" },
            { uuid: "00001115-0000-1000-8000-00805f9b34fb", name: "0x1115" },
            { uuid: "6e400001-b5a3-f393-e0a9-e50e24dcca9e", name: null },
            { uuid: "00001812-0000-1000-8000-00805f9b34fb", name: "HID over GATT" },
        ]);
    });

    test("a service's label goes through gettext when the rows are built; a number and a vendor UUID carry none", async () => {
        await gettext.withImplementation(
            (text) => `[${text}]`,
            async () => {
                expect(services({ UUIDs: uuids }).map(({ name }) => name)).toEqual([
                    "[Audio Sink]",
                    "0x1115",
                    null,
                    "[HID over GATT]",
                ]);
            },
        );
    });

    test("Connect is offered for A2DP and PAN, not for HID over GATT or a vendor service", () => {
        expect(profiles(services({ UUIDs: uuids })).map(({ uuid }) => uuid)).toEqual([
            "0000110b-0000-1000-8000-00805f9b34fb",
            "00001115-0000-1000-8000-00805f9b34fb",
        ]);
    });
});

describe("profileOutcome", () => {
    const unavailable = {
        kind: "unavailable",
        sentence: "This service is not available on this system.",
        tier: "nothing-to-do",
    };

    /** The outcome with the answer's detail left out: it is the raw reply text, not the fact under test. */
    function summary(outcome: ProfileOutcome | null): unknown {
        if (outcome?.kind === "unavailable") {
            return { kind: outcome.kind, sentence: outcome.answer.sentence, tier: outcome.answer.tier };
        }

        return outcome;
    }

    test.each([
        [
            "5.87 names the profile",
            "ConnectProfile",
            { name: "org.bluez.Error.BREDR.ProfileUnavailable", message: "" },
            unavailable,
        ],
        [
            "5.72 spells it in Failed",
            "ConnectProfile",
            { name: "org.bluez.Error.Failed", message: "br-connection-profile-unavailable" },
            unavailable,
        ],
        [
            "5.72 with no handler spells it in NotAvailable",
            "ConnectProfile",
            { name: "org.bluez.Error.NotAvailable", message: "br-connection-profile-unavailable" },
            unavailable,
        ],
        [
            "5.50 with no handler answers NotAvailable's stock text",
            "ConnectProfile",
            { name: "org.bluez.Error.NotAvailable", message: "Operation currently not available" },
            unavailable,
        ],
        [
            "a GATT service has no connection of its own",
            "DisconnectProfile",
            { name: "org.bluez.Error.InvalidArguments", message: "" },
            unavailable,
        ],
        [
            "InvalidArguments on Connect is not a missing service: 5.50, 5.72, 5.87 and master name that otherwise",
            "ConnectProfile",
            { name: "org.bluez.Error.InvalidArguments", message: "" },
            null,
        ],
        [
            "5.50 disconnecting a profile already down",
            "DisconnectProfile",
            { name: "org.bluez.Error.Failed", message: "Operation already in progress" },
            { kind: "already-down" },
        ],
        [
            "connecting an unreachable device is the tiered alert's",
            "ConnectProfile",
            { name: "org.bluez.Error.Failed", message: "br-connection-page-timeout" },
            null,
        ],
        [
            "EALREADY on Connect is not a disconnect's success",
            "ConnectProfile",
            { name: "org.bluez.Error.Failed", message: "Operation already in progress" },
            null,
        ],
        ["a Cockpit problem has no BlueZ name", "ConnectProfile", { problem: "access-denied", message: "" }, null],
    ] as const)("%s", (_name, method, reply, expected) => {
        expect(summary(profileOutcome(method, reply))).toEqual(expected);
    });
});
