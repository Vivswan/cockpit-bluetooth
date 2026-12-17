// What drifts silently: which card a device lands in is Paired alone (a connected or trusted unpaired device stays
// with the other devices), each card counts and empties on its own rows, and the toolbar's Clear filters shows while
// a filter is active, clears both filters, and leaves the focus on the search field as it goes.
import { describe, expect, mock, test } from "bun:test";

import type { Battery1, Device1, ObjectPath } from "../../../src/bluez/types";
import { cockpitModule, superuserModule } from "../cockpit-modules";
import { gettext } from "../gettext";
import { device, HCI0, KEYBOARD, NAMELESS, NAMELESS_ADDRESS, NAMELESS_ALIAS, PHONE, SPEAKER } from "./fixtures";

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
// a device whose alias is its own address
const SELF_NAMED = "/org/bluez/hci0/dev_00_11_22_33_44_04" as ObjectPath;
const SELF_NAMED_ADDRESS = "00:11:22:33:44:04";
// two paired (connected first, then by name: the speaker leads the keyboard) and one other, connected and trusted
// yet unpaired, so it stays with the other devices
const DEVICES = new Map<ObjectPath, Device1>([
    [KEYBOARD, device(KEYBOARD_ADDRESS, "Desk keyboard", { Paired: true })],
    [SPEAKER, device(SPEAKER_ADDRESS, "Kitchen speaker", { Paired: true, Connected: true })],
    [PHONE, device(PHONE_ADDRESS, "Pocket phone", { Connected: true, Trusted: true, RSSI: -60 })],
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
const PLAIN_COLUMNS = ["Device", "Status", "Actions"];
// The sentence under "No other devices" from the adapter's readings: with the adapter off, "put a device in pairing
// mode" would send the reader to a step that cannot work yet, and a switched-off radio powers the adapter off too,
// so the switch is what the sentence names then.
const EMPTY_STATE_SENTENCES: readonly (readonly [powered: boolean, switchedOff: boolean, sentence: string])[] = [
    [true, false, "Put a device in pairing mode near this computer."],
    [false, false, "Turn Bluetooth on to find devices."],
    [false, true, "Switch the radio on to find devices."],
    [true, true, "Switch the radio on to find devices."],
];

/**
 * One card as the markup shows it: its group, its heading with the count, its head columns, its rows by address, or
 * its empty state's title and body (the body stands, empty, under a title alone).
 */
interface CardShape {
    readonly group: string | undefined;
    readonly heading: string | null;
    readonly count: string | null;
    readonly columns: readonly string[];
    readonly rows: readonly (string | null)[];
    readonly empty: readonly (string | null)[] | null;
}

/** One rendering: what the list is given, and the two cards a reader of the markup sees. */
interface Scene {
    readonly devices: ReadonlyMap<ObjectPath, Device1>;
    readonly batteries: ReadonlyMap<ObjectPath, Battery1>;
    readonly scanning: boolean;
    readonly cards: readonly CardShape[];
}

const PAIRED_TWO = (columns: readonly string[]): CardShape => ({
    group: "paired",
    heading: "Paired devices (2)",
    count: "2",
    columns,
    rows: [SPEAKER_ADDRESS, KEYBOARD_ADDRESS],
    empty: null,
});
const OTHER_ONE = (columns: readonly string[]): CardShape => ({
    group: "unpaired",
    heading: "Other devices (1)",
    count: "1",
    columns,
    rows: [PHONE_ADDRESS],
    empty: null,
});

const SCENES: readonly (readonly [name: string, scene: Scene])[] = [
    [
        "two paired and one connected, trusted, unpaired device: two cards, Paired alone picks the card",
        {
            devices: DEVICES,
            batteries: NO_BATTERIES,
            scanning: false,
            cards: [PAIRED_TWO(PLAIN_COLUMNS), OTHER_ONE(PLAIN_COLUMNS)],
        },
    ],
    [
        "a battery and a scan with a reading add their columns to the card whose rows have them",
        {
            devices: DEVICES,
            batteries: SPEAKER_BATTERY,
            scanning: true,
            cards: [
                PAIRED_TWO(["Device", "Status", "Battery", "Actions"]),
                OTHER_ONE(["Device", "Status", "Signal", "Actions"]),
            ],
        },
    ],
    [
        "every device paired: the other card stands empty with its sentence",
        {
            devices: ALL_PAIRED,
            batteries: NO_BATTERIES,
            scanning: false,
            cards: [
                {
                    group: "paired",
                    heading: "Paired devices (3)",
                    count: "3",
                    columns: PLAIN_COLUMNS,
                    rows: [SPEAKER_ADDRESS, KEYBOARD_ADDRESS, PHONE_ADDRESS],
                    empty: null,
                },
                {
                    group: "unpaired",
                    heading: "Other devices (0)",
                    count: "0",
                    columns: [],
                    rows: [],
                    empty: ["No other devices", "Put a device in pairing mode near this computer."],
                },
            ],
        },
    ],
    [
        "no device at all: both cards stand empty, the paired one under its title alone",
        {
            devices: new Map(),
            batteries: NO_BATTERIES,
            scanning: false,
            cards: [
                {
                    group: "paired",
                    heading: "Paired devices (0)",
                    count: "0",
                    columns: [],
                    rows: [],
                    empty: ["No paired devices", ""],
                },
                {
                    group: "unpaired",
                    heading: "Other devices (0)",
                    count: "0",
                    columns: [],
                    rows: [],
                    empty: ["No other devices", "Put a device in pairing mode near this computer."],
                },
            ],
        },
    ],
];

function cards(host: HTMLElement): readonly CardShape[] {
    return [...host.querySelectorAll<HTMLElement>('[data-testid="device-card"]')].map((card) => {
        const heading = card.querySelector<HTMLElement>('h2[data-testid="group-count"]');
        const empty = card.querySelector(".pf-v6-c-empty-state");

        return {
            group: card.dataset.group,
            heading: heading?.textContent ?? null,
            count: heading?.dataset.count ?? null,
            columns: [...card.querySelectorAll("thead th")].map((cell) => cell.textContent ?? ""),
            rows: [...card.querySelectorAll('[data-testid="device-row"]')].map((row) =>
                row.getAttribute("data-address"),
            ),
            empty:
                empty === null
                    ? null
                    : [
                          empty.querySelector(".pf-v6-c-empty-state__title-text")?.textContent ?? null,
                          empty.querySelector(".pf-v6-c-empty-state__body")?.textContent ?? null,
                      ],
        };
    });
}

/** The toolbar's Clear filters, when a filter is active. */
function clearFilters(host: HTMLElement): HTMLButtonElement | null {
    return host.querySelector<HTMLButtonElement>('[data-action="clear-filters"]');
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

/** The labels the first row's main button holds, in the stack's order, the shown one marked with a star. */
function stackLabels(host: HTMLElement): readonly string[] {
    const button = 'td:last-child button[data-action]:not([data-action="menu"])';
    const stack = host.querySelector(`[data-testid="device-row"] ${button} .main-action`);

    return [...(stack?.children ?? [])].map(
        (span) => `${span.getAttribute("aria-hidden") === "true" ? "" : "*"}${span.textContent ?? ""}`,
    );
}

/** Each row's kind badge word. */
function badgeWords(host: HTMLElement): readonly (string | null)[] {
    return [...host.querySelectorAll('[data-testid="kind-badge"]')].map((badge) => badge.textContent);
}

describe("DeviceList", () => {
    test.each(SCENES)("%s", async (_name, scene) => {
        const { devices, batteries, scanning } = scene;

        expect(await rendered({ devices, batteries, scanning }, cards)).toEqual(scene.cards);
    });

    // Clear filters shows in the toolbar while a filter is active, a hidden unnamed device included, and leaves with
    // the filters it clears, so the focus it held moves to the search field.
    test("Clear filters shows for a hidden unnamed device; it unhides, unchecks, focuses the search", async () => {
        const unnamedToo = new Map<ObjectPath, Device1>([
            ...DEVICES,
            [NAMELESS, device(NAMELESS_ADDRESS, NAMELESS_ALIAS)],
        ]);

        await rendered({ devices: unnamedToo }, async (host) => {
            expect(cards(host).map(({ rows }) => rows)).toEqual([[SPEAKER_ADDRESS, KEYBOARD_ADDRESS], [PHONE_ADDRESS]]);
            const clear = clearFilters(host);
            expect(clear).not.toBeNull();

            clear?.focus();
            await act(async () => clear?.click());
            expect(cards(host).map(({ rows }) => rows)).toEqual([
                [SPEAKER_ADDRESS, KEYBOARD_ADDRESS],
                [PHONE_ADDRESS, NAMELESS_ADDRESS],
            ]);
            expect(host.querySelector<HTMLInputElement>("#hide-unnamed")?.checked).toBe(false);
            expect(clearFilters(host)).toBeNull();
            expect(document.activeElement?.id).toBe("device-search");
        });
    });

    // BlueZ's Alias falls back to the dashed address, which the page once replaced with a placeholder name over the
    // address line; an alias that is the address showed the address twice. The one address keeps the monospace face
    // and the device-address selector, which app.scss makes selectable as one token.
    test("a name cell shows the alias, else the address once, in the monospace class under the device-address selector", async () => {
        const devices = new Map<ObjectPath, Device1>([
            [PHONE, device(PHONE_ADDRESS, "Pocket phone")],
            [SELF_NAMED, device(SELF_NAMED_ADDRESS, SELF_NAMED_ADDRESS)],
            [NAMELESS, device(NAMELESS_ADDRESS, NAMELESS_ALIAS, { Paired: true })],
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
            [NAMELESS, device(NAMELESS_ADDRESS, NAMELESS_ALIAS, { Paired: true })],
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
        "with no devices, Powered %p and the radio switched off %p, the other card's empty state says: %s",
        async (powered, switchedOff, sentence) => {
            const radio = radioModeOf(powered, switchedOff);
            const shown = await rendered({ devices: new Map(), radio }, (host) =>
                cards(host).map(({ empty }) => empty),
            );

            expect(shown).toEqual([
                ["No paired devices", ""],
                ["No other devices", sentence],
            ]);
        },
    );
});

// Every label the button holds (the five of a row at rest, Cancel pairing while a row offers it), the badge's word
// and the empty sentence translate when they render: a module-scope translation would capture English before the
// catalog loads.
test("the button's labels, the kind badge and the empty sentence go through gettext when they render", async () => {
    await gettext.withImplementation((text) => `[${text}]`, async () => {
        expect(await rendered({}, stackLabels)).toEqual(["[Details]", "[Unblock]", "*[Disconnect]", "[Connect]", "[Pair]"]);
        expect(await rendered({ pairingBusy: new Set([SPEAKER]) }, stackLabels)).toEqual([
            "[Details]",
            "*[Cancel pairing]",
            "[Unblock]",
            "[Disconnect]",
            "[Connect]",
            "[Pair]",
        ]);
        expect(await rendered({}, badgeWords)).toEqual(["[Other]", "[Other]", "[Other]"]);
        expect(await rendered({ devices: new Map() }, (host) => cards(host).map(({ empty }) => empty))).toEqual([
            ["[No paired devices]", ""],
            ["[No other devices]", "[Put a device in pairing mode near this computer.]"],
        ]);
    });
});
