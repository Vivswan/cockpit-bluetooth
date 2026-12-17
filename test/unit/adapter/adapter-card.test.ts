// What drifts silently: the summary beside the collapsed Adapter settings toggle while the adapter is off. Discoverable
// and Pairable mean nothing without power, and the Power switch on the title's line says off already, so the toggle
// stands alone then and the summary returns with the power.
import { expect, mock, test } from "bun:test";

import type { Adapter1, ObjectPath } from "../../../src/bluez/types";
import { cockpitModule, superuserModule } from "../cockpit-modules";
import { gettext } from "../gettext";
import { renderInto } from "../render";

// the card reaches the BlueZ client (src/bluez/client.ts) at load time, which opens Cockpit's superuser proxy then
mock.module("cockpit", cockpitModule);
mock.module("superuser", superuserModule);

const { createElement } = await import("react");
const { WithDialogs } = await import("dialogs");
const { AdapterCard } = await import("../../../src/adapter/adapter-card");

const HCI0 = "/org/bluez/hci0" as ObjectPath;
const noop = (): void => undefined;
const bluez = { setProperty: () => Promise.resolve() };

/** An adapter with Pairable on and Discoverable off, the readings the summary names, and `Powered` as given. */
function adapter(powered: boolean): Adapter1 {
    return {
        Address: "00:01:02:03:04:05",
        Name: "test-box",
        Alias: "Test box",
        Class: 0,
        Powered: powered,
        Discoverable: false,
        DiscoverableTimeout: 180,
        Pairable: true,
        PairableTimeout: 0,
        Discovering: false,
        UUIDs: [],
    };
}

/** The card under Cockpit's dialog host, with the adapter's `Powered` as given. */
function cardOf(powered: boolean): ReturnType<typeof createElement> {
    const card = createElement(AdapterCard, {
        adapters: new Map([[HCI0, adapter(powered)]]),
        selected: HCI0,
        onSelect: noop,
        connectedDevices: 0,
        radioBlocked: false,
        beforePowerOff: noop,
        bluez,
    });

    return createElement(WithDialogs, null, card);
}

/** The summary's text beside the collapsed toggle, null when the toggle stands alone. */
function summaryOf(powered: boolean): string | null {
    using rendered = renderInto(cardOf(powered));

    return rendered.host.querySelector('[data-testid="adapter-summary"]')?.textContent ?? null;
}

/** The Discoverable timeout's choices as its select lists them. */
function timeoutChoices(): readonly (string | null)[] {
    using rendered = renderInto(cardOf(true));

    return [...rendered.host.querySelectorAll('[data-testid="adapter-discoverable-timeout"] option')].map(
        (option) => option.textContent,
    );
}

test("the collapsed toggle summarises Discoverable and Pairable while the adapter is powered, and stands alone while it is off", () => {
    expect({ on: summaryOf(true), off: summaryOf(false) }).toEqual({
        on: "Discoverable off  /  Pairable on",
        off: null,
    });
});

// The timeout choices translate when the select renders, not when the module loads.
test("the timeout choices go through gettext when the select renders", async () => {
    await gettext.withImplementation((text) => `[${text}]`, async () => {
        expect(timeoutChoices()).toEqual(["[1 minute]", "[3 minutes]", "[5 minutes]", "[Until turned off]"]);
    });
});
