// What drifts silently: the list rules are design decisions no BlueZ property enforces. An unnamed discovery
// hides by default yet an address search reveals it, a trusted unnamed device never hides, and a connected
// device sorts first whatever its name.
import { describe, expect, test } from "bun:test";
import type { Device1, ObjectPath } from "../../../src/bluez/types";
import { groupDevices } from "../../../src/devices/device-filter";

const HCI0 = "/org/bluez/hci0" as ObjectPath;
const HCI1 = "/org/bluez/hci1" as ObjectPath;

function device(address: string, alias: string, flags: Partial<Device1> = {}): Device1 {
    return {
        Address: address,
        AddressType: "public",
        Alias: alias,
        Adapter: HCI0,
        Paired: false,
        Connected: false,
        Trusted: false,
        Blocked: false,
        LegacyPairing: false,
        ServicesResolved: false,
        ...flags,
    };
}

const SPEAKER = "/org/bluez/hci0/dev_00_11_22_33_44_01" as ObjectPath;
const KEYBOARD = "/org/bluez/hci0/dev_00_11_22_33_44_02" as ObjectPath;
const PHONE = "/org/bluez/hci0/dev_00_11_22_33_44_03" as ObjectPath;
const MOUSE = "/org/bluez/hci0/dev_AA_BB_CC_DD_EE_04" as ObjectPath;
const UNNAMED = "/org/bluez/hci0/dev_00_11_22_33_44_05" as ObjectPath;
const UNNAMED_TRUSTED = "/org/bluez/hci0/dev_00_11_22_33_44_06" as ObjectPath;
const OTHER_ADAPTER = "/org/bluez/hci1/dev_00_11_22_33_44_07" as ObjectPath;
const ECOLE_COMPOSED = "/org/bluez/hci0/dev_00_11_22_33_44_09" as ObjectPath;
const ECOLE_COMBINING = "/org/bluez/hci0/dev_00_11_22_33_44_08" as ObjectPath;

const DEVICES = new Map<ObjectPath, Device1>([
    [MOUSE, device("AA:BB:CC:DD:EE:04", "Travel mouse", { Paired: true, Blocked: true })],
    [KEYBOARD, device("00:11:22:33:44:02", "Desk keyboard", { Paired: true })],
    [SPEAKER, device("00:11:22:33:44:01", "Kitchen speaker", { Paired: true, Connected: true, Trusted: true })],
    [UNNAMED, device("00:11:22:33:44:05", "00-11-22-33-44-05")],
    [PHONE, device("00:11:22:33:44:03", "Pocket", { Name: "Test phone" })],
    [UNNAMED_TRUSTED, device("00:11:22:33:44:06", "00-11-22-33-44-06", { Trusted: true })],
    [OTHER_ADAPTER, device("00:11:22:33:44:07", "Elsewhere", { Adapter: HCI1 })],
]);

const paths = (entries: readonly { path: ObjectPath }[]): ObjectPath[] => entries.map((entry) => entry.path);

describe("groupDevices", () => {
    test("default view: connected first, names in order, unnamed hidden and counted, other adapters absent", () => {
        const groups = groupDevices(DEVICES, HCI0, { search: "", hideUnnamed: true });

        expect(paths(groups.paired)).toEqual([SPEAKER, KEYBOARD, MOUSE]);
        expect(paths(groups.unpaired)).toEqual([PHONE, UNNAMED_TRUSTED]);
        expect(groups.hiddenUnnamed).toBe(1);
    });

    test("showing unnamed devices puts them after the named ones", () => {
        const groups = groupDevices(DEVICES, HCI0, { search: "", hideUnnamed: false });

        expect(paths(groups.unpaired)).toEqual([PHONE, UNNAMED, UNNAMED_TRUSTED]);
        expect(groups.hiddenUnnamed).toBe(0);
    });

    test("an address search ignores separators and case and reveals a hidden unnamed device", () => {
        const groups = groupDevices(DEVICES, HCI0, { search: "0011-22 33:44:05", hideUnnamed: true });

        expect(paths(groups.paired)).toEqual([]);
        expect(paths(groups.unpaired)).toEqual([UNNAMED]);
        expect(groups.hiddenUnnamed).toBe(0);
        // the address alone, in the other case, with an alias that says nothing of it
        expect(paths(groupDevices(DEVICES, HCI0, { search: "aAbb:CC", hideUnnamed: true }).paired)).toEqual([MOUSE]);
    });

    test("a name search matches the alias or the original name in any case", () => {
        expect(paths(groupDevices(DEVICES, HCI0, { search: "KEYBOARD", hideUnnamed: true }).paired)).toEqual([
            KEYBOARD,
        ]);
        expect(paths(groupDevices(DEVICES, HCI0, { search: "test ph", hideUnnamed: true }).unpaired)).toEqual([PHONE]);
        expect(paths(groupDevices(DEVICES, HCI0, { search: "pocket", hideUnnamed: true }).unpaired)).toEqual([PHONE]);
    });

    test("names that collate equally fall back to the address, and a search finds either spelling", () => {
        const twins = new Map<ObjectPath, Device1>([
            [ECOLE_COMPOSED, device("00:11:22:33:44:09", "\u00c9cole")],
            [ECOLE_COMBINING, device("00:11:22:33:44:08", "E\u0301cole")],
        ]);

        expect(paths(groupDevices(twins, HCI0, { search: "", hideUnnamed: true }).unpaired)).toEqual([
            ECOLE_COMBINING,
            ECOLE_COMPOSED,
        ]);
        for (const search of ["\u00e9cole", "e\u0301cole", "E\u0301COLE"]) {
            expect(paths(groupDevices(twins, HCI0, { search, hideUnnamed: true }).unpaired)).toEqual([
                ECOLE_COMBINING,
                ECOLE_COMPOSED,
            ]);
        }
    });

    test("a search folds case without the final sigma or the sharp s getting in the way", () => {
        const street = new Map<ObjectPath, Device1>([[MOUSE, device("AA:BB:CC:DD:EE:04", "STRA\u1e9eE")]]);
        expect(paths(groupDevices(street, HCI0, { search: "stra\u00dfe", hideUnnamed: true }).unpaired)).toEqual([
            MOUSE,
        ]);

        const greek = new Map<ObjectPath, Device1>([
            [PHONE, device("00:11:22:33:44:03", "\u039a\u039f\u03a3\u039c\u039f\u03a3")],
        ]);

        expect(paths(groupDevices(greek, HCI0, { search: "\u039a\u039f\u03a3", hideUnnamed: true }).unpaired)).toEqual([
            PHONE,
        ]);
        expect(paths(groupDevices(greek, HCI0, { search: "\u03ba\u03bf\u03c2", hideUnnamed: true }).unpaired)).toEqual([
            PHONE,
        ]);
    });
});
