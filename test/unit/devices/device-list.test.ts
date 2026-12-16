// What drifts silently: the group names are body rows of one table, not the head of a table each. Under PatternFly's
// grid breakpoint the table head is hidden, so a group name in it leaves the stacked layout; and a table per group
// lays out two column grids, whose Status cells and action buttons drift apart with each group's content.
import { describe, expect, mock, test } from "bun:test";

import type { Battery1, Device1, ObjectPath } from "../../../src/bluez/types";
import { format } from "../cockpit-format";
import { device, HCI0, KEYBOARD, PHONE, SPEAKER } from "./fixtures";

// the rows reach the page's BlueZ store at run time; that module's imports of Cockpit's client and superuser would
// open channels at load time, and the alert's imports of Cockpit's hooks ask for the user then. The store's one
// read is refused, so it reports a failed connection and lists nothing, which the markup under test never shows.
mock.module("cockpit", () => ({
    default: {
        gettext: (text: string) => text,
        format,
        message: (problem: string) => problem,
        dbus: () => ({
            call: () => Promise.reject(new Error("no bus")),
            subscribe: () => undefined,
            addEventListener: () => undefined,
            close: () => undefined,
        }),
        user: () => Promise.resolve(null),
        addEventListener: () => undefined,
    },
}));
mock.module("superuser", () => ({ superuser: { addEventListener: () => undefined } }));
// the alert's admin-access button is never rendered here, and its module reaches Cockpit's hooks module, which
// another test file in the same run may have mocked without the exports it needs
mock.module("superuser-dialogs", () => ({ SuperuserButton: () => null }));

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { WithDialogs } = await import("dialogs");
const { DeviceList } = await import("../../../src/devices/device-list");
type DeviceListProps = import("../../../src/devices/device-list").DeviceListProps;

const SPEAKER_ADDRESS = "00:11:22:33:44:01";
const KEYBOARD_ADDRESS = "00:11:22:33:44:02";
const PHONE_ADDRESS = "00:11:22:33:44:03";
// connected first, then by name: the speaker leads the keyboard
const DEVICES = new Map<ObjectPath, Device1>([
    [KEYBOARD, device(KEYBOARD_ADDRESS, "Desk keyboard", { Paired: true })],
    [SPEAKER, device(SPEAKER_ADDRESS, "Kitchen speaker", { Paired: true, Connected: true })],
    [PHONE, device(PHONE_ADDRESS, "Pocket phone", { RSSI: -60 })],
]);
const ALL_PAIRED = new Map<ObjectPath, Device1>([
    ...DEVICES,
    [PHONE, device(PHONE_ADDRESS, "Pocket phone", { Paired: true })],
]);
const NO_BATTERIES = new Map<ObjectPath, Battery1>();
const SPEAKER_BATTERY = new Map<ObjectPath, Battery1>([[SPEAKER, { Percentage: 80 }]]);
const bluez: DeviceListProps["bluez"] = { call: () => Promise.resolve([]), setProperty: () => Promise.resolve() };

/** One group as the markup shows it: its label cell, and its rows in order, the label row by its text and a device row by its address. */
interface GroupShape {
    readonly group: string | undefined;
    readonly label: string | null;
    readonly scope: string | null;
    readonly colSpan: number | null;
    readonly rows: readonly (string | null)[];
}

/** One rendering: what the list is given, and the tables, head columns and groups a reader of the markup sees. */
interface Scene {
    readonly devices: ReadonlyMap<ObjectPath, Device1>;
    readonly batteries: ReadonlyMap<ObjectPath, Battery1>;
    readonly scanning: boolean;
    readonly columns: readonly string[];
    readonly groups: readonly GroupShape[];
}

const PAIRED_TWO = (colSpan: number): GroupShape => ({
    group: "paired",
    label: "Paired (2)",
    scope: "rowgroup",
    colSpan,
    rows: ["Paired (2)", SPEAKER_ADDRESS, KEYBOARD_ADDRESS],
});
const UNPAIRED_ONE = (colSpan: number): GroupShape => ({
    group: "unpaired",
    label: "Unpaired (1)",
    scope: "rowgroup",
    colSpan,
    rows: ["Unpaired (1)", PHONE_ADDRESS],
});

const SCENES: readonly (readonly [name: string, scene: Scene])[] = [
    [
        "no optional column: one head, then Paired and Unpaired as row groups under it",
        {
            devices: DEVICES,
            batteries: NO_BATTERIES,
            scanning: false,
            columns: ["Device", "Status", "Actions"],
            groups: [PAIRED_TWO(3), UNPAIRED_ONE(3)],
        },
    ],
    [
        "a battery and a scan with a reading add their columns, and each label spans them",
        {
            devices: DEVICES,
            batteries: SPEAKER_BATTERY,
            scanning: true,
            columns: ["Device", "Status", "Battery", "Signal", "Actions"],
            groups: [PAIRED_TWO(5), UNPAIRED_ONE(5)],
        },
    ],
    [
        "a group with no devices has no row group",
        {
            devices: ALL_PAIRED,
            batteries: NO_BATTERIES,
            scanning: false,
            columns: ["Device", "Status", "Actions"],
            groups: [
                {
                    group: "paired",
                    label: "Paired (3)",
                    scope: "rowgroup",
                    colSpan: 3,
                    rows: ["Paired (3)", SPEAKER_ADDRESS, KEYBOARD_ADDRESS, PHONE_ADDRESS],
                },
            ],
        },
    ],
];

function structure(
    host: HTMLElement,
): Pick<Scene, "columns" | "groups"> & { tables: number; heads: number; bodies: number } {
    const groups = [...host.querySelectorAll<HTMLElement>('tbody[data-testid="device-group"]')].map((group) => {
        const label = group.querySelector<HTMLTableCellElement>('th[data-testid="group-count"]');

        return {
            group: group.dataset.group,
            label: label?.textContent ?? null,
            scope: label?.getAttribute("scope") ?? null,
            colSpan: label?.colSpan ?? null,
            rows: [...group.querySelectorAll("tr")].map((row) => row.getAttribute("data-address") ?? row.textContent),
        };
    });

    return {
        tables: host.querySelectorAll("table").length,
        heads: host.querySelectorAll("thead").length,
        bodies: host.querySelectorAll("tbody").length,
        columns: [...host.querySelectorAll("thead th")].map((cell) => cell.textContent ?? ""),
        groups,
    };
}

describe("DeviceList", () => {
    test.each(SCENES)("%s", async (_name, scene) => {
        const host = document.createElement("div");
        document.body.append(host);
        const root = createRoot(host);
        const props: DeviceListProps = {
            devices: scene.devices,
            batteries: scene.batteries,
            scanning: scene.scanning,
            adapter: HCI0,
            radioActions: true,
            scanBar: null,
            bluez,
            onDetails: () => undefined,
        };

        try {
            await act(async () => {
                root.render(createElement(WithDialogs, null, createElement(DeviceList, props)));
            });

            expect(structure(host)).toEqual({
                tables: 1,
                heads: 1,
                bodies: scene.groups.length,
                columns: scene.columns,
                groups: scene.groups,
            });
        } finally {
            act(() => root.unmount());
            host.remove();
        }
    });
});
