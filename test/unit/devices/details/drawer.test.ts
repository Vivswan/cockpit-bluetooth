// What drifts silently: BlueZ reports no state per service, so the device's one Connected picks the method each row
// leads with; and Advanced folds again for another device by the panel's key, which no component below it holds.
import { afterAll, describe, expect, mock, spyOn, test } from "bun:test";

import type { Battery1, Device1, ObjectPath } from "../../../../src/bluez/types";
import type { DetailsSelection } from "../../../../src/devices/details/drawer";
import { format } from "../../cockpit-format";
import { gettext } from "../../gettext";
import { device, KEYBOARD, NAMELESS, NAMELESS_ADDRESS, NAMELESS_ALIAS, PHONE, SPEAKER } from "../fixtures";

// the alert's imports of Cockpit's hooks ask for the user at load time
mock.module("cockpit", () => ({
    default: {
        gettext,
        format,
        message: (problem: string) => problem,
        user: () => Promise.resolve(null),
        addEventListener: () => undefined,
    },
}));
mock.module("superuser", () => ({ superuser: { addEventListener: () => undefined } }));

const AUDIO_SOURCE = "0000110a-0000-1000-8000-00805f9b34fb";
const AUDIO_SINK = "0000110b-0000-1000-8000-00805f9b34fb";
const HANDS_FREE = "0000111e-0000-1000-8000-00805f9b34fb";
const HID_OVER_GATT = "00001812-0000-1000-8000-00805f9b34fb";
// what the drawer reads from the shared BlueZ store: a device map a test sets before it renders, and the calls it made
const devices = new Map<ObjectPath, Device1>();
const call = mock((..._args: unknown[]) => Promise.resolve([] as unknown[]));

// The drawer reads the shared store by hook, which would open a channel; the spy answers with the map and the log.
const client = await import("../../../../src/bluez/client");
const useBluez = spyOn(client, "useBluez").mockImplementation(() => ({
    connection: { state: "ready", owner: ":1.1" },
    adapters: new Map(),
    devices,
    batteries: new Map<ObjectPath, Battery1>(),
    call,
    setProperty: () => Promise.resolve(),
    reopen: () => undefined,
}));
afterAll(() => useBluez.mockRestore());

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { DeviceDetails } = await import("../../../../src/devices/details/drawer");
type Root = ReturnType<typeof createRoot>;

/** The drawer as rendered: `open` renders a selection (null closes it) under a radio state, the rest reads the panel's parts. */
interface Drawer {
    readonly open: (path: ObjectPath | null, radioActions?: boolean) => Promise<void>;
    readonly panel: () => HTMLElement;
    readonly toggle: () => HTMLButtonElement;
    readonly region: () => HTMLElement;
    readonly click: (element: Element | null) => Promise<void>;
}

function drawer(root: Root, host: HTMLElement): Drawer {
    const panel = (): HTMLElement => {
        const found = host.querySelector<HTMLElement>('[data-testid="device-details"]');
        if (found === null) throw new Error("no drawer panel in the document");
        return found;
    };
    const find = <T extends Element>(selector: string): T => {
        const found = panel().querySelector<T>(selector);
        if (found === null) throw new Error(`nothing matches ${selector} in the drawer`);
        return found;
    };
    const click = async (element: Element | null): Promise<void> => {
        if (!(element instanceof HTMLElement)) throw new Error("nothing to click");
        await act(async () => element.click());
    };

    return {
        open: async (path, radioActions = true) => {
            const selection: DetailsSelection | null = path === null ? null : { path, opener: document.body };
            await act(async () => {
                root.render(
                    createElement(DeviceDetails, {
                        selection,
                        radioActions,
                        pairing: false,
                        onClose: () => undefined,
                        children: null,
                    }),
                );
            });
        },
        panel,
        toggle: () => find<HTMLButtonElement>('[data-testid="service-actions"] button[aria-expanded]'),
        region: () => find<HTMLElement>('[data-testid="service-actions"] [role="region"]'),
        click,
    };
}

/** The menu item the open dropdown shows; PatternFly renders it in a portal on the body, with the button inside the item. */
function menuItem(action: string): HTMLButtonElement | null {
    return document.querySelector<HTMLButtonElement>(`[role="menu"] [data-action="${action}"] button`);
}

/** The alert's Try again, when the last failure offers one. */
function retry(region: HTMLElement): HTMLButtonElement | null {
    return [...region.querySelectorAll("button")].find((button) => button.textContent === "Try again") ?? null;
}

/** The path, interface, method and arguments of every call the drawer made, in order. */
function callsMade(): readonly unknown[][] {
    return call.mock.calls.map((args) => args.slice(0, 4));
}

async function scene(run: (view: Drawer) => Promise<void>): Promise<void> {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    devices.set(
        PHONE,
        device("00:11:22:33:44:03", "Pocket phone", { Paired: true, UUIDs: [AUDIO_SOURCE, HID_OVER_GATT] }),
    );
    devices.set(
        SPEAKER,
        device("00:11:22:33:44:01", "Kitchen speaker", {
            Paired: true,
            Connected: true,
            UUIDs: [AUDIO_SINK, HANDS_FREE],
        }),
    );
    devices.set(KEYBOARD, device("00:11:22:33:44:02", "Desk keyboard", { Connected: true, UUIDs: [HID_OVER_GATT] }));
    call.mockClear();

    try {
        await run(drawer(root, host));
    } finally {
        act(() => root.unmount());
        host.remove();
        devices.clear();
    }
}

describe("DeviceDetails services", () => {
    test("the list names every service and offers no button; Advanced opens with its explanation, then one row per service BlueZ connects alone", async () => {
        await scene(async (view) => {
            await view.open(PHONE);
            const list = view.panel().querySelector('[data-testid="service-list"]');

            expect([...(list?.querySelectorAll("li") ?? [])].map((item) => item.textContent)).toEqual([
                "Audio Source",
                "HID over GATT",
            ]);
            expect(list?.querySelectorAll("button").length).toBe(0);

            await view.click(view.toggle());
            const rows = [...view.region().querySelectorAll("li")];
            expect(view.region().firstElementChild?.getAttribute("data-testid")).toBe("service-actions-note");
            expect(rows.map((row) => row.querySelector("button[data-action]")?.getAttribute("data-uuid"))).toEqual([
                AUDIO_SOURCE,
            ]);
        });
    });

    test.each([
        [
            "disconnected: Connect leads, Disconnect is in the menu",
            PHONE,
            AUDIO_SOURCE,
            "ConnectProfile",
            "DisconnectProfile",
        ],
        [
            "connected: Disconnect leads, Connect is in the menu",
            SPEAKER,
            HANDS_FREE,
            "DisconnectProfile",
            "ConnectProfile",
        ],
    ] as const)("%s", async (_name, path, uuid, lead, other) => {
        const text = { ConnectProfile: "Connect", DisconnectProfile: "Disconnect" };
        const action = { ConnectProfile: "connect-profile", DisconnectProfile: "disconnect-profile" };

        await scene(async (view) => {
            await view.open(path);
            await view.click(view.toggle());
            const button = view.region().querySelector(`button[data-action="${action[lead]}"][data-uuid="${uuid}"]`);
            expect(button?.textContent).toBe(text[lead]);
            await view.click(button);

            await view.click(view.region().querySelector(`[data-action="menu"][data-uuid="${uuid}"]`));
            const item = menuItem(action[other]);
            expect(item?.textContent).toBe(text[other]);
            await view.click(item);

            expect(callsMade()).toEqual([
                [path, client.DEVICE_IFACE, lead, [uuid]],
                [path, client.DEVICE_IFACE, other, [uuid]],
            ]);
        });
    });
});

describe("DeviceDetails Advanced", () => {
    test("Advanced opens folded, and folds again for another device and on a reopen", async () => {
        await scene(async (view) => {
            await view.open(PHONE);
            expect(view.toggle().getAttribute("aria-expanded")).toBe("false");
            expect(view.region().hasAttribute("hidden")).toBe(true);
            await view.click(view.toggle());
            expect(view.toggle().getAttribute("aria-expanded")).toBe("true");
            expect(view.region().hasAttribute("hidden")).toBe(false);

            await view.open(SPEAKER);
            expect(view.toggle().getAttribute("aria-expanded")).toBe("false");
            await view.click(view.toggle());
            expect(view.toggle().getAttribute("aria-expanded")).toBe("true");

            await view.open(null);
            await view.open(SPEAKER);
            expect(view.toggle().getAttribute("aria-expanded")).toBe("false");
        });
    });

    test("with the radio off, the lead button and the menu's method are disabled, and a failed attempt offers no retry", async () => {
        await scene(async (view) => {
            call.mockImplementationOnce(() => Promise.reject({ name: "org.bluez.Error.Busy", message: "Busy" }));
            await view.open(PHONE);
            await view.click(view.toggle());
            const connect = (): HTMLButtonElement | null =>
                view.region().querySelector(`button[data-action="connect-profile"][data-uuid="${AUDIO_SOURCE}"]`);
            await view.click(connect());
            expect(retry(view.region())).not.toBeNull();

            await view.open(PHONE, false);
            expect(connect()?.disabled).toBe(true);
            expect(retry(view.region())).toBeNull();
            await view.click(view.region().querySelector(`[data-action="menu"][data-uuid="${AUDIO_SOURCE}"]`));
            expect(menuItem("disconnect-profile")?.disabled).toBe(true);
        });
    });

    test("a device whose services BlueZ connects only with the device has no Advanced", async () => {
        await scene(async (view) => {
            await view.open(KEYBOARD);
            expect(view.panel().querySelector('[data-testid="service-list"]')?.textContent).toBe("HID over GATT");
            expect(view.panel().querySelector('[data-testid="service-actions"]')).toBeNull();
        });
    });
});

describe("DeviceDetails title", () => {
    // The title and the row name a device by one helper: the alias, else the address. Fails when the title takes a
    // rule of its own, such as a placeholder for a device without a name.
    test("the title names the device as its row does: the alias, else the address", async () => {
        await scene(async (view) => {
            await view.open(SPEAKER);
            expect(view.panel().querySelector("h2")?.textContent).toBe("Kitchen speaker");

            devices.set(NAMELESS, device(NAMELESS_ADDRESS, NAMELESS_ALIAS));
            await view.open(NAMELESS);
            expect(view.panel().querySelector("h2")?.textContent).toBe(NAMELESS_ADDRESS);
        });
    });
});

// A service row's words translate when the row renders, not when the drawer's module loads.
test("a service row's button text and its name go through gettext when they render", async () => {
    await gettext.withImplementation((text) => `[${text}]`, async () => {
        await scene(async (view) => {
            await view.open(PHONE);
            await view.click(view.toggle());
            const button = view.region().querySelector(`button[data-action="connect-profile"][data-uuid="${AUDIO_SOURCE}"]`);
            expect(button?.textContent).toBe("[Connect]");
            expect(button?.getAttribute("aria-label")).toBe(`[Connect [Audio Source], ${AUDIO_SOURCE}]`);
        });
    });
});
