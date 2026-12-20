// Hand-written devices for the unit tests of the list: one adapter, device paths on it, and a Device1 with every
// required property.
import type { Device1, ObjectPath } from "../../../src/bluez/types";

// NAMELESS is a device BlueZ knows by address alone: its alias is BlueZ's dashed fallback, which is no name.

export const HCI0 = "/org/bluez/hci0" as ObjectPath;
export const SPEAKER = "/org/bluez/hci0/dev_00_11_22_33_44_01" as ObjectPath;
export const KEYBOARD = "/org/bluez/hci0/dev_00_11_22_33_44_02" as ObjectPath;
export const PHONE = "/org/bluez/hci0/dev_00_11_22_33_44_03" as ObjectPath;
export const NAMELESS = "/org/bluez/hci0/dev_00_11_22_33_44_05" as ObjectPath;
export const NAMELESS_ADDRESS = "00:11:22:33:44:05";
export const NAMELESS_ALIAS = "00-11-22-33-44-05";

/** A device of HCI0 with every required Device1 property, `flags` over the defaults. */
export function device(address: string, alias: string, flags: Partial<Device1> = {}): Device1 {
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
