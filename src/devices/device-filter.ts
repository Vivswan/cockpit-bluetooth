// Which devices the list shows, in which group, in which order.
//   search non-empty  -> every hit, named or not, by alias, name or address with case and separators ignored
//   search empty      -> everything, minus unnamed discoveries while "Hide unnamed devices" is on
//   kept regardless   -> paired, connected, trusted or blocked devices, named or not

import { deviceName } from "../bluez/decode/alias";
import type { Device1, ObjectPath } from "../bluez/types";

const IGNORED_IN_SEARCH = /[\s:._-]/g;

/** One device as the list handles it. */
export interface DeviceEntry {
    readonly path: ObjectPath;
    readonly device: Device1;
}

/** What the toolbar asks for. */
export interface ListFilter {
    readonly search: string;
    readonly hideUnnamed: boolean;
}

/** The two groups in display order, whether a search is active, and how many unnamed devices the checkbox hides. */
export interface DeviceGroups {
    readonly paired: readonly DeviceEntry[];
    readonly unpaired: readonly DeviceEntry[];
    /** The search has text: the groups hold its matches, named or not. */
    readonly searching: boolean;
    readonly hiddenUnnamed: number;
}

/**
 * Both sides of a search, made comparable: one Unicode form (NFKC), one case, and no separators. Lower case first
 * takes the capital sharp s to the small one; upper case then takes the sharp s to SS and both sigma forms, medial
 * and final, to the capital, so the two sides fold alike.
 */
function fold(text: string): string {
    return text.normalize("NFKC").toLowerCase().toUpperCase().replace(IGNORED_IN_SEARCH, "");
}

/** Whether a device matches a folded search by alias, name or address, folded alike. */
function matchesSearch(device: Device1, needle: string): boolean {
    const fields = [device.Alias, device.Name ?? "", device.Address];

    return fields.some((field) => fold(field).includes(needle));
}

function keptWhenUnnamed(device: Device1): boolean {
    return device.Paired || device.Connected || device.Trusted || device.Blocked;
}

/** Connected first, then by name with unnamed devices last, then by address (names that collate equally too). */
function compareEntries(a: DeviceEntry, b: DeviceEntry): number {
    if (a.device.Connected !== b.device.Connected) {
        return a.device.Connected ? -1 : 1;
    }

    const nameA = deviceName(a.device);
    const nameB = deviceName(b.device);
    if (nameA !== null && nameB !== null) {
        const byName = nameA.localeCompare(nameB);
        if (byName !== 0) return byName;
    } else if ((nameA === null) !== (nameB === null)) {
        return nameA === null ? 1 : -1;
    }

    return a.device.Address.localeCompare(b.device.Address);
}

/** Group one adapter's devices for the list. */
export function groupDevices(
    devices: ReadonlyMap<ObjectPath, Device1>,
    adapter: ObjectPath,
    filter: ListFilter,
): DeviceGroups {
    const paired: DeviceEntry[] = [];
    const unpaired: DeviceEntry[] = [];
    let hiddenUnnamed = 0;
    const searching = filter.search.trim() !== "";
    const needle = fold(filter.search);

    for (const [path, device] of devices) {
        if (device.Adapter !== adapter) continue;

        if (searching) {
            if (!matchesSearch(device, needle)) continue;
        } else if (filter.hideUnnamed && deviceName(device) === null && !keptWhenUnnamed(device)) {
            hiddenUnnamed += 1;
            continue;
        }

        (device.Paired ? paired : unpaired).push({ path, device });
    }

    return { paired: paired.sort(compareEntries), unpaired: unpaired.sort(compareEntries), searching, hiddenUnnamed };
}
