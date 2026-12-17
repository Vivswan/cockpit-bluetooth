import { describe, expect, test } from "bun:test";

import { deviceAddress } from "../../../src/bluez/object-path";
import type { ObjectPath } from "../../../src/bluez/types";

const path = (text: string): ObjectPath => text as ObjectPath;

describe("deviceAddress", () => {
    test.each([
        ["/org/bluez/hci0/dev_00_11_22_33_44_03", "00:11:22:33:44:03"],
        ["/org/bluez/hci1/dev_AA_BB_CC_DD_EE_FF", "AA:BB:CC:DD:EE:FF"],
    ])("%s carries %s", (text, address) => {
        expect(deviceAddress(path(text))).toBe(address);
    });

    test.each([
        ["/org/bluez/hci0", "an adapter path"],
        ["/org/bluez/hci0/dev_00_11_22", "a path with too few octets"],
        ["/org/bluez/hci0/dev_00_11_22_33_44_03/fd0", "a child of a device"],
    ])("%s stays as it is: %s", (text) => {
        expect(deviceAddress(path(text))).toBe(text);
    });
});
