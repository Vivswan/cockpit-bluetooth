// BlueZ's Alias getter falls back to Name, then to the address with dashes; only that last form means no name.

import type { Device1 } from "../types";

/**
 * The name BlueZ holds for a device, apart from the one it makes up: the filter's unnamed rule and the sort read it.
 *
 * @returns the alias, or null when BlueZ only had the address to offer
 */
export function deviceName(device: Pick<Device1, "Alias" | "Address">): string | null {
    if (device.Alias === device.Address.replaceAll(":", "-")) {
        return null;
    }

    return device.Alias;
}

/**
 * The name the page shows for a device: the row, the details title, the dialogs and the alerts.
 *
 * @returns the alias, or the colon-separated address when BlueZ offered no name or a raw read carried no alias
 */
export function shownName(device: Pick<Device1, "Alias" | "Address">): string {
    return deviceName(device) || device.Address;
}
