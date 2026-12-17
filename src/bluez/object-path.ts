// What a BlueZ object path says by itself: a device's path ends in its address, `dev_` and the six octets joined by
// underscores (/org/bluez/hci0/dev_00_11_22_33_44_01), so the address is readable before any property arrives.

import type { ObjectPath } from "./types";

const DEVICE_SEGMENT = /\/dev_([0-9A-Fa-f]{2}(?:_[0-9A-Fa-f]{2}){5})$/;

/** The address a device path carries, colon-separated as BlueZ reports Address; any other path unchanged. */
export function deviceAddress(path: ObjectPath): string {
    const match = DEVICE_SEGMENT.exec(path);
    return match === null ? path : match[1].replaceAll("_", ":");
}
