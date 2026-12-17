// What drifts silently: the group names are body rows of one table, not the head of a table each. Under PatternFly's
// grid breakpoint the table head is hidden, so a group name in it leaves the stacked layout; and a table per group
// lays out two column grids, whose Status cells and action buttons drift apart with each group's content.
import { describe, expect, mock, test } from "bun:test";

import type { Battery1, Device1, ObjectPath } from "../../../src/bluez/types";
import { cockpitModule, superuserModule } from "../cockpit-modules";
import { device, HCI0, KEYBOARD, PHONE, SPEAKER } from "./fixtures";

// the rows reach the page's BlueZ store at run time; that module's imports of Cockpit's client and superuser would
// open channels at load time, and the alert's imports of Cockpit's hooks ask for the user then. The store's one
// read is refused, so it reports a failed connection and lists nothing, which the markup under test never shows.
mock.module("cockpit", cockpitModule);
mock.module("superuser", superuserModule);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { WithDialogs } = await import("dialogs");
const { DeviceList, radioModeOf } = await import("../../../src/devices/device-list");
type DeviceListProps = import("../../../src/devices/device-list").DeviceListProps;

const SPEAKER_ADDRESS = "00:11:22:33:44:01";
const KEYBOARD_ADDRESS = "00:11:22:33:44:02";
const PHONE_ADDRESS = "00:11:22:33:44:03";
// a device whose alias is its own address, and one BlueZ knows by address alone, with its dashed fallback alias
const SELF_NAMED = "/org/bluez/hci0/dev_00_11_22_33_44_04" as ObjectPath;
const SELF_NAMED_ADDRESS = "00:11:22:33:44:04";
const NAMELESS = "/org/bluez/hci0/dev_00_11_22_33_44_05" as ObjectPath;
const NAMELESS_ADDRESS = "00:11:22:33:44:05";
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
const DEFAULTS: DeviceListProps = {
    devices: DEVICES,
    batteries: NO_BATTERIES,
    scanning: false,
    adapter: HCI0,
    radio: "on",
    scanBar: null,
    bluez,
    onDetails: () => undefined,
};
// The sentence under "No devices yet" from the adapter's readings: with the adapter off, "put a device in pairing
// mode" would send the reader to a step that cannot work yet, and a switched-off radio powers the adapter off too,
// so the switch is what the sentence names then.
const EMPTY_STATE_SENTENCES: readonly (readonly [powered: boolean, switchedOff: boolean, sentence: string])[] = [
    [true, false, "Put a device in pairing mode near this computer."],
    [false, false, "Turn Bluetooth on to find devices."],
    [false, true, "Switch the radio on to find devices."],
    [true, true, "Switch the radio on to find devices."],
];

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

/** One row's name cell as a reader sees it. */
interface NameCell {
    readonly address: string;
    /** the text of the name link */
    readonly name: string | null;
    /** how many times the address appears in the row's text */
    readonly times: number;
    /** the address element's face is the monospace one */
    readonly mono: boolean;
    /** the address element sits inside the name link, not on a line under it */
    readonly inLink: boolean;
}

function nameCells(host: HTMLElement): NameCell[] {
    return [...host.querySelectorAll('[data-testid="device-row"]')].map((row) => {
        const address = row.getAttribute("data-address") ?? "";
        const shown = row.querySelector('[data-testid="device-address"]');

        return {
            address,
            name: row.querySelector('[data-testid="device-name"]')?.textContent ?? null,
            times: (row.textContent ?? "").split(address).length - 1,
            mono: shown?.classList.contains("pf-v6-u-font-family-monospace") ?? false,
            inLink: shown !== null && shown.closest('[data-testid="device-name"]') !== null,
        };
    });
}

/**
 * The Block or Forget dialog of the one device in the list, opened through its row's menu: the title and the body's
 * paragraphs. A menu item's data-action sits on its list item; the click goes to the button inside it.
 */
async function dialogOf(host: HTMLElement, action: "block" | "forget"): Promise<{ title: string; body: string[] }> {
    await act(async () => host.querySelector<HTMLButtonElement>('[data-action="menu"]')?.click());
    await act(async () => document.querySelector<HTMLButtonElement>(`[data-action="${action}"] button`)?.click());
    const dialog = document.querySelector('[data-testid="confirm-dialog"]');
    const shown = {
        title: dialog?.querySelector(".pf-v6-c-modal-box__title-text")?.textContent ?? "",
        body: [...(dialog?.querySelectorAll(".pf-v6-c-modal-box__body p") ?? [])].map((p) => p.textContent ?? ""),
    };
    await act(async () => dialog?.querySelector<HTMLButtonElement>('[data-action="cancel"]')?.click());

    return shown;
}

/** Renders the list with `props` over the defaults, hands the host to `read`, and unmounts whatever `read` did. */
async function rendered<T>(props: Partial<DeviceListProps>, read: (host: HTMLElement) => T | Promise<T>): Promise<T> {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    try {
        await act(async () => {
            root.render(createElement(WithDialogs, null, createElement(DeviceList, { ...DEFAULTS, ...props })));
        });

        return await read(host);
    } finally {
        act(() => root.unmount());
        host.remove();
    }
}

describe("DeviceList", () => {
    test.each(SCENES)("%s", async (_name, scene) => {
        const { devices, batteries, scanning } = scene;

        expect(await rendered({ devices, batteries, scanning }, structure)).toEqual({
            tables: 1,
            heads: 1,
            bodies: scene.groups.length,
            columns: scene.columns,
            groups: scene.groups,
        });
    });

    // BlueZ's Alias falls back to the dashed address, which the page once replaced with a placeholder name over the
    // address line; an alias that is the address showed the address twice. The one address keeps the monospace face
    // and the device-address selector, which app.scss makes selectable as one token.
    test("a name cell shows the alias, else the address once, in the monospace class under the device-address selector", async () => {
        const devices = new Map<ObjectPath, Device1>([
            [PHONE, device(PHONE_ADDRESS, "Pocket phone")],
            [SELF_NAMED, device(SELF_NAMED_ADDRESS, SELF_NAMED_ADDRESS)],
            [NAMELESS, device(NAMELESS_ADDRESS, "00-11-22-33-44-05", { Paired: true })],
        ]);

        expect(await rendered({ devices }, nameCells)).toEqual([
            { address: NAMELESS_ADDRESS, name: NAMELESS_ADDRESS, times: 1, mono: true, inLink: true },
            { address: SELF_NAMED_ADDRESS, name: SELF_NAMED_ADDRESS, times: 1, mono: true, inLink: true },
            { address: PHONE_ADDRESS, name: "Pocket phone", times: 1, mono: true, inLink: false },
        ]);
    });

    // The Block and Forget dialogs name the device in their title and repeat its address under the sentence; for a
    // device named by its address, the title said it already: "Forget 00:11:22:33:44:05?" over the same address.
    test("the Forget dialog repeats the address under its sentence only when the title names the device otherwise", async () => {
        const forget = "This removes its pairing and saved settings from this computer, so you may need to pair again.";
        const named = new Map<ObjectPath, Device1>([[PHONE, device(PHONE_ADDRESS, "Pocket phone", { Paired: true })]]);
        const addressNamed = new Map<ObjectPath, Device1>([
            [NAMELESS, device(NAMELESS_ADDRESS, "00-11-22-33-44-05", { Paired: true })],
        ]);

        expect(await rendered({ devices: named }, (host) => dialogOf(host, "forget"))).toEqual({
            title: "Forget Pocket phone?",
            body: [forget, PHONE_ADDRESS],
        });
        expect(await rendered({ devices: addressNamed }, (host) => dialogOf(host, "forget"))).toEqual({
            title: `Forget ${NAMELESS_ADDRESS}?`,
            body: [forget],
        });
    });

    test.each(EMPTY_STATE_SENTENCES)(
        "with no devices, Powered %p and the radio switched off %p, the empty state says: %s",
        async (powered, switchedOff, sentence) => {
            const radio = radioModeOf(powered, switchedOff);
            const shown = await rendered({ devices: new Map(), radio }, (host) => [
                host.querySelector(".pf-v6-c-empty-state__title-text")?.textContent ?? null,
                host.querySelector(".pf-v6-c-empty-state__body")?.textContent ?? null,
            ]);

            expect(shown).toEqual(["No devices yet", sentence]);
        },
    );
});
