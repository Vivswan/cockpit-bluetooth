// BlueZ's Alias getter falls back to Name, then to the address with dashes; only that last form means no name.

import type { Device1 } from "../types";

/**
 * The name a device row shows.
 *
 * @returns the alias, or null when BlueZ only had the address to offer
 */
export function deviceName(device: Pick<Device1, "Alias" | "Address">): string | null {
    if (device.Alias === device.Address.replaceAll(":", "-")) {
        return null;
    }

    return device.Alias;
}
